// The sign-in masks in a real box, where one can run: Linux with an unprivileged bubblewrap (a Cloud home, the Fly test
// machine). Elsewhere the suite says so and skips, like the box's own self-check.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { detectBox } from "./detect.ts";
import { bwrapArgs, planBox, type BoxRequest } from "./plan.ts";
import { signInMasks } from "./sign-in-masks.ts";

const detection = detectBox({ env: { ...process.env, OMB_BOT_BOX: "1" } });
const available = detection.box === "bwrap" && detection.tools !== null;
const root = realpathSync(mkdtempSync(join(tmpdir(), "omb-sign-in-box-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const home = join(root, "home"), dataDir = join(home, ".openmausbot");
const cwd = join(dataDir, "task-workspaces", "bot-a", "t-1");
const claude = join(home, ".claude", ".credentials.json"), codex = join(home, ".codex", "auth.json");
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

function runInBox(engine: string, script: string): string {
  const request: BoxRequest = { command: "/bin/sh", args: [], cwd, env: { HOME: home, PATH: "/usr/bin:/bin" }, engine };
  const plan = planBox({ dataDir, home, codeRoots: [], engineRoots: [], bridges: [] }, request, signInMasks({ home, dataDir, env: request.env, engine }));
  const ran = spawnSync(detection.tools!.bwrap, [...bwrapArgs(plan), "--", "/bin/sh", "-c", script], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 30_000 });
  if (ran.error || ran.signal || ran.status !== 0) throw new Error(`the box did not run: ${ran.error?.message ?? ran.signal ?? ran.status}: ${ran.stderr}`);
  return `${ran.stdout}${ran.stderr}`;
}

describe.skipIf(!available)(`sign-in masks in a real box (${available ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
  beforeAll(() => {
    put(claude, '{"claudeAiOauth":{"accessToken":"claude-secret"}}');
    put(codex, '{"tokens":{"access_token":"codex-1"}}');
    put(join(home, ".omb-edge", "caddy", "site.key"), "edge-secret");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(dataDir, "workspaces", "bot-a"), { recursive: true });
  });

  it("a Codex bot's shell reads and refreshes its own login, and never Claude's or the edge's keys", () => {
    const before = readdirSync(home).sort();
    const output = runInBox("codex", [
      `cat "${claude}"; echo " CLAUDE-END"`,
      `grep -r edge-secret "${home}/.omb-edge" 2>/dev/null || echo EDGE-UNREADABLE`,
      `printf x > "${claude}" 2>/dev/null || echo MASK-NOT-WRITABLE`,
      `mv "${claude}" "${home}/stolen" 2>/dev/null || echo MASK-NOT-MOVABLE`,
      `printf x > "${home}/.claude/.next" && mv "${home}/.claude/.next" "${claude}" 2>/dev/null || echo MASK-NOT-REPLACEABLE`,
      `cat "${codex}"; echo`,
      `mv "${home}/.codex/auth.json" "${home}/.codex/moved" 2>/dev/null || echo OWN-RENAME-REFUSED`,
      `printf '%s' '{"tokens":{"access_token":"codex-2"}}' > "${codex}" && echo WROTE-IN-PLACE`,
    ].join("\n"));
    expect(output).not.toContain("claude-secret");
    expect(output).toContain(" CLAUDE-END");
    expect(output).toContain("EDGE-UNREADABLE");
    expect(output).toContain("MASK-NOT-WRITABLE");
    expect(output).toContain("MASK-NOT-MOVABLE");
    expect(output).toContain("MASK-NOT-REPLACEABLE");
    expect(output).toContain("codex-1");
    expect(output).toContain("OWN-RENAME-REFUSED");
    expect(output).toContain("WROTE-IN-PLACE");
    expect(readFileSync(codex, "utf8")).toContain("codex-2");
    expect(readFileSync(claude, "utf8")).toContain("claude-secret");
    expect(readdirSync(home).sort()).toEqual(before);
  }, 60_000);

  it("a bot cannot rename a sign-in's folder away so the next box reads it at another path", () => {
    const first = runInBox("codex", [
      `mv "${home}/.claude" "${home}/moved-claude" 2>/dev/null || echo FOLDER-NOT-MOVABLE`,
      `rm -rf "${home}/.claude" 2>/dev/null; ls "${claude}" >/dev/null 2>&1 && echo STILL-THERE`,
    ].join("\n"));
    expect(first).toContain("FOLDER-NOT-MOVABLE");
    expect(first).toContain("STILL-THERE");
    const second = runInBox("codex", `cat "${home}/moved-claude/.credentials.json" 2>/dev/null || echo NOT-MOVED; cat "${claude}"; echo " END"`);
    expect(second).toContain("NOT-MOVED");
    expect(second).not.toContain("claude-secret");
    expect(readFileSync(claude, "utf8")).toContain("claude-secret");
  }, 60_000);

  it("leaves no empty sign-in file behind for an engine that never signed in here", () => {
    runInBox("claudeAgent", "true");
    expect(readdirSync(home)).not.toContain(".grok");
    expect(readdirSync(home)).not.toContain(".gemini");
  }, 60_000);

  it("an fx bot on a My Cloud renames auth.json into place without EBUSY, while other engines still cannot read it", () => {
    const fxAuth = join(home, ".fx", "auth.json");
    put(fxAuth, '{"token":"fx-1"}');
    try {
      const fxOut = runInBox("fxAgent", [
        `cat "${fxAuth}"; echo`,
        `printf '%s' '{"token":"fx-2"}' > "${home}/.fx/.auth.json.tmp" && mv "${home}/.fx/.auth.json.tmp" "${fxAuth}" && echo FX-RENAMED || echo FX-RENAME-REFUSED`,
      ].join("\n"));
      expect(fxOut).toContain('"token":"fx-1"');
      expect(fxOut).toContain("FX-RENAMED");
      expect(readFileSync(fxAuth, "utf8")).toBe('{"token":"fx-2"}');

      for (const other of ["ompAgent", "claudeAgent"]) {
        const otherOut = runInBox(other, `cat "${fxAuth}" 2>/dev/null; echo " OTHER-END"`);
        expect(otherOut, other).not.toContain("fx-2");
        expect(otherOut, other).toContain(" OTHER-END");
      }
    } finally {
      rmSync(join(home, ".fx"), { recursive: true, force: true });
    }
  }, 60_000);

  it("an already-running foreign box stays isolated when an fx box atomically renames refreshed auth files into ~/.fx", async () => {
    const fxAuth = join(home, ".fx", "auth.json");
    const fxChatgpt = join(home, ".fx", "chatgpt-auth.json");
    put(fxAuth, '{"token":"fx-1"}');
    put(fxChatgpt, '{"token":"chatgpt-1"}');
    const foreignEnv = { HOME: home, PATH: "/usr/bin:/bin" };
    const foreignRequest: BoxRequest = { command: "/bin/sh", args: [], cwd, env: foreignEnv, engine: "claudeAgent" };
    const foreignPlan = planBox(
      { dataDir, home, codeRoots: [], engineRoots: [], bridges: [] },
      foreignRequest,
      signInMasks({ home, dataDir, env: foreignEnv, engine: "claudeAgent" }),
    );
    const foreignScript = [
      'printf "READY\\n"',
      "read _go",
      `cat "${fxAuth}" 2>/dev/null; echo " AUTH-END"`,
      `cat "${fxChatgpt}" 2>/dev/null; echo " CHATGPT-END"`,
      `ls -A "${home}/.fx" 2>/dev/null; echo " LS-END"`,
    ].join("\n");
    const foreign = spawn(
      detection.tools!.bwrap,
      [...bwrapArgs(foreignPlan), "--", "/bin/sh", "-c", foreignScript],
      { env: foreignEnv, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error(`foreign box did not become ready: ${stdout}${stderr}`)), 15_000);
        foreign.stdout.on("data", (chunk: Buffer | string) => {
          stdout += chunk.toString();
          if (stdout.includes("READY\n")) {
            clearTimeout(timer);
            resolveReady();
          }
        });
        foreign.stderr.on("data", (chunk: Buffer | string) => { stderr += chunk.toString(); });
        foreign.once("error", (error) => { clearTimeout(timer); rejectReady(error); });
        foreign.once("close", (code, signal) => {
          clearTimeout(timer);
          if (!stdout.includes("READY\n")) rejectReady(new Error(`foreign box exited before ready (${code ?? signal}): ${stderr}`));
        });
      });

      const fxOut = runInBox("fxAgent", [
        `cat "${fxAuth}"; echo`,
        `cat "${fxChatgpt}"; echo`,
        `printf '%s' '{"token":"fx-2"}' > "${home}/.fx/.auth.json.tmp" && mv "${home}/.fx/.auth.json.tmp" "${fxAuth}" && echo AUTH-RENAMED`,
        `printf '%s' '{"token":"chatgpt-2"}' > "${home}/.fx/.chatgpt-auth.json.tmp" && mv "${home}/.fx/.chatgpt-auth.json.tmp" "${fxChatgpt}" && echo CHATGPT-RENAMED`,
      ].join("\n"));
      expect(fxOut).toContain('"token":"fx-1"');
      expect(fxOut).toContain('"token":"chatgpt-1"');
      expect(fxOut).toContain("AUTH-RENAMED");
      expect(fxOut).toContain("CHATGPT-RENAMED");
      expect(readFileSync(fxAuth, "utf8")).toBe('{"token":"fx-2"}');
      expect(readFileSync(fxChatgpt, "utf8")).toBe('{"token":"chatgpt-2"}');

      const exitCode = await new Promise<number | null>((resolveClose, rejectClose) => {
        const timer = setTimeout(() => rejectClose(new Error(`foreign box timed out after rename: ${stdout}${stderr}`)), 15_000);
        foreign.once("error", (error) => { clearTimeout(timer); rejectClose(error); });
        foreign.once("close", (code) => { clearTimeout(timer); resolveClose(code); });
        foreign.stdin.end("go\n");
      });
      const combined = `${stdout}${stderr}`;
      expect(exitCode).toBe(0);
      expect(combined).toContain(" AUTH-END");
      expect(combined).toContain(" CHATGPT-END");
      expect(combined).toContain(" LS-END");
      for (const secret of ["fx-1", "fx-2", "chatgpt-1", "chatgpt-2", "auth.json", "chatgpt-auth.json"]) {
        expect(combined, secret).not.toContain(secret);
      }
    } finally {
      if (foreign.exitCode === null && foreign.signalCode === null) foreign.kill("SIGKILL");
      rmSync(join(home, ".fx"), { recursive: true, force: true });
    }
  }, 60_000);
});
