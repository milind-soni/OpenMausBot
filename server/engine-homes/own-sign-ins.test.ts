import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { audienceMember, memberAudience, type Audience } from "../audience.ts";
import { planBox } from "../bot-box/plan.ts";
import { TurnAuthenticationRefusedError, type InstanceConfig, type ProviderInstance } from "../contracts.ts";
import { encodeInjectId } from "../drivers/local-inject.ts";
import { API_KEY_FLEET, CLAUDE_API_INSTANCE } from "../instance-fleets.ts";
import { personKey } from "../person-key.ts";
import { requiredScope } from "../request-auth.ts";
import { startFailureText } from "../start-failure-text.ts";
import { EngineHomes } from "./engine-homes.ts";
import { ENGINE_FOLDERS, audienceHome } from "./layout.ts";
import { claudeLogins, personalLogin } from "../drivers/claude-auth-status.ts";
import { claudeSubscriptionAccount, ownClaudeAccount, withOwnSignIns, type OwnSignInsInput } from "./own-claude.ts";
import { HELD_SUFFIX, moveTeamSignIn, signedInBy } from "./own-sign-ins.ts";

const ADA = "ada@example.com";
const ada = personKey({ id: "", email: ADA }), bob = personKey({ id: "", email: "bob@example.com" }), carol = personKey({ id: "", email: "carol@example.com" });
let root = "", home = "", dataDir = "";
/** `t-shared`: Carol's chat she shared with someone, which is nobody's own. */
const audiences: Record<string, Audience> = { "t-ada": memberAudience(ada), "t-bob": memberAudience(bob), "t-room": "room:r1", "t-main": "team", "t-shared": memberAudience(carol) };
const lines: string[] = [];
const setup = () => ({ dataDir, serverHome: home, audienceOf: (threadId: string) => audiences[threadId] ?? "team", threads: () => [], log: () => {},
  ownAudience: (audience: Audience) => audienceMember(audience) !== null && audience !== memberAudience(carol) });
const TEAM_CHAT_HINT = "Team chats can't use a personal Claude plan. Add a Claude API key for the team, or chat with this bot privately.";
const credentials = (token: string) => JSON.stringify({ claudeAiOauth: { accessToken: token } });
const put = (path: string, text: string, ageMs = 60_000) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
};
const own = (person: string) => join(audienceHome(dataDir, memberAudience(person)), ".claude", ".credentials.json");
const token = (path: string) => JSON.parse(readFileSync(path, "utf8")).claudeAiOauth.accessToken;

function fakeClaude(instanceId = "claude") {
  const sent: string[] = [];
  const instance = {
    instanceId, driverKind: "claudeAgent", displayName: "Claude", enabled: true, authenticationMethod: "paste-code",
    snapshot: async () => ({ state: "available", authenticated: false, account: { email: ADA } }),
    generateText: async () => "a title", reviewPermission: async () => "allow",
    dispose: async () => {},
    adapter: {
      sendTurn: async (turn: { threadId: string }) => { sent.push(turn.threadId); return { turnId: "x" }; },
      prestart: { start: async () => true, held: () => false, running: () => false, ready: () => false, drop: () => {} },
    },
  } as unknown as ProviderInstance;
  return { instance, sent };
}
const wrap = (instance: ProviderInstance, homes: EngineHomes, entry: InstanceConfig = { driver: "claudeAgent" }, extra: Partial<OwnSignInsInput> & { cli?: string } = {}) =>
  withOwnSignIns(instance, { entry, config: { cli: extra.cli ?? join(root, "no-claude-here") }, env: { HOME: home, PATH: "/usr/bin:/bin" }, log: (line) => lines.push(line), ...extra }, homes);
/** A Claude CLI whose `auth status` says it is signed in as `email`, as the server's HOME reads it. */
const signedInAs = (email: string) => {
  const cli = join(root, `claude-as-${email.replace(/\W/g, "-")}.mjs`);
  writeFileSync(cli, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: ${JSON.stringify(email)} }) + "\\n");\n`);
  chmodSync(cli, 0o755);
  return cli;
};
const ready = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-own-sign-ins-"));
  home = join(root, "home");
  dataDir = join(home, ".openmausbot");
  mkdirSync(home, { recursive: true });
  lines.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a Claude subscription sign-in on a Team Cloud is each person's own", () => {
  it("is never copied or bound into another member's home or box, nor kept in a shared chat's home", () => {
    const homes = new EngineHomes();
    homes.start(setup());
    put(own(ada), credentials("ada-own"));
    put(join(audienceHome(dataDir, "room:r1"), ".claude", ".credentials.json"), credentials("stale-copy"));
    const forBob = homes.within("t-bob", () => homes.forSpawn({ HOME: home, PATH: "/usr/bin" }))!;
    expect(existsSync(own(bob))).toBe(false);
    expect(forBob.shared.some((file) => file.source.endsWith(".credentials.json") || file.target.endsWith(".credentials.json"))).toBe(false);
    if (process.platform !== "win32") {
      const plan = planBox({ dataDir, home, codeRoots: [], engineRoots: [], bridges: [] }, { command: "/bin/sh", args: [], cwd: join(dataDir, "workspaces", "bot-a"), env: forBob.env, home: forBob.home, shared: forBob.shared });
      const sources = plan.mounts.map((mount) => ("source" in mount ? String(mount.source) : ""));
      expect(sources.some((source) => source.includes(".credentials.json") || source.startsWith(audienceHome(dataDir, memberAudience(ada))))).toBe(false);
    }
    homes.within("t-room", () => homes.forSpawn({ HOME: home }));
    expect(existsSync(join(audienceHome(dataDir, "room:r1"), ".claude", ".credentials.json"))).toBe(false);
    // Ada's own spawn keeps hers where her engine looks.
    homes.within("t-ada", () => homes.forSpawn({ HOME: home }));
    expect(token(own(ada))).toBe("ada-own");
  });

  it("is signed in to in the home a member's own chats run in", () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const session = { id: "s1", email: "Ada@Example.com" };
    expect(homes.forPerson({ HOME: home }, personKey(session))!.home).toBe(homes.within("t-ada", () => homes.forSpawn({ HOME: home }))!.home);
  });

  it("refuses another member's turn with the sign-in-your-own hint, and a shared chat's with the API key one", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const { instance, sent } = fakeClaude();
    const wrapped = wrap(instance, homes);
    await ready();
    put(own(ada), credentials("ada-own"), 1_000);
    const refused = await wrapped.adapter.sendTurn({ threadId: "t-bob", text: "hi" } as never).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(TurnAuthenticationRefusedError);
    expect(refused).toMatchObject({ known: true, errorKey: "serverError.engine.ownSignIn", errorParams: { name: "Claude" } });
    expect(startFailureText(refused)).toEqual({ key: "chat.notice.engineOwnSignIn", params: { name: "Claude" } });
    await expect(wrapped.adapter.sendTurn({ threadId: "t-room", text: "hi" } as never)).rejects.toMatchObject({ errorKey: "serverError.engine.ownSignInShared" });
    await expect(wrapped.adapter.sendTurn({ threadId: "t-main", text: "hi" } as never)).rejects.toMatchObject({ errorKey: "serverError.engine.ownSignInShared" });
    expect(await wrapped.adapter.prestart!.start({ threadId: "t-bob", text: "" } as never)).toBe(false);
    // A model served by a local host is no subscription's.
    await expect(wrapped.adapter.sendTurn({ threadId: "t-bob", text: "hi", model: encodeInjectId("ollama", "qwen3") } as never)).resolves.toEqual({ turnId: "x" });
    expect(sent).toEqual(["t-bob"]);
  });

  it("refuses a team chat, a room and a shared chat on a personal plan with the team-chat hint, even with a member signed in", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const { instance, sent } = fakeClaude();
    const wrapped = wrap(instance, homes);
    await ready();
    put(own(ada), credentials("ada-own"), 1_000);
    put(own(carol), credentials("carol-own"), 1_000);
    for (const threadId of ["t-main", "t-room", "t-shared"]) {
      const refused = await wrapped.adapter.sendTurn({ threadId, text: "hi" } as never).then(() => null, (error: unknown) => error);
      expect(refused, threadId).toBeInstanceOf(TurnAuthenticationRefusedError);
      expect(refused, threadId).toMatchObject({ known: true, message: TEAM_CHAT_HINT, errorKey: "serverError.engine.ownSignInShared" });
      expect(startFailureText(refused)?.key).toBe("chat.notice.engineOwnSignInShared");
      expect(await wrapped.adapter.prestart!.start({ threadId, text: "" } as never), threadId).toBe(false);
    }
    expect(sent).toEqual([]);
  });

  it("runs a team chat, a room and a shared chat on a Claude API key", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const { instance, sent } = fakeClaude("claude-team-key");
    const wrapped = wrap(instance, homes, { driver: "claudeAgent", environment: { ANTHROPIC_API_KEY: "sk-team" } });
    for (const threadId of ["t-main", "t-room", "t-shared"]) await expect(wrapped.adapter.sendTurn({ threadId, text: "hi" } as never)).resolves.toEqual({ turnId: "x" });
    expect(sent).toEqual(["t-main", "t-room", "t-shared"]);
  });

  it("runs the person's own turns on their own sign-in", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const { instance, sent } = fakeClaude();
    const wrapped = wrap(instance, homes);
    await ready();
    put(own(ada), credentials("ada-own"), 1_000);
    await expect(wrapped.adapter.sendTurn({ threadId: "t-ada", text: "hi" } as never)).resolves.toEqual({ turnId: "x" });
    expect(await wrapped.adapter.prestart!.start({ threadId: "t-ada", text: "" } as never)).toBe(true);
    expect(sent).toEqual(["t-ada"]);
    expect((await ownClaudeAccount("claude")!.status(bob)).authenticated).toBe(false);
  });

  it("invalidates only the refused member's cached sign-in", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const logins = claudeLogins();
    const instance = Object.assign(fakeClaude().instance, { [personalLogin]: logins });
    const wrapped = wrap(instance, homes, { driver: "claudeAgent" }, { cli: signedInAs(ADA) });
    await ready();
    put(own(ada), credentials("ada-own"), 1_000);
    put(own(bob), credentials("bob-own"), 1_000);
    const account = ownClaudeAccount("claude")!;
    expect((await account.status(ada)).authenticated).toBe(true);
    const refused = homes.within("t-ada", () => logins(homes.scope()!));
    refused.refuse();
    expect((await account.status(ada)).authenticated).toBe(false);
    expect((await account.status(bob)).authenticated).toBe(true);
    refused.renewed();
    expect((await account.status(ada)).authenticated).toBe(true);
    refused.refuse();
    expect((await account.status(ada)).authenticated).toBe(false);
    put(own(ada), credentials("ada-again"), 2_000);
    expect((await account.status(ada)).authenticated, "the engine refreshed it, or she signed in again").toBe(true);
    await wrapped.dispose();
  });

  it("never holds the account for everyone when one person's own sign-in runs out", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const { instance } = fakeClaude();
    (instance.adapter as { sendTurn: unknown }).sendTurn = async () => { throw new TurnAuthenticationRefusedError("turn-1", "OAuth token has expired"); };
    const wrapped = wrap(instance, homes);
    await ready();
    put(own(ada), credentials("ada-expired"), 1_000);
    await expect(wrapped.adapter.sendTurn({ threadId: "t-ada", text: "hi" } as never))
      .rejects.toMatchObject({ turnId: "turn-1", known: true, message: "OAuth token has expired", errorKey: "serverError.engine.ownSignIn" });
  });

  it("never reads as signed out for everyone, nor shows anyone's address, from the server's HOME", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const wrapped = wrap(fakeClaude().instance, homes);
    expect(await wrapped.snapshot()).toEqual({ state: "available" });
    // Nor runs a call made for no one person (a title, a review) on anyone's subscription.
    await expect(wrapped.generateText!("title this")).rejects.toThrow(/each person's own Claude subscription/);
    await expect((wrapped.reviewPermission as (prompt: string) => Promise<string>)("review")).rejects.toThrow(/each person's own Claude subscription/);
  });

  it("leaves a Claude account on an API key, an endpoint or Bedrock the team's", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const keyed: InstanceConfig[] = [
      API_KEY_FLEET[CLAUDE_API_INSTANCE]!,
      { driver: "claudeAgent", environment: { ANTHROPIC_API_KEY: "sk-team" } },
      { driver: "claudeAgent", config: { bedrock: true } },
      { driver: "claudeAgent", config: { requireApiKey: true, endpointModels: ["m"] } },
    ];
    for (const entry of keyed) {
      expect(claudeSubscriptionAccount("claudeAgent", entry)).toBe(false);
      const { instance, sent } = fakeClaude(`keyed-${keyed.indexOf(entry)}`);
      const adapter = instance.adapter;
      const wrapped = wrap(instance, homes, entry);
      expect(wrapped.adapter).toBe(adapter);
      await wrapped.adapter.sendTurn({ threadId: "t-bob", text: "hi" } as never);
      expect(sent).toEqual(["t-bob"]);
    }
    expect(claudeSubscriptionAccount("claudeAgent", { driver: "claudeAgent" })).toBe(true);
    expect(claudeSubscriptionAccount("codex", { driver: "codex" })).toBe(false);
  });

  it("changes nothing off a Team Cloud", async () => {
    const homes = new EngineHomes();
    const { instance } = fakeClaude();
    const adapter = instance.adapter, snapshot = instance.snapshot;
    const wrapped = wrap(instance, homes);
    expect(wrapped.adapter).toBe(adapter);
    expect(wrapped.snapshot).toBe(snapshot);
    expect(homes.forPerson({ HOME: home }, ada)).toBeNull();
    expect(homes.ownSignIn("t-bob", { HOME: home })).toBeNull();
    // A desktop's box keeps masking every engine's sign-in file but the one its process runs.
    expect(ENGINE_FOLDERS.find((folder) => folder.drivers.includes("claudeAgent"))!.shared).toContain(".credentials.json");
  });

  it("lets a member sign in their own only through its own route; the account's team routes stay an admin's", () => {
    expect(requiredScope("POST", "/api/instances/claude/own-auth/start")).toBe("client");
    expect(requiredScope("POST", "/api/instances/claude/own-auth/complete")).toBe("client");
    expect(requiredScope("GET", "/api/instances/claude/own-auth/status")).toBe("client");
    expect(requiredScope("POST", "/api/instances/claude/auth/start")).toBe("admin");
    expect(requiredScope("POST", "/api/instances/claude/install")).toBe("admin");
  });
});

describe("a team's subscription sign-in from before", () => {
  const activity = (rows: object[]) => put(join(dataDir, "admin-activity", "2026-11.ndjson"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

  it("becomes the own sign-in of the admin who signed it in, newest copy first, and no one else keeps a copy", async () => {
    const team = join(home, ".claude", ".credentials.json");
    put(team, credentials("team-old"), 120_000);
    put(own(ada), credentials("ada-refreshed"), 30_000);
    put(own(bob), credentials("team-old"), 90_000);
    put(join(audienceHome(dataDir, "room:r1"), ".claude", ".credentials.json"), credentials("team-old"), 90_000);
    activity([
      { action: "engine.auth-complete", target: { kind: "engine", id: "claude" }, actor: { kind: "session", sessionId: "s0", label: "x", email: "someone@example.com" } },
      { action: "engine.auth-complete", target: { kind: "engine", id: "claude" }, actor: { kind: "session", sessionId: "s1", label: "x", email: "Ada@Example.com" } },
      { action: "engine.auth-complete", target: { kind: "engine", id: "claude-other" }, actor: { kind: "session", sessionId: "s2", label: "x", email: "bob@example.com" } },
    ]);
    expect(signedInBy(dataDir, "claude")).toBe(ADA);
    const homes = new EngineHomes();
    homes.start(setup());
    const { instance, sent } = fakeClaude();
    const wrapped = wrap(instance, homes, undefined, { cli: signedInAs("Ada@Example.com") });
    await expect.poll(() => existsSync(team)).toBe(false);
    expect(token(own(ada))).toBe("ada-refreshed");
    expect(existsSync(team)).toBe(false);
    expect(existsSync(own(bob))).toBe(false);
    expect(existsSync(join(audienceHome(dataDir, "room:r1"), ".claude", ".credentials.json"))).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("now the own sign-in of the admin who signed it in");
    expect(lines[0]).not.toContain(ADA);
    await wrapped.adapter.sendTurn({ threadId: "t-ada", text: "hi" } as never);
    await expect(wrapped.adapter.sendTurn({ threadId: "t-bob", text: "hi" } as never)).rejects.toMatchObject({ errorKey: "serverError.engine.ownSignIn" });
    expect(sent).toEqual(["t-ada"]);
    // Once: Bob's own sign-in made later is never taken for Ada's on the next start.
    put(own(bob), credentials("bob-own"), 1_000);
    wrap(fakeClaude().instance, homes);
    await ready();
    expect(token(own(bob))).toBe("bob-own");
    expect(token(own(ada))).toBe("ada-refreshed");
    expect(lines).toHaveLength(1);
  });

  it("is held for nobody when the account it is signed in to is not the address of the admin who finished the sign-in", async () => {
    const team = join(home, ".claude", ".credentials.json");
    put(team, credentials("team-old"), 120_000);
    activity([{ action: "engine.auth-complete", target: { kind: "engine", id: "claude" }, actor: { kind: "session", sessionId: "s1", label: "x", email: ADA } }]);
    const homes = new EngineHomes();
    homes.start(setup());
    const { instance, sent } = fakeClaude();
    const wrapped = wrap(instance, homes, undefined, { cli: signedInAs("someone-else@example.com") });
    await expect.poll(() => existsSync(`${team}${HELD_SUFFIX}`)).toBe(true);
    expect(existsSync(team)).toBe(false);
    expect(existsSync(own(ada))).toBe(false);
    await expect(wrapped.adapter.sendTurn({ threadId: "t-ada", text: "hi" } as never)).rejects.toMatchObject({ errorKey: "serverError.engine.ownSignIn" });
    expect(sent).toEqual([]);
  });

  it("runs no turn on the account while a copy of the team's sign-in could not be moved, and tries again", async () => {
    const team = join(home, ".claude", ".credentials.json");
    put(team, credentials("team-old"), 120_000);
    put(own(bob), credentials("team-old"), 90_000);
    // Something in the way where the sign-in is to be held: the move fails before any copy is removed.
    mkdirSync(join(`${team}${HELD_SUFFIX}`, "in-the-way"), { recursive: true });
    const homes = new EngineHomes();
    homes.start(setup());
    const { instance, sent } = fakeClaude();
    const wrapped = wrap(instance, homes, undefined, { upgradeRetryMs: 0 });
    await expect.poll(() => lines.some((line) => line.includes("could not be moved"))).toBe(true);
    expect(existsSync(own(bob))).toBe(true);
    await expect(wrapped.adapter.sendTurn({ threadId: "t-bob", text: "hi" } as never)).rejects.toMatchObject({ errorKey: "serverError.engine.ownSignIn" });
    expect(await wrapped.adapter.prestart!.start({ threadId: "t-bob", text: "" } as never)).toBe(false);
    expect((await ownClaudeAccount("claude")!.status(bob)).authenticated).toBe(false);
    expect(sent).toEqual([]);

    rmSync(`${team}${HELD_SUFFIX}`, { recursive: true, force: true });
    await expect(wrapped.adapter.sendTurn({ threadId: "t-bob", text: "hi" } as never)).rejects.toMatchObject({ errorKey: "serverError.engine.ownSignIn" });
    expect(existsSync(own(bob))).toBe(false);
    expect(statSync(`${team}${HELD_SUFFIX}`).isFile()).toBe(true);
  });

  it("moves a named account's sign-in from its own folder", () => {
    const folder = join(dataDir, "providers", "claude-work");
    put(join(folder, ".credentials.json"), credentials("work"));
    const env = { HOME: home, CLAUDE_CONFIG_DIR: folder };
    expect(moveTeamSignIn({ dataDir, serverHome: home, env, claimant: ADA, name: "Work", log: (line) => lines.push(line) })).toBe("moved");
    expect(existsSync(join(folder, ".credentials.json"))).toBe(false);
    const homes = new EngineHomes();
    homes.start(setup());
    expect(homes.ownSignIn("t-ada", env)).toEqual({ own: true, signedIn: true });
    expect(homes.ownSignIn("t-bob", env)).toEqual({ own: true, signedIn: false });
  });

  it("with nothing to say who signed it in, serves nobody and is kept where it was", () => {
    const team = join(home, ".claude", ".credentials.json");
    put(team, credentials("team-old"), 120_000);
    put(own(bob), credentials("team-refreshed"), 30_000);
    expect(moveTeamSignIn({ dataDir, serverHome: home, env: { HOME: home }, claimant: null, name: "Claude", log: (line) => lines.push(line) })).toBe("held");
    expect(existsSync(team)).toBe(false);
    expect(token(`${team}${HELD_SUFFIX}`)).toBe("team-refreshed");
    expect(existsSync(own(bob))).toBe(false);
    expect(lines).toHaveLength(1);
    expect(moveTeamSignIn({ dataDir, serverHome: home, env: { HOME: home }, claimant: ADA, name: "Claude", log: (line) => lines.push(line) })).toBe("done");
    expect(lines).toHaveLength(1);
  });

  it("moves nothing when there was none", () => {
    expect(moveTeamSignIn({ dataDir, serverHome: home, env: { HOME: home }, claimant: ADA, name: "Claude", log: vi.fn() })).toBe("none");
    expect(existsSync(own(ada))).toBe(false);
  });
});
