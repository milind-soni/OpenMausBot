// The engine homes in a real box, where one can run: Linux with an unprivileged bubblewrap (a Cloud home, the Fly test
// machine). Elsewhere the suite says so and skips, like the box's own self-check.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bwrapArgs, planBox, type BoxRequest } from "../bot-box/plan.ts";
import { detectBox } from "../bot-box/detect.ts";
import { audienceHome, engineHomesRoot, homedSpawn } from "./layout.ts";
import { linkSignInFolder, syncSignIns } from "./sign-ins.ts";

const detection = detectBox({ env: { ...process.env, OMB_BOT_BOX: "1" } });
const available = detection.box === "bwrap" && detection.tools !== null;
const root = mkdtempSync(join(tmpdir(), "omb-engine-box-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const serverHome = join(root, "home"), dataDir = join(serverHome, ".openmausbot");
const owner = audienceHome(dataDir, "member:p_olive"), bob = audienceHome(dataDir, "member:p_bob");
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const cwd = join(dataDir, "task-workspaces", "bot-a", "t-owner");

function runInBox(request: Omit<BoxRequest, "command" | "args" | "cwd">, script: string): string {
  const plan = planBox({ dataDir, home: serverHome, codeRoots: [], engineRoots: [], bridges: [] }, { command: "/bin/sh", args: [], cwd, ...request });
  const ran = spawnSync(detection.tools!.bwrap, [...bwrapArgs(plan), "--", "/bin/sh", "-c", script], {
    env: Object.fromEntries(Object.entries(request.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), encoding: "utf8", timeout: 30_000,
  });
  return `${ran.stdout}${ran.stderr}`;
}

describe.skipIf(!available)(`engine homes in a real box (${available ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
  const homed = homedSpawn({ HOME: serverHome, PATH: "/usr/bin:/bin" }, { dataDir, serverHome, home: owner });
  beforeAll(() => {
    put(join(serverHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "tok-1" } }));
    put(join(serverHome, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "subscription-of-nobody-here" } }));
    put(join(bob, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "bobs-own-subscription" } }));
    put(join(serverHome, ".claude", "projects", "legacy", "0a1b2c3d-0000-4222-8333-444455556666.jsonl"), "the shared home's lighthouse");
    put(join(owner, ".claude", "projects", "p", "owner-session.jsonl"), "the owner's own");
    put(join(bob, ".claude", "projects", "p", "bob-session.jsonl"), "bob's secret is sardine");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(dataDir, "workspaces", "bot-a"), { recursive: true });
    syncSignIns(homed.shared);
  });
  const script = [
    'ls -R "$HOME/.claude/projects"',
    `cat "${join(bob, ".claude", "projects", "p", "bob-session.jsonl")}" 2>/dev/null || echo BOB-UNREADABLE`,
    `ls -a "${engineHomesRoot(dataDir)}"`,
    `grep -rl lighthouse "${serverHome}" 2>/dev/null || echo SHARED-HOME-UNREADABLE`,
    'cat "$HOME/.claude/.credentials.json" 2>/dev/null || echo NO-CLAUDE-SIGN-IN',
    'cat "$HOME/.codex/auth.json"; echo',
    'printf x > "$HOME/.codex/.next" && mv "$HOME/.codex/.next" "$HOME/.codex/auth.json" 2>/dev/null || echo RENAME-REFUSED',
    `printf '%s' '{"tokens":{"access_token":"tok-refreshed"}}' > "$HOME/.codex/auth.json" && echo WROTE-IN-PLACE`,
  ].join("\n");

  it("a shell in the Owner's turn sees the Owner's home and the team's sign-in, never Bob's transcripts, Bob's own Claude sign-in or the server's HOME", () => {
    const output = runInBox({ env: homed.env, home: homed.home, shared: homed.shared }, script);
    expect(output).toContain("owner-session.jsonl");
    expect(output).not.toContain("sardine");
    expect(output).toContain("BOB-UNREADABLE");
    expect(output).not.toContain(bob.slice(engineHomesRoot(dataDir).length + 1));
    expect(output).not.toContain("lighthouse");
    expect(output).toContain("SHARED-HOME-UNREADABLE");
    expect(output).toContain('"access_token":"tok-1"');
    // A Claude subscription sign-in is each person's own: neither the server's HOME's nor Bob's reaches the Owner's box.
    expect(output).toContain("NO-CLAUDE-SIGN-IN");
    expect(output).not.toContain("subscription-of-nobody-here");
    expect(output).not.toContain("bobs-own-subscription");
    // The team's file is bound: a rename over it is refused (EBUSY on a bind) and a write in place lands in the team's file.
    expect(output).toContain("RENAME-REFUSED");
    expect(output).toContain("WROTE-IN-PLACE");
    expect(JSON.parse(readFileSync(join(serverHome, ".codex", "auth.json"), "utf8")).tokens.access_token).toBe("tok-refreshed");
  }, 60_000);

  it("an engine that renames its refresh into its sign-in folder (kimi-code 2.5.2) writes the team's sign-in from the box", () => {
    put(join(serverHome, ".kimi-code", "credentials", "kimi-code.json"), '{"access_token":"at-0","refresh_token":"rt-0"}');
    const kimiFolders = homed.signInFolders.filter((folder) => folder.target.includes(".kimi-code"));
    expect(kimiFolders.length).toBeGreaterThan(0);
    for (const folder of kimiFolders) expect(linkSignInFolder(folder, Date.now(), [], { targetRoot: homed.home })).toMatch(/^(?:linked|same)$/);
    const kimi = '"$HOME/.kimi-code/credentials"';
    const output = runInBox({ env: homed.env, home: homed.home, shared: homed.shared, signInFolders: kimiFolders }, [
      `cat ${kimi}/kimi-code.json; echo`,
      `printf '%s' '{"access_token":"at-1","refresh_token":"rt-1"}' > ${kimi}/.kimi-code.json.tmp && mv ${kimi}/.kimi-code.json.tmp ${kimi}/kimi-code.json && echo RENAMED || echo RENAME-REFUSED`,
      'mkdir "$HOME/.kimi-code/oauth/kimi-code.lock" && echo LOCKED',
    ].join("\n"));
    expect(output).toContain('"refresh_token":"rt-0"');
    expect(output).toContain("RENAMED");
    expect(output).toContain("LOCKED");
    expect(JSON.parse(readFileSync(join(serverHome, ".kimi-code", "credentials", "kimi-code.json"), "utf8")).refresh_token).toBe("rt-1");
    // The lock is the team's too, so two audiences never refresh one token at once.
    expect(existsSync(join(serverHome, ".kimi-code", "oauth", "kimi-code.lock"))).toBe(true);
  }, 60_000);

  it("allows temp-file rename over unbound fx auth.json in a box and syncs the refresh back while keeping settings.json per audience", () => {
    const teamAuth = join(serverHome, ".fx", "auth.json");
    put(teamAuth, '{"token":"fx-0"}');
    const older = new Date(Date.now() - 60_000);
    utimesSync(teamAuth, older, older);
    const fxFolders = homed.signInFolders.filter((folder) => folder.target.includes(".fx"));
    expect(fxFolders.length).toBeGreaterThan(0);
    for (const folder of fxFolders) expect(linkSignInFolder(folder, Date.now(), [], { targetRoot: homed.home })).toMatch(/^(?:linked|same)$/);
    syncSignIns(homed.shared, () => [], Date.now(), { targetRoot: homed.home });
    const output = runInBox({ env: homed.env, home: homed.home, shared: homed.shared, signInFolders: homed.signInFolders }, [
      'cat "$HOME/.fx/auth.json"; echo',
      'printf \'{"token":"fx-1"}\' > "$HOME/.fx/.auth.json.tmp" && mv "$HOME/.fx/.auth.json.tmp" "$HOME/.fx/auth.json" && echo FX-RENAMED || echo FX-RENAME-REFUSED',
      'printf \'{"mode":"ask"}\' > "$HOME/.fx/settings.json"',
    ].join("\n"));
    expect(output).toContain('"token":"fx-0"');
    expect(output).toContain("FX-RENAMED");
    syncSignIns(homed.shared.filter((file) => file.noBind), () => [], Date.now(), { settledMs: 0, targetRoot: homed.home });
    expect(JSON.parse(readFileSync(teamAuth, "utf8")).token).toBe("fx-1");
    expect(existsSync(join(serverHome, ".fx", "settings.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(owner, ".fx", "settings.json"), "utf8")).mode).toBe("ask");
  }, 60_000);

  it("without an engine home (the box as it was) the same shell reads the shared home's transcripts", () => {
    const output = runInBox({ env: { HOME: serverHome, PATH: "/usr/bin:/bin" } }, `grep -rl lighthouse "${serverHome}/.claude" || echo NONE`);
    expect(output).toContain("0a1b2c3d-0000-4222-8333-444455556666.jsonl");
  }, 60_000);
});
