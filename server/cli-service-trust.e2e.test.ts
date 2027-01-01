// The real CLI starts the real server in a disposable home with OMB_LOOPBACK_TRUST=service.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { cliEntry } from "./testing/server-bundle.ts";

const ENTRY = cliEntry();
const run = promisify(execFile);
const ADMIN_ORIGIN = "https://admin.example.test";

let home: string;
let PORT: number;
let serve: ChildProcess;
let output = "";

const environment = () => ({
  ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
  HOME: home, USERPROFILE: home, OMB_WEBHOOK_PORT: String(PORT + 1), OMB_LOOPBACK_TRUST: "service",
  OMB_PLATFORM_ADMIN_ORIGIN: ADMIN_ORIGIN,
});
const cli = async (args: string[]) => {
  try {
    const { stdout, stderr } = await run(process.execPath, ["--experimental-strip-types", ENTRY, ...args, "--port", String(PORT), "--data-dir", join(home, "data")], { env: environment(), timeout: 20_000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
};

describe.skipIf(process.platform === "win32")("openmausbot serve under service loopback trust", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-cli-service-"));
    PORT = await freePortBlock([0, 1]);
    // An admin's token from before the server stopped trusting its own machine.
    mkdirSync(join(home, "data"));
    const sessions = new SessionRegistry({ file: join(home, "data", "sessions.json") });
    const token = sessions.exchange({ code: sessions.openPairing({ tokenTtlMs: 3_600_000 }).code, label: "Server commands", source: "test" });
    sessions.close();
    if (!token.ok) throw new Error(token.error);
    writeFileSync(join(home, "admin-token"), `${token.token}\n`, { mode: 0o600 });
    serve = spawn(process.execPath, ["--experimental-strip-types", ENTRY, "serve", "--port", String(PORT), "--data-dir", join(home, "data")], {
      env: environment(), stdio: ["ignore", "pipe", "pipe"],
    });
    serve.stdout!.on("data", (chunk) => (output += chunk));
    serve.stderr!.on("data", (chunk) => (output += chunk));
    const deadline = Date.now() + 40_000;
    while (!output.includes("access add you@example.com")) {
      if (serve.exitCode !== null) throw new Error(`serve exited:\n${output}`);
      if (Date.now() > deadline) throw new Error(`serve never finished starting:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }, 60_000);

  afterAll(async () => {
    await waitForExit(serve, { signal: "SIGINT" });
    await removeTempDir(home);
  });

  it("not in a terminal, prints no code into a log; points at email sign-in, and keeps running", async () => {
    expect(output).toContain("local requests: service trust (OMB_LOOPBACK_TRUST)");
    expect(output).not.toMatch(/Pairing code {3}[A-Z0-9]{4}-/);
    expect(output).toContain(`Let people sign in with their email: openmausbot access add you@example.com --port ${PORT} --data-dir ${join(home, "data")}`);
    expect(output, "it refuses a pair command without a token").not.toMatch(/openmausbot pair(?! --token-file)/);
    expect(serve.exitCode).toBeNull();
    expect((await fetch(`http://127.0.0.1:${PORT}/api/health`)).status).toBe(200);
  });

  it("takes the pairing command it prints, once the token's file is named", async () => {
    const printed = /openmausbot (pair --token-file FILE .+)/.exec(output)![1]!.split(" ").map((word) => (word === "FILE" ? join(home, "admin-token") : word));
    const { stdout } = await run(process.execPath, ["--experimental-strip-types", ENTRY, ...printed], { env: environment(), timeout: 20_000 });
    expect(stdout).toMatch(/^Pairing code {3}[A-Z0-9]{4}-/m);
  });

  it("refuses everyone else on this machine the pairing route", async () => {
    for (const headers of [{}, { "x-openmausbot-cli-owner": "x".repeat(43) }]) {
      const minted = await fetch(`http://127.0.0.1:${PORT}/api/auth/pairing`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
      expect(minted.status).toBe(403);
    }
  });

  it("makes a sign-in that may change tenants for an admin's token, on a host of its own and only where its cookie is safe", async () => {
    const pair = async () => {
      const made = await cli(["pair", "--label", "First admin", "--token-file", join(home, "admin-token")]);
      expect(made.code, made.stderr).toBe(0);
      expect(made.stdout + made.stderr).not.toContain("omb_sess_");
      expect(made.stdout).toMatch(new RegExp(`^SDK customers {2}${ADMIN_ORIGIN}/pair\\?connect=customers#code=[-A-Z0-9]{14} `, "m"));
      return /#code=([-A-Z0-9]{14})/.exec(made.stdout)![1]!;
    };
    /** Signs a browser in at `origin`, through the server's edge unless that is this machine. */
    const signIn = (origin: string, code: string) => new Promise<number>((resolve, reject) => {
      const { host, protocol } = new URL(origin), body = JSON.stringify({ code, label: origin, cookie: true });
      const edge = host.startsWith("127.") ? {} : { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": protocol.slice(0, -1) };
      const call = request({ host: "127.0.0.1", port: PORT, method: "POST", path: "/api/auth/pair", headers: { ...edge, host, origin, "sec-fetch-site": "same-origin", "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
        (res) => { res.resume().on("end", () => resolve(res.statusCode!)); });
      call.on("error", reject).end(body);
    });
    const places = [ADMIN_ORIGIN, `http://127.0.0.1:${PORT}`, "http://maus.example.test", `http://192.168.1.20:${PORT}`];
    for (const origin of places) expect(await signIn(origin, await pair()), origin).toBe(200);
    const kept = JSON.parse(readFileSync(join(home, "data", "sessions.json"), "utf8")) as { sessions: { label: string; madeOnServer?: true }[] };
    expect(places.map((origin) => kept.sessions.find((one) => one.label === origin)?.madeOnServer)).toEqual([true, true, undefined, undefined]);
    const token = readFileSync(join(home, "admin-token"), "utf8").trim();
    writeFileSync(join(home, "noted-token"), `${token}\n# for the server\n`);
    for (const command of ["pair", "devices"]) for (const given of [join(home, "noted-token"), token]) {
      const { code, stdout, stderr } = await cli([command, "--token-file", given]);
      expect({ code, stderr }).toEqual({ code: 2, stderr: expect.stringContaining("the file given with --token-file") });
      expect(stdout + stderr).not.toContain(token);
    }
  }, 60_000);

  it("explains itself to separate CLI commands instead of printing an empty answer", async () => {
    for (const args of [["sessions"], ["sessions", "revoke", "sess-1"], ["pair", "--label", "Kitchen iPad"]]) {
      const result = await cli(args);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr, args.join(" ")).toContain("does not treat commands on this computer as its owner");
      expect(result.stderr, args.join(" ")).toContain(`(openmausbot access add you@example.com --port ${PORT} --data-dir ${join(home, "data")})`);
      expect(result.stderr, args.join(" ")).toContain("--token-file FILE");
      expect(result.stdout).not.toContain("no paired devices yet");
    }
    const portOnly = await run(process.execPath, ["--experimental-strip-types", ENTRY, "pair", "--port", String(PORT)], { env: environment(), timeout: 20_000 }).catch((error: { stderr: string }) => error);
    expect(portOnly.stderr, "the port alone does not tell the folder").toContain(`(openmausbot access add you@example.com --port ${PORT}; if the server has its own data folder, add its --data-dir)`);
  }, 60_000);
});
