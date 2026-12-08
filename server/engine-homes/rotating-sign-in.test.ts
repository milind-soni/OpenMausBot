// A sign-in whose refresh token is good once (Kimi's), used from two audiences of a Team Cloud: a fake token server that
// rotates the refresh token on every refresh and refuses (and revokes) a spent one, and a fake engine that keeps its
// sign-in as kimi-code 2.5.2 does: read from its credentials folder, refreshed through the server, renamed into place,
// and marked refused (both tokens emptied) when the server says no.
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Audience } from "../audience.ts";
import { spawnCli } from "../procs.ts";
import { engineHomes } from "./engine-homes.ts";
import { audienceHome, homedSpawn } from "./layout.ts";
import { syncSignIns } from "./sign-ins.ts";

const ENGINE = String.raw`
const fs = require("node:fs"), path = require("node:path");
const home = process.env.KIMI_CODE_HOME || path.join(process.env.HOME, ".kimi-code");
const dir = path.join(home, "credentials"), file = path.join(dir, "kimi-code.json");
const save = (token) => {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(token));
  fs.renameSync(tmp, file);
};
(async () => {
  const token = JSON.parse(fs.readFileSync(file, "utf8"));
  if (token.access_token === "") return console.log("SIGNED-OUT");
  const res = await fetch(process.env.FAKE_TOKEN_URL, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token.refresh_token }) });
  if (res.status !== 200) { save({ access_token: "", refresh_token: "" }); return console.log("REFUSED"); }
  const next = await res.json();
  save(next);
  console.log("REFRESHED " + next.access_token);
})();
`;

/** Rotates the refresh token on each use; a spent one is refused and ends the whole grant, as reuse detection does. */
class TokenServer {
  live = new Set<string>(["rt-0"]);
  issued = 0;
  server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const refresh = new URLSearchParams(body).get("refresh_token") ?? "";
      if (!this.live.delete(refresh)) {
        this.live.clear();
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      this.issued += 1;
      this.live.add(`rt-${this.issued}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: `at-${this.issued}`, refresh_token: `rt-${this.issued}` }));
    });
  });
  url = "";
  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    this.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/api/oauth/token`;
  }
}

const posix = describe.skipIf(process.platform === "win32");
let root = "", home = "", dataDir = "", engine = "", tokens: TokenServer;
const audiences: Record<string, Audience> = { "t-bob": "member:p_bob", "t-owner": "member:p_olive" };
const teamFile = () => join(home, ".kimi-code", "credentials", "kimi-code.json");

const run = (env: Record<string, string | undefined>) => new Promise<string>((resolve, reject) => {
  const child = spawnCli(process.execPath, [engine], { env, stdio: ["ignore", "pipe", "pipe"] }, "bot");
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  child.once("error", reject);
  child.once("close", () => resolve(out.trim()));
});
const baseEnv = () => ({ HOME: home, PATH: process.env.PATH, FAKE_TOKEN_URL: tokens.url });

beforeAll(async () => {
  tokens = new TokenServer();
  await tokens.start();
});
afterAll(() => new Promise<void>((resolve) => tokens.server.close(() => resolve())));
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-rotating-"));
  home = join(root, "home");
  dataDir = join(home, ".openmausbot");
  engine = join(root, "engine.cjs");
  writeFileSync(engine, ENGINE);
  mkdirSync(join(home, ".kimi-code", "credentials"), { recursive: true });
  writeFileSync(teamFile(), JSON.stringify({ access_token: "at-0", refresh_token: "rt-0" }));
  tokens.live = new Set(["rt-0"]);
  tokens.issued = 0;
});
afterEach(() => {
  engineHomes.stop();
  rmSync(root, { recursive: true, force: true });
});

posix("a sign-in whose refresh token is good once, on a Team Cloud", () => {
  it("as copies per audience: an engine still holding its audience's copy spends a token the team's has replaced", async () => {
    // The layout before: each audience's own copy of the team's file (what a running engine keeps reading).
    const bob = homedSpawn(baseEnv(), { dataDir, serverHome: home, home: audienceHome(dataDir, "member:p_bob") });
    const owner = homedSpawn(baseEnv(), { dataDir, serverHome: home, home: audienceHome(dataDir, "member:p_olive") });
    for (const homed of [bob, owner]) syncSignIns(homed.signInFolders.flatMap((folder) => folder.files));
    expect(await run({ ...bob.env, HOME: bob.home })).toBe("REFRESHED at-1");
    expect(await run({ ...owner.env, HOME: owner.home })).toBe("REFUSED");
    // The grant is gone for everyone, though every copy but the refused one still looks signed in.
    expect(tokens.live.size).toBe(0);
  });

  it("as one folder every audience links to: each refresh is the one the next audience uses, and the team's file has it", async () => {
    engineHomes.start({ dataDir, serverHome: home, audienceOf: (threadId) => audiences[threadId] ?? "team", threads: () => [], log: () => {} });
    expect(await engineHomes.within("t-bob", () => run(baseEnv()))).toBe("REFRESHED at-1");
    expect(await engineHomes.within("t-owner", () => run(baseEnv()))).toBe("REFRESHED at-2");
    expect(await engineHomes.within("t-bob", () => run(baseEnv()))).toBe("REFRESHED at-3");
    expect(JSON.parse(readFileSync(teamFile(), "utf8"))).toEqual({ access_token: "at-3", refresh_token: "rt-3" });
    expect(tokens.live).toEqual(new Set(["rt-3"]));
  });

  it("a refresh the provider refuses marks the team's sign-in refused, so every audience and Settings read it signed out", async () => {
    engineHomes.start({ dataDir, serverHome: home, audienceOf: (threadId) => audiences[threadId] ?? "team", threads: () => [], log: () => {} });
    tokens.live.clear();
    expect(await engineHomes.within("t-bob", () => run(baseEnv()))).toBe("REFUSED");
    expect(JSON.parse(readFileSync(teamFile(), "utf8"))).toEqual({ access_token: "", refresh_token: "" });
    expect(await engineHomes.within("t-owner", () => run(baseEnv()))).toBe("SIGNED-OUT");
  });

  it("off a Team Cloud the engine keeps the server's own folder, as before", async () => {
    expect(await run(baseEnv())).toBe("REFRESHED at-1");
    expect(JSON.parse(readFileSync(teamFile(), "utf8")).refresh_token).toBe("rt-1");
    expect(existsSync(join(dataDir, "engine-homes"))).toBe(false);
  });
});
