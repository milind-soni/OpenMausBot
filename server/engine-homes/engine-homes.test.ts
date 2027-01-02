import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Audience } from "../audience.ts";
import type { ProviderInstance } from "../contracts.ts";
import { spawnCli } from "../procs.ts";
import { EngineHomes, engineHomes, withEngineHomes } from "./engine-homes.ts";
import { audienceHome } from "./layout.ts";

const posix = describe.skipIf(process.platform === "win32");
let root = "", home = "", dataDir = "";
const audiences: Record<string, Audience> = { "t-bob": "member:p_bob", "t-owner": "member:p_olive", "t-main": "team" };
const setup = () => ({ dataDir, serverHome: home, audienceOf: (threadId: string) => audiences[threadId] ?? "team", threads: () => [], log: () => {} });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-engine-homes-"));
  home = join(root, "home");
  dataDir = join(home, ".openmausbot");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok-1" } }));
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "team-key" }));
});
afterEach(() => {
  engineHomes.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("engine homes at run time", () => {
  it("change nothing off a Team Cloud: no home for any spawn, and adapters are not wrapped", () => {
    const homes = new EngineHomes();
    expect(homes.within("t-bob", () => homes.forSpawn({ HOME: home }))).toBeNull();
    expect(homes.within("t-bob", () => homes.scope())).toBeNull();
    const adapter = { sendTurn: async () => ({ turnId: "x" }) };
    const instance = { adapter } as unknown as ProviderInstance;
    expect(withEngineHomes(instance, homes).adapter).toBe(adapter);
  });

  it("name every place an engine can run from: the server's HOME alone off a Team Cloud, each audience's home on one", () => {
    const homes = new EngineHomes();
    const env = { HOME: home };
    expect(homes.everyHome(env)).toEqual([env]);
    homes.start(setup());
    const memberHome = audienceHome(dataDir, "member:p_bob");
    mkdirSync(memberHome, { recursive: true });
    expect(homes.everyHome(env)).toEqual([env, expect.objectContaining({ HOME: memberHome })]);
  });

  it("on a Team Cloud give a conversation's spawns its audience's home, made private, with the team's sign-in in it", () => {
    const homes = new EngineHomes();
    homes.start(setup());
    expect(homes.forSpawn({ HOME: home })).toBeNull();
    const homed = homes.within("t-bob", () => homes.forSpawn({ HOME: home, PATH: "/usr/bin" }))!;
    const bob = audienceHome(dataDir, "member:p_bob");
    expect(homed.env).toEqual({ HOME: bob, PATH: "/usr/bin" });
    if (process.platform !== "win32") expect(statSync(bob).mode & 0o077).toBe(0);
    expect(JSON.parse(readFileSync(join(bob, ".codex", "auth.json"), "utf8")).OPENAI_API_KEY).toBe("team-key");
    // A Claude subscription sign-in in the server's HOME is nobody's to share.
    expect(existsSync(join(bob, ".claude", ".credentials.json"))).toBe(false);
    expect(homes.within("t-owner", () => homes.forSpawn({ HOME: home }))!.home).toBe(audienceHome(dataDir, "member:p_olive"));
    expect(homes.within("t-bob", () => homes.scope())).not.toBe(homes.within("t-owner", () => homes.scope()));
    expect(existsSync(join(dataDir, "engine-homes", ".migrated"))).toBe(true);
  });

  it("propagates settled fx noSymlink credential refreshes across audiences and clears copies after team .fx removal", () => {
    const putRevision = (dir: string, revision: number) => {
      const file = join(dir, ".fx", "credentials", "acct-1.json");
      mkdirSync(join(dir, ".fx", "credentials"), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ revision }), { mode: 0o600 });
      utimesSync(file, revision * 100, revision * 100);
    };
    putRevision(home, 1);
    const homes = new EngineHomes();
    homes.start(setup());
    const env = { HOME: home };
    const bob = homes.within("t-bob", () => homes.forSpawn(env)!.home);
    putRevision(bob, 2);
    const owner = homes.within("t-owner", () => homes.forSpawn(env)!.home);
    expect([bob, home, owner].map((dir) => JSON.parse(readFileSync(join(dir, ".fx", "credentials", "acct-1.json"), "utf8")).revision)).toEqual([2, 2, 2]);

    rmSync(join(home, ".fx"), { recursive: true, force: true });
    homes.within("t-bob", () => homes.forSpawn(env));
    homes.within("t-owner", () => homes.forSpawn(env));
    expect(existsSync(join(bob, ".fx", "credentials"))).toBe(false);
    expect(existsSync(join(owner, ".fx", "credentials"))).toBe(false);
  });

  it("refuses a symlinked audience .fx directory during forSpawn and afterExit so outside host files stay untouched", () => {
    if (process.platform === "win32") return;
    const outside = join(root, "outside-host");
    mkdirSync(join(outside, "credentials"), { recursive: true });
    writeFileSync(join(outside, "credentials", "keep.json"), '{"keep":"cred"}');
    writeFileSync(join(outside, "auth.json"), '{"keep":"auth"}');
    const teamAuth = join(home, ".fx", "auth.json");
    mkdirSync(join(home, ".fx", "credentials"), { recursive: true });
    writeFileSync(teamAuth, '{"team":"fx"}');
    writeFileSync(join(home, ".fx", "credentials", "acct.json"), '{"team":"acct"}');
    const older = new Date(Date.now() - 60_000);
    utimesSync(teamAuth, older, older);

    const homes = new EngineHomes();
    homes.start(setup());
    const bobHome = audienceHome(dataDir, "member:p_bob");
    mkdirSync(bobHome, { recursive: true });
    symlinkSync(outside, join(bobHome, ".fx"));

    const homed = homes.within("t-bob", () => homes.forSpawn({ HOME: home }))!;
    homes.afterExit(homed);
    expect(readFileSync(join(outside, "credentials", "keep.json"), "utf8")).toBe('{"keep":"cred"}');
    expect(existsSync(join(outside, "credentials", "acct.json"))).toBe(false);
    expect(readFileSync(join(outside, "auth.json"), "utf8")).toBe('{"keep":"auth"}');
    expect(readFileSync(teamAuth, "utf8")).toBe('{"team":"fx"}');
  });

  it("takes back a same-millisecond fx noBind refresh on afterExit without clobbering concurrent team updates", () => {
    const teamAuth = join(home, ".fx", "auth.json");
    mkdirSync(join(home, ".fx"), { recursive: true, mode: 0o700 });
    writeFileSync(teamAuth, JSON.stringify({ token: "v1" }), { mode: 0o600 });
    const tiedAt = new Date(Date.now() - 5_000);
    utimesSync(teamAuth, tiedAt, tiedAt);

    const homes = new EngineHomes();
    homes.start(setup());
    const homed = homes.within("t-bob", () => homes.forSpawn({ HOME: home }))!;
    const audienceAuth = join(homed.home, ".fx", "auth.json");
    const tmpAuth = join(homed.home, ".fx", ".auth.json.tmp");
    writeFileSync(tmpAuth, JSON.stringify({ token: "v2-refreshed" }), { mode: 0o600 });
    renameSync(tmpAuth, audienceAuth);
    utimesSync(audienceAuth, tiedAt, tiedAt);
    expect(Math.floor(statSync(audienceAuth).mtimeMs)).toBe(Math.floor(statSync(teamAuth).mtimeMs));

    homes.afterExit(homed);
    expect(JSON.parse(readFileSync(teamAuth, "utf8")).token).toBe("v2-refreshed");
    expect(JSON.parse(readFileSync(audienceAuth, "utf8")).token).toBe("v2-refreshed");

    const homed2 = homes.within("t-bob", () => homes.forSpawn({ HOME: home }))!;
    writeFileSync(teamAuth, JSON.stringify({ token: "v3-team" }), { mode: 0o600 });
    utimesSync(teamAuth, tiedAt, tiedAt);
    utimesSync(audienceAuth, tiedAt, tiedAt);
    homes.afterExit(homed2);
    expect(JSON.parse(readFileSync(teamAuth, "utf8")).token).toBe("v3-team");
    expect(JSON.parse(readFileSync(audienceAuth, "utf8")).token).toBe("v3-team");
  });

  it("fans out a taken-back fx noBind refresh on afterExit to existing peer audiences without creating missing copies", () => {
    const teamChatgpt = join(home, ".fx", "chatgpt-auth.json");
    mkdirSync(join(home, ".fx"), { recursive: true, mode: 0o700 });
    writeFileSync(teamChatgpt, JSON.stringify({ token: "token-1" }), { mode: 0o600 });
    const older = new Date(Date.now() - 10_000);
    utimesSync(teamChatgpt, older, older);

    const homes = new EngineHomes();
    homes.start(setup());
    const homedA = homes.within("t-bob", () => homes.forSpawn({ HOME: home }))!;
    const homedB = homes.within("t-owner", () => homes.forSpawn({ HOME: home }))!;
    const audienceCHome = audienceHome(dataDir, "team");
    mkdirSync(audienceCHome, { recursive: true, mode: 0o700 });

    const authA = join(homedA.home, ".fx", "chatgpt-auth.json");
    const authB = join(homedB.home, ".fx", "chatgpt-auth.json");
    const authC = join(audienceCHome, ".fx", "chatgpt-auth.json");
    expect(JSON.parse(readFileSync(authA, "utf8")).token).toBe("token-1");
    expect(JSON.parse(readFileSync(authB, "utf8")).token).toBe("token-1");
    expect(existsSync(authC)).toBe(false);

    const tmpA = join(homedA.home, ".fx", ".chatgpt-auth.json.tmp");
    writeFileSync(tmpA, JSON.stringify({ token: "token-2" }), { mode: 0o600 });
    renameSync(tmpA, authA);

    homes.afterExit(homedA);
    expect(JSON.parse(readFileSync(teamChatgpt, "utf8")).token).toBe("token-2");
    expect(JSON.parse(readFileSync(authA, "utf8")).token).toBe("token-2");
    expect(JSON.parse(readFileSync(authB, "utf8")).token).toBe("token-2");
    expect(existsSync(authC)).toBe(false);
  });

  it("wrap every turn, keep-warm ping and warm summary in its conversation", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const seen: Array<string | null> = [];
    const instance = withEngineHomes({ adapter: {
      sendTurn: async () => { await new Promise((resolve) => setTimeout(resolve, 1)); seen.push(homes.scope()); return { turnId: "x" }; },
      cacheKeepWarm: {
        ping: async () => { seen.push(homes.scope()); return { ok: false, reason: "test" }; }, hold: () => false,
        compact: async () => { seen.push(homes.scope()); return { ok: false, reason: "test" }; },
      },
    } } as unknown as ProviderInstance, homes);
    await instance.adapter.sendTurn({ threadId: "t-bob", text: "hi" });
    await instance.adapter.cacheKeepWarm!.ping("t-main");
    await instance.adapter.cacheKeepWarm!.compact!("t-owner", { instructions: "" });
    expect(seen).toEqual([expect.stringMatching(/^member-[0-9a-f]{16}$/), "team", expect.stringMatching(/^member-[0-9a-f]{16}$/)]);
    expect(seen[2]).not.toBe(seen[0]);
  });

  it("wrap an engine's in-place compaction in its conversation, and leave an engine without one without", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const seen: Array<string | null> = [];
    const asked: unknown[] = [];
    const instance = withEngineHomes({ adapter: {
      sendTurn: async () => ({ turnId: "x" }),
      compactSession: async (_threadId: string, options: unknown) => { asked.push(options); seen.push(homes.scope()); return { ok: true, usage: null, model: null }; },
    } } as unknown as ProviderInstance, homes);
    const options = { session: "native-1", model: "m", botId: "b1" };
    await expect(instance.adapter.compactSession!("t-bob", options)).resolves.toEqual({ ok: true, usage: null, model: null });
    await instance.adapter.compactSession!("t-owner", { session: "native-2" });
    expect(asked[0]).toBe(options);
    expect(seen).toEqual([expect.stringMatching(/^member-[0-9a-f]{16}$/), expect.stringMatching(/^member-[0-9a-f]{16}$/)]);
    expect(seen[1]).not.toBe(seen[0]);
    const without = withEngineHomes({ adapter: { sendTurn: async () => ({ turnId: "x" }) } } as unknown as ProviderInstance, homes);
    expect(without.adapter.compactSession).toBeUndefined();
  });
});

posix("a bot's engine spawned on a Team Cloud", () => {
  const homeOf = (owner: "bot" | "openmausbot", options: { engineHome?: boolean } = {}) => new Promise<string>((resolve, reject) => {
    const child = spawnCli("/bin/sh", ["-c", 'printf %s "$HOME"'], { env: { PATH: "/usr/bin:/bin", HOME: home }, stdio: ["ignore", "pipe", "pipe"], ...options }, owner);
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.once("error", reject);
    child.once("close", () => resolve(out));
  });

  it("runs in its conversation's engine home; the server's own spawns keep the server's HOME", async () => {
    engineHomes.start(setup());
    expect(await engineHomes.within("t-bob", () => homeOf("bot"))).toBe(audienceHome(dataDir, "member:p_bob"));
    expect(await engineHomes.within("t-main", () => homeOf("bot"))).toBe(audienceHome(dataDir, "team"));
    expect(await engineHomes.within("t-bob", () => homeOf("openmausbot"))).toBe(home);
    expect(await engineHomes.within("t-bob", () => homeOf("openmausbot", { engineHome: true }))).toBe(audienceHome(dataDir, "member:p_bob"));
    expect(await homeOf("bot")).toBe(home);
    engineHomes.stop();
    expect(await engineHomes.within("t-bob", () => homeOf("bot"))).toBe(home);
  });

  it("takes back rename-replaced fx auth files immediately when a homed child exits", async () => {
    const teamAuth = join(home, ".fx", "auth.json");
    mkdirSync(join(home, ".fx"), { recursive: true, mode: 0o700 });
    writeFileSync(teamAuth, JSON.stringify({ token: "old" }), { mode: 0o600 });
    const older = new Date(Date.now() - 60_000);
    utimesSync(teamAuth, older, older);

    engineHomes.start(setup());
    const script = 'printf \'{"token":"refreshed"}\' > "$HOME/.fx/.auth.json.tmp" && mv "$HOME/.fx/.auth.json.tmp" "$HOME/.fx/auth.json"';
    await engineHomes.within("t-bob", () => new Promise<void>((resolve, reject) => {
      const child = spawnCli("/bin/sh", ["-c", script], { env: { PATH: "/usr/bin:/bin", HOME: home }, stdio: ["ignore", "pipe", "pipe"] }, "bot");
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
    }));
    expect(JSON.parse(readFileSync(teamAuth, "utf8")).token).toBe("refreshed");
  });
});
