import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { ClaudeLoginController, claudeLoginCode, claudeLoginPrompt, claudeSignInLink } from "./claude-login-auth.ts";

// A stand-in for the Claude CLI's `auth login` / `auth status --json`; never the network or a real credential.
const FAKE = `#!/usr/bin/env node
import { appendFileSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.HOME;
const mode = process.env.FAKE_AUTH_MODE || 'success';
const args = process.argv.slice(2);
appendFileSync(join(home, 'calls.jsonl'), JSON.stringify({ args, home, configDir: process.env.CLAUDE_CONFIG_DIR, browser: process.env.BROWSER }) + '\\n');
if (args.join(' ') === 'auth status --json') {
  if (mode === 'status-broken') { process.stdout.write('not json\\n'); process.exit(0); }
  if (mode === 'status-error-out') { process.stdout.write(JSON.stringify({ loggedIn: false }) + '\\n'); process.exit(2); }
  const signedIn = mode.startsWith('already') || existsSync(join(home, 'authenticated'));
  process.stdout.write(JSON.stringify({ loggedIn: signedIn, authMethod: signedIn ? 'claude.ai' : undefined }) + '\\n');
  process.exit(signedIn ? 0 : 1);
} else if (args.join(' ') === 'auth login') {
  writeFileSync(join(home, 'pid'), String(process.pid));
  if (mode === 'no-url') { setInterval(() => {}, 1000); }
  else {
    process.stdout.write('\\u001b[1mOpening browser to sign in…\\u001b[0m\\n');
    const link = mode === 'evil' ? 'https://evil.example/oauth/authorize?code=true' : 'https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&state=abc';
    process.stdout.write('If the browser didn\\'t open, visit: ' + link + '\\n');
    process.stdout.write('Paste code here if prompted > ');
    if (mode === 'already-crash') setTimeout(() => process.exit(1), 100);
    let buffered = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buffered += chunk;
      if (!buffered.includes('\\n')) return;
      const code = buffered.split('\\n')[0].trim();
      if (mode === 'echo') {
        // A terminal-style echo, wrapped at 16 columns and written in pieces.
        for (let at = 0; at < code.length; at += 16) process.stdout.write(code.slice(at, at + 16) + (at + 16 < code.length ? '\\r\\n' : '\\n'));
      }
      if (code.startsWith('GOODCODE')) {
        writeFileSync(join(home, 'authenticated'), 'fixture only');
        process.stdout.write('Login successful\\n');
        process.exit(0);
      }
      process.stderr.write('Invalid authorization code\\n');
      process.exit(1);
    });
  }
} else if (args.join(' ') === 'auth logout') {
  if (mode === 'logout-hang' || mode === 'logout-ignore-term') {
    if (mode === 'logout-ignore-term') process.on('SIGTERM', () => {});
    writeFileSync(join(home, 'logout-pid'), String(process.pid));
    setInterval(() => {}, 1000);
  }
  else {
    if (mode !== 'logout-lies') { try { unlinkSync(join(home, 'authenticated')); } catch {} }
    process.stdout.write('Logged out\\n');
    process.exit(0);
  }
} else {
  process.stderr.write('unsupported fixture command\\n');
  process.exit(2);
}
`;

describe("the sign-in link and code checks", () => {
  it("accepts only Anthropic's own https pages and complete lines", () => {
    expect(claudeSignInLink("https://claude.com/cai/oauth/authorize?code=true&state=x")).toContain("claude.com");
    expect(claudeSignInLink("https://platform.claude.com/oauth/code/callback")).toBeTruthy();
    expect(claudeSignInLink("https://console.anthropic.com/oauth/authorize")).toBeTruthy();
    expect(claudeSignInLink("http://claude.com/x")).toBeNull();
    expect(claudeSignInLink("https://evil.example/claude.com")).toBeNull();
    expect(claudeSignInLink("https://claude.com.evil.example/x")).toBeNull();
    expect(claudeSignInLink("https://user:pw@claude.com/x")).toBeNull();
    expect(claudeLoginPrompt("Opening browser…\nIf the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true")).toBeNull();
    expect(claudeLoginPrompt("Opening browser…\nIf the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true\nPaste code")).toEqual({ authorizationUrl: "https://claude.com/cai/oauth/authorize?code=true" });
    expect(claudeLoginPrompt("visit: https://evil.example/x\n")).toBeNull();
    expect(claudeLoginCode("  GOODCODE#abc ")).toBe("GOODCODE#abc");
    expect(claudeLoginCode("short")).toBeNull();
    expect(claudeLoginCode("has spaces in it here")).toBeNull();
    // The login code Claude emails belongs on Claude's page, not here.
    expect(claudeLoginCode("085764")).toBeNull();
    expect(claudeLoginCode("08576412")).toBeNull();
    expect(claudeLoginCode("085764123")).toBe("085764123");
  });
});

describe("Claude server-owned sign-in", () => {
  let home: string;
  let cli: string;
  let controllers: ClaudeLoginController[];
  const create = (mode = "success", overrides: Partial<ConstructorParameters<typeof ClaudeLoginController>[0]> = {}) => {
    const controller = new ClaudeLoginController({
      cli,
      environment: () => ({ ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), FAKE_AUTH_MODE: mode }),
      startupTimeoutMs: 5000,
      lifetimeMs: 3000,
      completeTimeoutMs: 3000,
      terminateTimeoutMs: 50,
      ...overrides,
    });
    controllers.push(controller);
    return controller;
  };
  const calls = () => readFileSync(join(home, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omb-claude-login-"));
    cli = join(home, "fake-claude.mjs");
    writeFileSync(cli, FAKE, { mode: 0o700 });
    chmodSync(cli, 0o700);
    controllers = [];
  });
  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.dispose()));
    await removeTempDir(home);
  });

  it("shows the link, takes the pasted code once, and confirms the login with the status command", async () => {
    let refreshed = 0;
    const controller = create("success", { onAuthenticated: async () => { refreshed++; } });
    const start = await controller.start();
    expect(start).toMatchObject({ phase: "waiting", authorizationUrl: "https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&state=abc" });
    expect(start.userCode).toBeUndefined();
    expect(start.flowId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await controller.start()).flowId).toBe(start.flowId);
    await controller.complete(start.flowId!, " GOODCODE#abc\n");
    const done = await controller.get(start.flowId!);
    expect(done).toMatchObject({ phase: "succeeded", flowId: start.flowId, authorizationUrl: null, expiresAt: null });
    expect(done.output).not.toContain("Login successful");
    expect(refreshed).toBe(1);
    expect(calls().map((call) => call.args)).toEqual([["auth", "status", "--json"], ["auth", "login"], ["auth", "status", "--json"]]);
    expect(calls().every((call) => call.home === home && call.configDir === join(home, ".claude"))).toBe(true);
    expect(calls()[1].browser).toBe(process.platform === "win32" ? undefined : "true");
    await expect(controller.complete(start.flowId!, "GOODCODE#abc")).rejects.toThrow(/no longer available/);
  });

  it("reports a rejected code without keeping the process, and refuses malformed codes before sending", async () => {
    const controller = create();
    const start = await controller.start();
    await expect(controller.complete(start.flowId!, "bad")).rejects.toThrow(/login code Claude emails you, enter it on Claude's page, click Authorize/);
    await expect(controller.complete(start.flowId!, "08576412")).rejects.toThrow(/not the code from Claude's page/);
    await expect(controller.complete(start.flowId!, "WRONGCODE#abc")).rejects.toThrow(/did not accept that code/);
    expect(await controller.get(start.flowId!)).toMatchObject({ phase: "failed" });
    const pid = Number(readFileSync(join(home, "pid"), "utf8"));
    await expect.poll(() => alive(pid)).toBe(false);
  });

  describe("sign-out", () => {
    const signedIn = () => writeFileSync(join(home, "authenticated"), "fixture only");

    it("removes the stored sign-in for this account's directory, confirms it, and allows a new sign-in", async () => {
      signedIn();
      const controller = create("success");
      await controller.signOut();
      expect(existsSync(join(home, "authenticated"))).toBe(false);
      expect(calls().map((call) => call.args)).toEqual([["auth", "logout"], ["auth", "status", "--json"]]);
      expect(calls().every((call) => call.configDir === join(home, ".claude"))).toBe(true);
      const start = await controller.start();
      expect(start).toMatchObject({ phase: "waiting", authorizationUrl: expect.stringContaining("https://claude.com/") });
    });

    it("refuses to pull a sign-in away while a browser is completing it", async () => {
      const controller = create("no-url", { startupTimeoutMs: 5000 });
      const starting = controller.start();
      // The start rejects once cancelled below; listen before that happens.
      const startRejected = expect(starting).rejects.toThrow("cancelled");
      await expect.poll(() => {
        try {
          return calls().some((call) => call.args.join(" ") === "auth login");
        } catch {
          return false;
        }
      }, { timeout: 10_000 }).toBe(true);
      await expect(controller.signOut()).rejects.toThrow("sign-in in progress");
      await expect(create("success").signOut()).rejects.toThrow("sign-in is running");
      expect(calls().map((call) => call.args)).not.toContainEqual(["auth", "logout"]);
      await controller.cancel();
      await startRejected;
    });

    it("fails closed when Claude Code still reports a login, or cannot answer", async () => {
      signedIn();
      await expect(create("logout-lies").signOut()).rejects.toThrow("still reports a sign-in");
      await expect(create("status-broken").signOut()).rejects.toThrow("could not confirm the sign-out");
    });

    it("stops a hung logout and releases the credential home", async () => {
      signedIn();
      await expect(create("logout-hang", { startupTimeoutMs: 200 }).signOut()).rejects.toThrow("still reports a sign-in");
      await expect(create("success").signOut()).resolves.toBeUndefined();
      expect(existsSync(join(home, "authenticated"))).toBe(false);
    });

    it.skipIf(process.platform === "win32")("forcibly stops a logout that ignores graceful termination", async () => {
      signedIn();
      const controller = create("logout-ignore-term", { startupTimeoutMs: 1500 });
      let outcome = "pending";
      const pending = controller.signOut().then(() => { outcome = "succeeded"; }, () => { outcome = "failed"; });
      let pid: number | undefined;
      try {
        await expect.poll(() => existsSync(join(home, "logout-pid")), { timeout: 2500 }).toBe(true);
        pid = Number(readFileSync(join(home, "logout-pid"), "utf8"));
        await expect.poll(() => outcome, { timeout: 4000 }).toBe("failed");
        expect(alive(pid)).toBe(false);
        await expect(create("success").signOut()).resolves.toBeUndefined();
      } finally {
        if (pid !== undefined && alive(pid)) process.kill(-pid, "SIGKILL");
        await pending;
      }
    });

    it("disposal stops an in-progress logout before returning", async () => {
      signedIn();
      const controller = create("logout-hang", { startupTimeoutMs: 10_000 });
      const pending = controller.signOut().catch(() => {});
      let pid: number | undefined;
      try {
        await expect.poll(() => existsSync(join(home, "logout-pid")), { timeout: 2500 }).toBe(true);
        pid = Number(readFileSync(join(home, "logout-pid"), "utf8"));
        await controller.dispose();
        expect(alive(pid)).toBe(false);
        await expect(create("success").signOut()).resolves.toBeUndefined();
      } finally {
        if (pid !== undefined && alive(pid)) {
          if (process.platform === "win32") process.kill(pid, "SIGKILL");
          else process.kill(-pid, "SIGKILL");
        }
        await pending;
      }
    });

    it("does not accept a failed status command as proof of sign-out", async () => {
      signedIn();
      await expect(create("status-error-out").signOut()).rejects.toThrow("could not confirm the sign-out");
    });

    it("names a missing CLI and a removed provider plainly", async () => {
      await expect(create("success", { cli: join(home, "missing-claude") }).signOut()).rejects.toThrow("not installed on this server");
      const controller = create("success");
      await controller.dispose();
      await expect(controller.signOut()).rejects.toThrow("provider was removed");
    });
  });

  it("signs an account that is already signed in in again, and counts only a code the CLI took", async () => {
    const controller = create("already");
    const start = await controller.start();
    expect(start).toMatchObject({ phase: "waiting", authorizationUrl: expect.stringContaining("https://claude.com/") });
    expect(calls().map((call) => call.args)).toEqual([["auth", "status", "--json"], ["auth", "login"]]);
    await controller.complete(start.flowId!, "GOODCODE#abc");
    expect((await controller.get(start.flowId!)).phase).toBe("succeeded");

    const again = await controller.start();
    expect(again.flowId).not.toBe(start.flowId);
    await expect(controller.complete(again.flowId!, "WRONGCODE#abc")).rejects.toThrow(/did not accept that code/);
    expect((await controller.get(again.flowId!)).phase).toBe("failed");
  });

  it("never reads the sign-in from before as this one's when the CLI stops without a code", async () => {
    const controller = create("already-crash");
    const start = await controller.start();
    await expect.poll(async () => (await controller.get(start.flowId!)).phase, { timeout: 5000 }).toBe("failed");
  });

  it("shows the CLI's own lines up to the code, without escape codes, and nothing it writes once it has the code", async () => {
    const code = "GOODCODE-Zq81TfPw3LmXv0Rk7YsJ#st4te";
    const controller = create("echo");
    const start = await controller.start();
    const before = await controller.get(start.flowId!);
    expect(before.output?.[0]).toBe("Opening browser to sign in…");
    expect(before.output).toContainEqual(expect.stringContaining("https://claude.com/cai/oauth/authorize"));
    await controller.complete(start.flowId!, code);
    const after = await controller.get(start.flowId!);
    expect(after.phase).toBe("succeeded");
    expect(after.output).toEqual(before.output);
    const said = JSON.stringify(after);
    for (let at = 0; at + 4 <= code.length; at++) expect(said, code.slice(at, at + 4)).not.toContain(code.slice(at, at + 4));
    expect([said.includes("\u001b"), said.includes("\\u001b")]).toEqual([false, false]);
  });

  it("shows why Claude Code refused a code", async () => {
    const controller = create();
    const start = await controller.start();
    await expect(controller.complete(start.flowId!, "WRONGCODE#abc")).rejects.toThrow(/did not accept that code/);
    const status = await controller.get(start.flowId!);
    expect(status).toMatchObject({ phase: "failed", message: expect.stringMatching(/did not accept that code/) });
    expect(status.output).not.toContain("Invalid authorization code");
    expect(JSON.stringify(status)).not.toContain("WRONGCODE");
  });

  it("says the link expired, and to start again", async () => {
    const controller = create("success", { lifetimeMs: 1500 });
    const start = await controller.start();
    await expect.poll(async () => (await controller.get(start.flowId!)).phase, { timeout: 5000 }).toBe("expired");
    expect(await controller.get(start.flowId!)).toMatchObject({ message: "This sign-in link expired. Start again.", reason: "expired" });
  });

  it("never shows a link that is not Anthropic's, and times out instead", async () => {
    // The startup timeout lands before the 3s link lifetime, so the rejection names the missing link.
    const controller = create("evil", { startupTimeoutMs: 1000 });
    await expect(controller.start()).rejects.toThrow(/did not show a sign-in link/);
  });

  it("times out when the CLI prints no link, and cancel kills the process", async () => {
    const controller = create("no-url", { startupTimeoutMs: 20_000 });
    // the rejection lands during cancel(); the expectation must already be listening
    const started = expect(controller.start()).rejects.toThrow(/cancelled/);
    await expect.poll(() => { try { return readFileSync(join(home, "pid"), "utf8").length > 0; } catch { return false; } }).toBe(true);
    const pid = Number(readFileSync(join(home, "pid"), "utf8"));
    await controller.cancel();
    await started;
    await expect.poll(() => alive(pid)).toBe(false);
  });

  it("fails safely when the configured executable is missing", async () => {
    const controller = create("success", { cli: join(home, "missing-claude") });
    await expect(controller.start()).rejects.toThrow(/not installed|could not start|did not show/);
  });
});
