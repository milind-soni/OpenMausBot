import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { audienceBrowserSuffix } from "../browser/audience.ts";
import { planBox } from "../bot-box/plan.ts";
import { audienceHome, audienceHomeKey, audienceHomes, homedSpawn } from "./layout.ts";
import { linkSignInFolder } from "./sign-ins.ts";
import { chatgptAccountHome } from "../drivers/codex-account-home.ts";

const linux = describe.skipIf(process.platform === "win32");
const serverHome = "/data", dataDir = "/data/.openmausbot";
const bob = audienceHome(dataDir, "member:p_bob"), owner = audienceHome(dataDir, "member:p_olive");

linux("an audience's engine home", () => {
  it("is keyed like the audience's browser: the team's, a group chat's or a person's, never another's", () => {
    expect(audienceHomeKey("team")).toBe("team");
    expect(audienceHomeKey("member:p_bob")).toBe(audienceBrowserSuffix("member:p_bob").slice(2));
    expect(audienceHomeKey("room:r1")).toMatch(/^room-[0-9a-f]{16}$/);
    expect(audienceHome(dataDir, "team")).toBe("/data/.openmausbot/engine-homes/team");
    expect(new Set([bob, owner, audienceHome(dataDir, "room:r1"), audienceHome(dataDir, "team")]).size).toBe(4);
    expect(bob.startsWith(`${owner}/`) || owner.startsWith(`${bob}/`)).toBe(false);
  });

  it("is the spawn's HOME, with the engines' default folders inside it and the team's sign-ins named from the server's HOME", () => {
    const homed = homedSpawn({ HOME: serverHome, PATH: "/usr/bin", ANTHROPIC_API_KEY: "k" }, { dataDir, serverHome, home: bob });
    expect(homed.env).toEqual({ HOME: bob, PATH: "/usr/bin", ANTHROPIC_API_KEY: "k" });
    expect(homed.home).toBe(bob);
    expect(homed.folders).toEqual([]);
    // A Claude subscription sign-in is each person's own: named apart from the team's, never shared.
    expect(homed.personal).toEqual([{ source: "/data/.claude/.credentials.json", target: `${bob}/.claude/.credentials.json` }]);
    expect(homed.shared.some((file) => file.target.endsWith(".credentials.json"))).toBe(false);
    expect(homed.shared).toContainEqual({ source: "/data/.codex/auth.json", target: `${bob}/.codex/auth.json` });
    expect(homed.shared).toContainEqual({ source: "/data/.grok/auth.json", target: `${bob}/.grok/auth.json` });
    expect(homed.shared).toContainEqual({ source: "/data/.local/share/opencode/auth.json", target: `${bob}/.local/share/opencode/auth.json` });
    for (const folder of [".local/share", ".config"]) {
      expect(homed.shared).toContainEqual({ source: `/data/${folder}/devin/credentials.toml`, target: `${bob}/${folder}/devin/credentials.toml` });
    }
    expect(homed.shared).toContainEqual({ source: "/data/.copilot/config.json", target: `${bob}/.copilot/config.json` });
    expect(homed.shared).toContainEqual({ source: "/data/.factory/auth.v2.loginkeychain", target: `${bob}/.factory/auth.v2.loginkeychain` });
    expect(homed.shared.some((file) => file.target.endsWith(".copilot/settings.json"))).toBe(false);
    // Kimi renames each refresh into its credentials folder, so that folder (and its refresh lock's) is linked whole; its
    // sign-in files are copied only where a link cannot be made.
    expect(homed.signInFolders.map(({ source, target, noSymlink }) => ({ source, target, ...(noSymlink ? { noSymlink } : {}) }))).toEqual([
      { source: "/data/.kimi-code/credentials", target: `${bob}/.kimi-code/credentials` },
      { source: "/data/.kimi-code/oauth", target: `${bob}/.kimi-code/oauth` },
      { source: "/data/.fx/logins", target: `${bob}/.fx/logins`, noSymlink: true },
      { source: "/data/.fx/credentials", target: `${bob}/.fx/credentials`, noSymlink: true },
    ]);
    for (const file of ["kimi-code.json", "kimi-code-env-0e4f99c69cc27850.json"]) {
      expect(homed.signInFolders[0]!.files).toContainEqual({ source: `/data/.kimi-code/credentials/${file}`, target: `${bob}/.kimi-code/credentials/${file}` });
      expect(homed.shared.some((entry) => entry.target.endsWith(file))).toBe(false);
    }
    expect(homed.shared).toContainEqual({ source: "/data/.kimi-code/config.toml", target: `${bob}/.kimi-code/config.toml` });
    // Transcripts and session state are never shared: only sign-in files are named.
    for (const file of homed.shared) expect(file.target).not.toMatch(/projects|sessions|history/);
    expect(homed.shared.every((file) => file.target.startsWith(`${bob}/`))).toBe(true);
  });

  it("moves an engine folder the environment names: in the server's HOME to the same place, elsewhere to one of its own", () => {
    const plan = join(dataDir, "providers", "chatgpt-plan", "abc", "codex");
    const homed = homedSpawn({ HOME: serverHome, CLAUDE_CONFIG_DIR: "/data/.claude-work", CODEX_HOME: plan, XDG_CACHE_HOME: "/var/cache/x", GROK_HOME: "relative/grok" },
      { dataDir, serverHome, home: bob });
    expect(homed.env.CLAUDE_CONFIG_DIR).toBe(`${bob}/.claude-work`);
    expect(homed.env.CODEX_HOME).toMatch(new RegExp(`^${bob}/\\.omb-folders/CODEX_HOME-[0-9a-f]{12}$`));
    expect(homed.env.XDG_CACHE_HOME).toMatch(new RegExp(`^${bob}/\\.omb-folders/XDG_CACHE_HOME-[0-9a-f]{12}$`));
    expect(homed.env.GROK_HOME).toBe("relative/grok");
    expect(homed.folders).toEqual(expect.arrayContaining([`${bob}/.claude-work`, homed.env.CODEX_HOME, homed.env.XDG_CACHE_HOME]));
    expect(homed.personal).toEqual([{ source: "/data/.claude-work/.credentials.json", target: `${bob}/.claude-work/.credentials.json` }]);
    expect(homed.shared).toContainEqual({ source: `${plan}/auth.json`, target: `${homed.env.CODEX_HOME}/auth.json` });
    // The same folder in two audiences lands in each one's own home.
    const other = homedSpawn({ HOME: serverHome, CODEX_HOME: plan }, { dataDir, serverHome, home: owner });
    expect(other.env.CODEX_HOME!.slice(owner.length)).toBe(homed.env.CODEX_HOME!.slice(bob.length));
  });

  it("keeps two ChatGPT accounts' Codex homes apart in one audience, each with its own login", () => {
    const work = chatgptAccountHome("chatgpt-work", dataDir), spare = chatgptAccountHome("chatgpt-spare", dataDir);
    const [a, b] = [work, spare].map((CODEX_HOME) => homedSpawn({ HOME: serverHome, CODEX_HOME }, { dataDir, serverHome, home: bob }));
    expect(a!.env.CODEX_HOME).not.toBe(b!.env.CODEX_HOME);
    expect(a!.shared).toContainEqual({ source: `${work}/auth.json`, target: `${a!.env.CODEX_HOME}/auth.json` });
    expect(b!.shared).toContainEqual({ source: `${spare}/auth.json`, target: `${b!.env.CODEX_HOME}/auth.json` });
    expect(a!.shared.some((file) => file.source.startsWith(`${spare}/`) || file.target.startsWith(`${b!.env.CODEX_HOME}/`))).toBe(false);
  });

  it("follows a Pi agent folder the environment names, with its login, and keeps ~/.pi/agent's otherwise", () => {
    expect(homedSpawn({ HOME: serverHome }, { dataDir, serverHome, home: bob }).shared)
      .toContainEqual({ source: "/data/.pi/agent/auth.json", target: `${bob}/.pi/agent/auth.json` });
    const own = join(dataDir, "providers", "pi-own", "abc", "agent");
    const homed = homedSpawn({ HOME: serverHome, PI_CODING_AGENT_DIR: own }, { dataDir, serverHome, home: bob });
    expect(homed.env.PI_CODING_AGENT_DIR).toMatch(new RegExp(`^${bob}/\\.omb-folders/PI_CODING_AGENT_DIR-[0-9a-f]{12}$`));
    expect(homed.folders).toContain(homed.env.PI_CODING_AGENT_DIR);
    expect(homed.shared).toContainEqual({ source: `${own}/auth.json`, target: `${homed.env.PI_CODING_AGENT_DIR}/auth.json` });
    expect(homedSpawn({ HOME: serverHome, PI_CODING_AGENT_DIR: "/data/.pi-work" }, { dataDir, serverHome, home: bob }).env.PI_CODING_AGENT_DIR).toBe(`${bob}/.pi-work`);
  });

  it("plans fx's multi-account login store with private no-symlink folders and keeps settings.json per audience", () => {
    const homed = homedSpawn({ HOME: serverHome }, { dataDir, serverHome, home: bob });
    const renameReplaced = ["auth.json", "chatgpt-auth.json", "grok-auth.json", "google-auth.json"];
    for (const file of renameReplaced) {
      expect(homed.shared).toContainEqual({ source: `/data/.fx/${file}`, target: `${bob}/.fx/${file}`, noBind: true });
    }
    for (const file of ["logins.json", "api-key", "gemini-api-key"]) {
      expect(homed.shared).toContainEqual({ source: `/data/.fx/${file}`, target: `${bob}/.fx/${file}` });
    }
    expect(homed.shared.some((file) => file.target.endsWith("/.fx/settings.json"))).toBe(false);
    const fxFolders = homed.signInFolders.filter((folder) => folder.source.startsWith("/data/.fx/"));
    expect(fxFolders).toEqual([
      { source: "/data/.fx/logins", target: `${bob}/.fx/logins`, files: [], noSymlink: true },
      { source: "/data/.fx/credentials", target: `${bob}/.fx/credentials`, files: [], noSymlink: true },
    ]);

    const boxPlan = planBox(
      { dataDir, home: serverHome, codeRoots: [], engineRoots: [], bridges: [] },
      { command: "fx", args: ["acp"], cwd: bob, env: homed.env, home: homed.home, shared: homed.shared, signInFolders: homed.signInFolders },
    );
    expect(boxPlan.mounts).toContainEqual({ kind: "bind", source: "/data/.fx/logins", target: `${bob}/.fx/logins`, optional: true });
    expect(boxPlan.mounts).toContainEqual({ kind: "bind", source: "/data/.fx/credentials", target: `${bob}/.fx/credentials`, optional: true });
    expect(boxPlan.mounts).toContainEqual({ kind: "bind", source: "/data/.fx/logins.json", target: `${bob}/.fx/logins.json`, optional: true });
    for (const file of renameReplaced) {
      expect(boxPlan.mounts.some((mount) => mount.kind === "bind" && mount.target === `${bob}/.fx/${file}`), file).toBe(false);
    }

    const custom = homedSpawn({ HOME: serverHome, FX_HOME: "/data/.fx-work" }, { dataDir, serverHome, home: bob });
    expect(custom.env.FX_HOME).toBe(`${bob}/.fx-work`);
    expect(custom.shared).toContainEqual({ source: "/data/.fx-work/logins.json", target: `${bob}/.fx-work/logins.json` });
    expect(custom.signInFolders).toContainEqual({ source: "/data/.fx-work/credentials", target: `${bob}/.fx-work/credentials`, files: [], noSymlink: true });

    const scratch = mkdtempSync(join(tmpdir(), "omb-fx-layout-"));
    try {
      const teamDir = join(scratch, "server", ".fx", "credentials");
      const audDir = join(scratch, "bob", ".fx", "credentials");
      mkdirSync(teamDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(teamDir, "acct-1.json"), '{"version":2}\n', { mode: 0o600 });
      expect(linkSignInFolder({ source: teamDir, target: audDir, noSymlink: true })).toBe("linked");
      expect(lstatSync(audDir).isSymbolicLink()).toBe(false);
      expect(lstatSync(audDir).isDirectory()).toBe(true);
      expect(statSync(audDir).mode & 0o777).toBe(0o700);
      expect(readFileSync(join(audDir, "acct-1.json"), "utf8")).toBe('{"version":2}\n');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("an environment already in an engine home is the server's again, so nothing is moved twice", () => {
    const once = homedSpawn({ HOME: serverHome, CLAUDE_CONFIG_DIR: "/data/.claude-work" }, { dataDir, serverHome, home: bob });
    const twice = homedSpawn(once.env, { dataDir, serverHome, home: bob });
    expect(twice.env).toEqual(once.env);
    expect(twice.shared).toContainEqual({ source: "/data/.codex/auth.json", target: `${bob}/.codex/auth.json` });
    expect(twice.shared.filter((file) => file.source.startsWith(`${dataDir}/engine-homes/`))).toEqual([]);
  });
});

describe("the audience homes made so far", () => {
  const root = mkdtempSync(join(tmpdir(), "omb-engine-homes-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  it("are the team's, the group chats' and the people's, never the held folder or anything else there", () => {
    for (const name of ["team", `member-${"a".repeat(16)}`, `room-${"b".repeat(16)}`, ".held", ".migrated-x", "member-xyz"]) mkdirSync(join(root, "engine-homes", name), { recursive: true });
    expect(audienceHomes(root).map((dir) => dir.slice(join(root, "engine-homes").length + 1)).sort()).toEqual([`member-${"a".repeat(16)}`, `room-${"b".repeat(16)}`, "team"]);
  });
});
