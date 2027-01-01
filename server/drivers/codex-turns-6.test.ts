// Codex turns on the fake CLI, part 6; the fixture is server/testing/codex-driver-turns.ts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import { CODEX_SIGN_IN_EXPIRED, codexLimitFacts, codexNotSignedIn, codexSignInRefused, codexThreadBusyHelp, codexUserError } from "./codex-errors.ts";
import { CODEX_USAGE_LIMIT_REACHED } from "../../shared/codex-usage-limit.ts";
import * as codexProcess from "./codex-process.ts";
import * as procs from "../procs.ts";
import * as windowsCliTree from "../windows-cli-tree.ts";
import { useCodexTurns } from "../testing/codex-driver-turns.ts";
import { hostTimeout } from "../testing/host-timeout.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));
describe("CodexDriver turns (fake app-server)", () => {
  const fx = useCodexTurns();

  describe("Codex's own retries and a refused ChatGPT sign-in", () => {
    const signedIn = () => {
      const codexHome = join(fx.scratch, ".codex");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { refresh_token: "expired-fixture" } }));
      return { HOME: fx.scratch, USERPROFILE: fx.scratch, CODEX_HOME: codexHome };
    };
    const runTurn = async (threadId: string, model?: string) => {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "hi", ...(model ? { model } : {}) });
      const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      return { done, errors: fx.recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId) };
    };

    it("keeps reconnects Codex will retry out of the transcript, and a turn that then succeeds leaves no error", async () => {
      await fx.create({ mode: "retry-then-complete", environment: signedIn() });
      const { done, errors } = await runTurn("t-reconnect");
      expect(done).toMatchObject({ ok: true });
      expect(errors).toEqual([]);
    });

    it("says an expired sign-in once, in plain words with sign-in, and Settings asks for it until a turn succeeds", async () => {
      await fx.create({ mode: "signin-refused", environment: signedIn() });
      const { done, errors } = await runTurn("t-refused");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ setup: true });
      const message = (errors[0] as { message: string }).message;
      expect(message.startsWith(CODEX_SIGN_IN_EXPIRED)).toBe(true);
      expect(message).toContain("workspace routing discovery unauthorized (401)");
      expect(message).not.toContain("Reconnecting");
      expect(done).toMatchObject({ ok: false, stopReason: message });
      expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      const refused = await fx.instance.snapshot();
      expect(refused).toMatchObject({ state: "available", authenticated: false, reason: CODEX_SIGN_IN_EXPIRED });
      expect(refused).not.toHaveProperty("account");

      process.env.FAKE_CODEX_MODE = "happy";
      expect((await runTurn("t-after")).done).toMatchObject({ ok: true });
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    });

    it("clears the mark when Codex stores a new sign-in", async () => {
      const environment = signedIn();
      await fx.create({ mode: "signin-refused", environment });
      await runTurn("t-refused-again");
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: false });
      writeFileSync(join(environment.CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { refresh_token: "new-fixture" } }));
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    });

    it("counts a 401 after Codex tried to recover its sign-in as a refused sign-in", async () => {
      await fx.create({ mode: "auth-recovery", environment: signedIn() });
      const { errors } = await runTurn("t-recovery");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ setup: true, message: expect.stringContaining(CODEX_SIGN_IN_EXPIRED) });
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: false });
    });

    it("leaves the ChatGPT sign-in alone for a custom provider's 401, and its success clears no refusal", async () => {
      await fx.create({ mode: "key-401", environment: signedIn() });
      const { errors } = await runTurn("t-provider-401", "badprov::badmodel");
      expect(errors).toHaveLength(1);
      expect((errors[0] as { message: string }).message).not.toMatch(/ChatGPT/);
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });

      process.env.FAKE_CODEX_MODE = "signin-refused";
      await runTurn("t-official-refused");
      process.env.FAKE_CODEX_MODE = "happy";
      expect((await runTurn("t-provider-ok", "badprov::badmodel")).done).toMatchObject({ ok: true });
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: false, reason: CODEX_SIGN_IN_EXPIRED });
    });

    it("offers no quick model while signed in with a ChatGPT account, which refuses models its catalog lists", async () => {
      const environment = signedIn();
      await fx.create({ environment });
      expect(fx.instance.quickModelsUsable?.()).toBe(false);
      writeFileSync(join(environment.CODEX_HOME, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-fixture", tokens: null }));
      // Codex is asked who the changed login is, and its answer stands from then on.
      await vi.waitFor(() => expect(fx.instance.quickModelsUsable?.()).toBe(true), { timeout: 10_000 });
      await fx.instance.dispose();
      await fx.create({ managed: true });
      expect(fx.instance.quickModelsUsable?.()).toBe(true);
      await fx.instance.dispose();
      await fx.create({ authMode: "chatgpt-plan" });
      expect(fx.instance.quickModelsUsable?.()).toBe(false);
    });

    it("does not call a refused API-key login an expired ChatGPT sign-in", async () => {
      const environment = signedIn();
      writeFileSync(join(environment.CODEX_HOME, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-fixture", tokens: null }));
      await fx.create({ mode: "key-401", environment });
      const { errors } = await runTurn("t-api-key-401");
      expect(errors).toHaveLength(1);
      expect((errors[0] as { message: string }).message).not.toMatch(/ChatGPT/);
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    });

    it.each(["recovered-403", "recovered-401", "recovering-403"])(
      "does not count %s (a recovered sign-in, or a 403) as a refused sign-in", async (mode) => {
        await fx.create({ mode, environment: signedIn() });
        const { errors } = await runTurn(`t-${mode}`);
        expect(errors).toHaveLength(1);
        expect((errors[0] as { message: string }).message).not.toMatch(/ChatGPT/);
        await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });
      });

    it("leaves the sign-in alone for a tool's 401", async () => {
      await fx.create({ mode: "mcp-401", environment: signedIn() });
      const { done, errors } = await runTurn("t-mcp-401");
      expect(done).toMatchObject({ ok: true });
      expect(errors).toEqual([]);
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    });

    it("reports an older Codex's error, which carries no willRetry, once and as before", async () => {
      await fx.create({ mode: "legacy-error", environment: signedIn() });
      const { done, errors } = await runTurn("t-legacy");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ message: "stream disconnected before completion" });
      expect(errors[0]).not.toHaveProperty("setup");
      expect(done).toMatchObject({ ok: false, stopReason: "stream disconnected before completion" });
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    });

    it("reads only Codex's own sign-in failures as refused", () => {
      expect(codexSignInRefused({ message: "anything", codexErrorInfo: "unauthorized" })).toBe(true);
      expect(codexSignInRefused({ message: "x", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } })).toBe(true);
      expect(codexSignInRefused({ message: "Your access token could not be refreshed. Please log out and sign in again." })).toBe(true);
      expect(codexSignInRefused({ message: "x", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 503 } } })).toBe(false);
      expect(codexSignInRefused({ message: "unexpected status 401 Unauthorized", codexErrorInfo: null })).toBe(false);
      expect(codexSignInRefused({ message: "Reconnecting... 1/5", codexErrorInfo: "serverOverloaded" })).toBe(false);
    });

    it.each([["this computer", undefined], ["My Cloud", "home"]])("ends the turn at once, without starting Codex, when Codex has no login on %s", async (_where, role) => {
      if (role) vi.stubEnv("OMB_CLOUD_ROLE", role);
      const codexHome = join(fx.scratch, ".codex");
      mkdirSync(codexHome, { recursive: true });
      await fx.create({ mode: "logged-out", environment: { HOME: fx.scratch, USERPROFILE: fx.scratch, CODEX_HOME: codexHome } });
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: false });
      const spawn = vi.spyOn(procs, "spawnCli");
      const { done, errors } = await runTurn("t-no-login");
      expect(errors).toEqual([expect.objectContaining({ message: codexNotSignedIn(), setup: true })]);
      expect(codexNotSignedIn().includes("Sign-ins don't copy over when you move to My Cloud.")).toBe(Boolean(role));
      expect(done).toMatchObject({ ok: false, stopReason: "auth_required", unsent: true });
      expect(spawn).not.toHaveBeenCalled();
    });

    it("says Codex isn't signed in when Codex ran a turn holding no login", async () => {
      const codexHome = join(fx.scratch, ".codex");
      mkdirSync(codexHome, { recursive: true });
      await fx.create({ environment: { HOME: fx.scratch, USERPROFILE: fx.scratch, CODEX_HOME: codexHome, FAKE_CODEX_MISSING_BEARER: "1", FAKE_CODEX_STATE: join(fx.scratch, "launches") } });
      const { done, errors } = await runTurn("t-no-bearer");
      expect(errors).toEqual([expect.objectContaining({ message: codexNotSignedIn(), setup: true })]);
      expect(done).toMatchObject({ ok: false });
      expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    });

    it.each([
      ["ran the turn", "api-key-configured", { FAKE_CODEX_MISSING_BEARER: "1" }],
      ["refused turn/start", "unauthorized", {}],
    ])("asks Codex about its login again once Codex %s without the login it reported", async (_failed, mode, failure) => {
      const codexHome = join(fx.scratch, ".codex");
      mkdirSync(codexHome, { recursive: true });
      await fx.create({ mode, environment: { HOME: fx.scratch, USERPROFILE: fx.scratch, CODEX_HOME: codexHome, FAKE_CODEX_STATE: join(fx.scratch, "launches"), ...failure } });
      await expect(runTurn("t-login-gone")).resolves.toMatchObject({ errors: [expect.objectContaining({ message: codexNotSignedIn() })] });
      process.env.FAKE_CODEX_MODE = "logged-out";
      const spawn = vi.spyOn(procs, "spawnCli");
      const { done, errors } = await runTurn("t-after-login-gone");
      expect(errors).toEqual([expect.objectContaining({ message: codexNotSignedIn(), setup: true })]);
      expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
      expect(spawn).not.toHaveBeenCalled();
    });

    it("runs the turn again once when Codex started without the login it has now", async () => {
      vi.stubEnv("FAKE_CODEX_RETRY_SCALE", "0.001");
      await fx.create({ environment: { ...signedIn(), FAKE_CODEX_MISSING_BEARER: "1", FAKE_CODEX_STATE: join(fx.scratch, "launches") } });
      const { done, errors } = await runTurn("t-login-race");
      expect(done).toMatchObject({ ok: true });
      expect(errors).toEqual([]);
      expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toEqual([expect.objectContaining({ attempt: 1, reason: "auth" })]);
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    });

    it("runs a turn again only once for a login race", async () => {
      vi.stubEnv("FAKE_CODEX_RETRY_SCALE", "0.001");
      await fx.create({ environment: { ...signedIn(), FAKE_CODEX_MISSING_BEARER: "2", FAKE_CODEX_STATE: join(fx.scratch, "launches") } });
      const { done, errors } = await runTurn("t-login-race-twice");
      expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
      expect(errors).toEqual([expect.objectContaining({ setup: true })]);
      expect(done).toMatchObject({ ok: false });
    });

    it.each(["signin-refused", "auth-recovery"])("runs a refused turn (%s) again once when another Codex stored a new login meanwhile", async (mode) => {
      vi.stubEnv("FAKE_CODEX_RETRY_SCALE", "0.001");
      const environment = signedIn();
      await fx.create({ mode, environment });
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-rotated", text: "hi" });
      writeFileSync(join(environment.CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { refresh_token: "rotated-fixture" } }));
      process.env.FAKE_CODEX_MODE = "happy";
      await expect(fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).resolves.toMatchObject({ ok: true });
      expect(fx.recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
      expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
      await expect(fx.instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    });

    it("says a ChatGPT account's Codex usage limit is OpenAI's, not MausBot's, and leaves a custom provider's words alone", async () => {
      await fx.create({ mode: "usage-limit" });
      const { done, errors } = await runTurn("t-limit");
      expect(errors).toHaveLength(1);
      const message = (errors[0] as { message: string }).message;
      expect(message.startsWith(CODEX_USAGE_LIMIT_REACHED)).toBe(true);
      expect(message).toContain("resets at 5:23 PM");
      expect(errors[0]).not.toHaveProperty("setup");
      expect(done).toMatchObject({ ok: false, stopReason: message });
      const custom = await runTurn("t-limit-custom", "badprov::badmodel");
      expect((custom.errors[0] as { message: string }).message).toMatch(/^You've hit your usage limit\. Upgrade to Pro/);
    });
  });

  it("words Codex's own usage limit and missing login plainly, only for Codex's own sign-in", () => {
    const plus = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 5:23 PM.";
    const said = codexUserError(plus, "own");
    expect(said).toContain("ChatGPT");
    expect(said).toContain("not your MausBot plan");
    expect(said).toMatch(/It resets at 5:23 PM \([^)]+\)\./);
    expect(said).not.toContain("Pro");
    expect(codexUserError("You've hit your usage limit for gpt-6.1-sol. Switch to another model now, or try again at Oct 17th, 2026 5:23 PM.", "own"))
      .toContain("resets at Oct 17th, 2026 5:23 PM (");
    expect(codexUserError("You've hit your usage limit.", "own")).not.toContain("resets at");
    expect(codexUserError("Quota reached.", "own", "usageLimitExceeded")).toContain(CODEX_USAGE_LIMIT_REACHED);
    expect(codexUserError(plus, "other")).toBe(plus);
    expect(codexLimitFacts(plus, "own"), "the account's limit, with its reset on Codex's own sign-in").toEqual({ limit: "engine", limitResetsAt: expect.any(Number) });
    expect(codexLimitFacts(plus, "plan")).toEqual({ limit: "engine" });
    expect(codexLimitFacts("You've hit your usage limit for gpt-6.1-sol. Switch to another model now, or try again at Oct 17th, 2026 5:23 PM.", "own"))
      .toEqual({ limit: "model", limitResetsAt: new Date(2026, 9, 17, 17, 23, 0).getTime() });
    expect(codexLimitFacts("Quota reached.", "own", "usageLimitExceeded")).toEqual({ limit: "engine" });
    expect(codexLimitFacts(`${"x".repeat(40)}subscription_sharing_usage_limit_exceeded`, "plan")).toEqual({ limit: "engine" });
    expect(codexLimitFacts("stream disconnected before completion", "own")).toEqual({});
    const noBearer = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
    expect(codexUserError(noBearer, "own")).toBe(codexNotSignedIn());
    expect(codexUserError(noBearer, "other")).toBe(noBearer);
    const busy = "thread 01a1f7c2-b3ae-7802-aa96-a15555ce8e3b already has an active writer";
    expect(codexUserError(busy, "own")).toBe(codexThreadBusyHelp());
    expect(codexUserError(busy, "plan")).toBe(codexThreadBusyHelp());
  });

  it("auto-retries a transient turn/start failure, then completes with one final message", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "2";
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "codex-launches");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-retry", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === true);

    const retries = fx.recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(retries.every((e) => e.delayMs > 0 && typeof e.reason === "string")).toBe(true);
    expect(fx.recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    const replies = fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies).toHaveLength(1);
  }, 20_000);

  it("does not repeat an accepted instruction update when turn/start retries", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "instruction-retry");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    mkdirSync(NATIVE_DIR, { recursive: true });
    await fx.create({ mode: "resume" });
    await fx.instance.adapter.sendTurn({
      threadId: "t-instruction-retry", text: "continue", system: "Updated rules.", resumeCursor: "old-session",
    });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === true);
    await flushNativeLog("t-instruction-retry");
    const outgoing = readFileSync(join(NATIVE_DIR, "t-instruction-retry.ndjson"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.dir === "out");
    expect(outgoing.filter((entry) => entry.msg.method === "thread/inject_items")).toHaveLength(1);
    expect(outgoing.filter((entry) => entry.msg.method === "turn/start")).toHaveLength(2);
  });

  it("stops retrying at the attempt cap and settles as failed", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "9";
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "codex-launches-cap");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-cap", text: "hi" });

    await expect(fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false)).resolves.toBeTruthy();
    const retries = fx.recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
  }, 20_000);

  it("interrupting one thread does not cancel another thread's retry", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "2";
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "codex-launches-concurrent");
    await fx.create();

    const first = fx.instance.adapter.sendTurn({ threadId: "t-codex-stop", text: "stop me" });
    const second = fx.instance.adapter.sendTurn({ threadId: "t-codex-continue", text: "keep going" });
    await fx.recorder.until((e) => e.type === "turn.retrying" && e.threadId === "t-codex-stop");
    await fx.recorder.until((e) => e.type === "turn.retrying" && e.threadId === "t-codex-continue");
    await fx.instance.adapter.interruptTurn("t-codex-stop");

    await expect(
      fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-codex-continue"),
    ).resolves.toMatchObject({ ok: true });
    await Promise.allSettled([first, second]);
  }, 20_000);

  it("an interrupt during the retry backoff settles the turn at once, not after the wait", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "9";
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "codex-launches-cancel-backoff");
    process.env.FAKE_CODEX_RETRY_SCALE = "60"; // long backoff — we cancel inside it
    await fx.create();
    const turn = fx.instance.adapter.sendTurn({ threadId: "t-codex-cancel-backoff", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.retrying");
    await fx.instance.adapter.interruptTurn("t-codex-cancel-backoff");

    const done = await Promise.race([
      fx.recorder.until((e) => e.type === "turn.completed"),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
    ]);
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    await turn;
  }, 20_000);

  it("never retries after agent text already streamed (duplicate-text hazard)", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_PARTIAL_FAILS = "1";
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "codex-launches-partial");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-partial", text: "hi" });

    await expect(fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false)).resolves.toBeTruthy();
    expect(fx.recorder.events.some((e) => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it.each(["timeout", "error"])("does not replay a tool completed before a turn/start %s", async (reply) => {
    const actions = join(fx.scratch, "early-tool-actions.jsonl");
    const rpcTimeout = codexProcess.codexRpcTimeoutMs;
    vi.spyOn(codexProcess, "codexRpcTimeoutMs").mockImplementation((method) => method === "turn/start" ? 300 : rpcTimeout(method));
    vi.stubEnv("FAKE_CODEX_ACTION_LOG", actions);
    vi.stubEnv("FAKE_CODEX_RETRY_SCALE", "0.001");
    await fx.create({ mode: `early-tool-${reply}`, environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    await fx.instance.adapter.sendTurn({ threadId: `t-early-tool-${reply}`, text: "record one action" });
    const done = await fx.recorder.until((event) => event.type === "turn.completed");

    expect(readFileSync(actions, "utf8").trim().split("\n")).toHaveLength(1);
    expect(done).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect(fx.recorder.events.filter((event) => event.type === "turn.retrying")).toHaveLength(0);
    expect(fx.recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
      expect.objectContaining({ message: expect.stringContaining("A tool action may have run. Check its effects before trying again.") }),
    ]);
    expect(fx.recorder.events.filter((event) => (event.type === "item.started" || event.type === "item.completed") && event.itemType === "tool")).toHaveLength(0);
  });

  it("retries a transient app-server crash before the turn starts", async () => {
    process.env.FAKE_CODEX_LAUNCH_CRASHES = "1";
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "codex-launch-crash");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-codex-launch-crash", text: "hi" });
      await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === true);
      const retries = fx.recorder.events.filter((e) => e.type === "turn.retrying");
      expect(retries.map((e) => e.attempt)).toEqual([1]);
      expect(fx.recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      const replies = fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
      expect(replies).toHaveLength(1);
    } finally {
      delete process.env.FAKE_CODEX_LAUNCH_CRASHES;
      delete process.env.FAKE_CODEX_STATE;
      delete process.env.FAKE_CODEX_RETRY_SCALE;
    }
  }, 20_000);
  it("never replays a turn after turn/start was acknowledged, even for a transient-looking exit", async () => {
    const ackGate = join(fx.scratch, "ack-crash-gate");
    process.env.FAKE_CODEX_ACK_CRASH = ackGate;
    // This listener shares the driver's stdout dispatch and the fake polls the gate on a later turn, so the
    // crash stderr can never overtake the parsed ack.
    const realSpawnCli = procs.spawnCli;
    const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation((...args: Parameters<typeof procs.spawnCli>) => {
      const child = realSpawnCli(...args);
      let stdoutSeen = "";
      child.stdout.on("data", (c: Buffer) => {
        stdoutSeen += c.toString();
        if (stdoutSeen.includes(`"result":{"turn":{"id":"turn-1"}}`)) writeFileSync(ackGate, "");
      });
      return child;
    });
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-codex-ack-crash", text: "hi" });
      const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false);
      expect(done).toMatchObject({ stopReason: "exit_before_result" });
      expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      const error = fx.recorder.events.find((e) => e.type === "runtime.error");
      expect(error?.message).toContain("connection reset");
    } finally {
      spawnSpy.mockRestore();
      delete process.env.FAKE_CODEX_ACK_CRASH;
    }
  }, 20_000);
  it("redacts credential-shaped text from the stderr shown in a failed turn's error", async () => {
    const ackGate = join(fx.scratch, "redact-ack-crash-gate");
    process.env.FAKE_CODEX_ACK_CRASH = ackGate;
    const token = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const realSpawnCli = procs.spawnCli;
    const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation((...args: Parameters<typeof procs.spawnCli>) => {
      const child = realSpawnCli(...args);
      let stdoutSeen = "";
      child.stdout.on("data", (c: Buffer) => {
        stdoutSeen += c.toString();
        if (stdoutSeen.includes(`"result":{"turn":{"id":"turn-1"}}`)) writeFileSync(ackGate, "");
      });
      child.stderr.on("data", (c: Buffer) => {
        if (c.toString().includes("connection reset")) child.stderr.emit("data", Buffer.from(` webhook signing secret whsec_${"A".repeat(32)} api key ${token}`));
      });
      return child;
    });
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-codex-ack-crash-redact", text: "hi" });
      const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false);
      expect(done).toMatchObject({ stopReason: "exit_before_result" });
      const error = fx.recorder.events.find((e) => e.type === "runtime.error");
      expect(error?.message).toContain("connection reset");
      expect(error?.message).not.toContain(token);
      expect(error?.message).not.toContain(`whsec_${"A".repeat(32)}`);
    } finally {
      spawnSpy.mockRestore();
      delete process.env.FAKE_CODEX_ACK_CRASH;
    }
  }, 20_000);

  it("does not blame stale stderr when the app-server is killed mid-turn", async () => {
    const stderrGate = join(fx.scratch, "exit-mid-turn-stderr-gate");
    const killGate = join(fx.scratch, "exit-mid-turn-kill-gate");
    process.env.FAKE_CODEX_EXIT_MID_TURN = stderrGate;
    process.env.FAKE_CODEX_EXIT_MID_TURN_KILL = killGate;
    // The gate file is visible to the fake only on a later event-loop turn, after the driver's own stderr
    // listener ran, so the stale line is consumed before any stdout parse.
    const realSpawnCli = procs.spawnCli;
    const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation((...args: Parameters<typeof procs.spawnCli>) => {
      const child = realSpawnCli(...args);
      child.stderr.on("data", (c: Buffer) => {
        if (c.toString().includes("426")) writeFileSync(stderrGate, "");
      });
      return child;
    });
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-codex-exit-mid-turn", text: "hi" });
      await fx.recorder.until((e) => e.type === "content.delta" && e.streamKind === "reasoning_text");
      writeFileSync(killGate, "");
      const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false);
      expect(done).toMatchObject({ stopReason: "exit_before_result" });
      expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      const error = fx.recorder.events.find((e) => e.type === "runtime.error");
      // Windows has no signals: TerminateProcess closes with exit code 1 and signal null.
      const exitWording = process.platform === "win32" ? "codex exited 1 before turn/completed" : "signal SIGKILL";
      expect(error?.message).toContain(exitWording);
      expect(error?.message).toContain("no stderr after the last app-server output");
      expect(error?.message).not.toContain("426");
    } finally {
      spawnSpy.mockRestore();
      delete process.env.FAKE_CODEX_EXIT_MID_TURN;
      delete process.env.FAKE_CODEX_EXIT_MID_TURN_KILL;
    }
  }, 20_000);
  // win32 turns process.kill into TerminateProcess, so a signal close event cannot happen there.
  (process.platform === "win32" ? it.skip : it)("treats a signal-killed app-server as terminal even with transient stderr", async () => {
    process.env.FAKE_CODEX_LAUNCH_KILLS = "1";
    const stateFile = join(fx.scratch, "launch-kills.json");
    process.env.FAKE_CODEX_STATE = stateFile;
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-codex-launch-kill", text: "hi" });
      const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false);
      expect(done).toMatchObject({ stopReason: "exit_before_result" });
      expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      const error = fx.recorder.events.find((e) => e.type === "runtime.error");
      expect(error?.message).toContain("signal SIGKILL");
      expect(readFileSync(stateFile, "utf8")).toBe("1");
    } finally {
      delete process.env.FAKE_CODEX_LAUNCH_KILLS;
      delete process.env.FAKE_CODEX_STATE;
    }
  }, 20_000);
  it("treats a silent pre-ack exit as terminal instead of retrying off lifetime stderr", async () => {
    process.env.FAKE_CODEX_LAUNCH_SILENT = "1";
    const stateFile = join(fx.scratch, "launch-silent.json");
    process.env.FAKE_CODEX_STATE = stateFile;
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-codex-launch-silent", text: "hi" });
      const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === false);
      expect(done).toMatchObject({ stopReason: "exit_before_result" });
      expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      const error = fx.recorder.events.find((e) => e.type === "runtime.error");
      expect(error?.message).toContain("codex exited 1 before turn/completed");
      expect(readFileSync(stateFile, "utf8")).toBe("1");
    } finally {
      delete process.env.FAKE_CODEX_LAUNCH_SILENT;
      delete process.env.FAKE_CODEX_STATE;
    }
  }, 20_000);
  it("does not announce a retry when Stop races a transient handshake failure", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    const stateFile = join(fx.scratch, "stop-race.json");
    process.env.FAKE_CODEX_STATE = stateFile;
    process.env.FAKE_CODEX_RETRY_SCALE = "0.01";
    try {
      await fx.create();
      await fx.instance.adapter.sendTurn({ threadId: "t-codex-stop-race", text: "hi" });
      await fx.recorder.until((e) => e.type === "session.started");
      await fx.instance.adapter.interruptTurn("t-codex-stop-race");
      await fx.recorder.until((e) => e.type === "turn.completed");
      expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    } finally {
      delete process.env.FAKE_CODEX_TRANSIENTS;
      delete process.env.FAKE_CODEX_STATE;
      delete process.env.FAKE_CODEX_RETRY_SCALE;
    }
  }, 20_000);
  it.each(["start", "resume"] as const)(
    "banks this turn's usage after a coalesced thread/%s response and restored usage notification",
    async (mode) => {
      process.env.FAKE_CODEX_RESTORED_USAGE = "1";
      try {
        await fx.create({ mode: mode === "resume" ? "resume" : undefined });
        await fx.instance.adapter.sendTurn({
          threadId: `t-codex-restored-usage-${mode}`, text: "hi",
          ...(mode === "resume" ? { resumeCursor: "codex-thread-1" } : {}),
        });
        await fx.recorder.until((e) => e.type === "turn.completed");
        expect(fx.recorder.events.find((e) => e.type === "thread.token-usage.updated")).toMatchObject({ input: 107, output: 13, cachedInput: 54 });
        expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });
        expect(fx.recorder.events.filter((e) => e.type === "thread.token-usage.updated")).toHaveLength(1);
      } finally {
        delete process.env.FAKE_CODEX_RESTORED_USAGE;
      }
    },
  );

  it("declares the effort levels the app-server accepts", async () => {
    await fx.create();
    expect(fx.instance.adapter.capabilities.effortLevels).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });

  it("sends effort (including ultra) on turn/start, and omits the key when unset", async () => {
    await fx.create();
    const dump = join(fx.scratch, "effort.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-effort", text: "hi", effort: "xhigh" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params.effort).toBe("xhigh");

    const ultraDump = join(fx.scratch, "effort-ultra.json");
    process.env.FAKE_CODEX_DUMP = ultraDump;
    await fx.instance.adapter.sendTurn({ threadId: "t-effort-ultra", text: "hi", effort: "ultra" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-effort-ultra");
    const ultraSeen = JSON.parse(readFileSync(ultraDump, "utf8"));
    expect(ultraSeen.calls.find((c: any) => c.method === "turn/start").params.effort).toBe("ultra");
  });

  it("sends no effort key when the turn has none", async () => {
    await fx.create();
    const dump = join(fx.scratch, "no-effort.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-no-effort", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params).not.toHaveProperty("effort");
  });

  it("runs a Fast or Ultrafast row on its base model with that service tier for that turn only", async () => {
    await fx.create();
    const dump = join(fx.scratch, "fast.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-fast", text: "hi", model: "gpt-5.5+priority", effort: "high" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const threadStart = seen.calls.find((c: any) => c.method === "thread/start");
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(threadStart.params).toMatchObject({ model: "gpt-5.5", modelProvider: "openai" });
    expect(threadStart.params).not.toHaveProperty("serviceTier");
    expect(turnStart.params).toMatchObject({ serviceTierForTurn: "priority", effort: "high" });
    expect(turnStart.params).not.toHaveProperty("serviceTier");

    const ultraDump = join(fx.scratch, "ultrafast.json");
    process.env.FAKE_CODEX_DUMP = ultraDump;
    await fx.instance.adapter.sendTurn({ threadId: "t-ultrafast", text: "hi", model: "gpt-6.2-sol+ultrafast" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-ultrafast");

    const ultraSeen = JSON.parse(readFileSync(ultraDump, "utf8"));
    const ultraThreadStart = ultraSeen.calls.find((c: any) => c.method === "thread/start");
    const ultraTurnStart = ultraSeen.calls.find((c: any) => c.method === "turn/start");
    expect(ultraThreadStart.params).toMatchObject({
      model: "gpt-6.2-sol",
      modelProvider: "openai",
    });
    expect(ultraThreadStart.params).not.toHaveProperty("serviceTier");
    expect(ultraTurnStart.params).toMatchObject({
      serviceTierForTurn: "ultrafast",
    });
    expect(ultraTurnStart.params).not.toHaveProperty("serviceTier");
  });

  it.each(["start", "resume"] as const)("runs a plain row at Standard after thread/%s", async (mode) => {
    await fx.create({ mode: mode === "resume" ? "resume" : undefined });
    const dump = join(fx.scratch, "plain.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-plain", text: "hi", model: "gpt-6.2-sol",
      ...(mode === "resume" ? { resumeCursor: "codex-thread-1" } : {}),
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const threadRequest = seen.calls.find((c: any) => c.method === `thread/${mode}`);
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(threadRequest.params).toMatchObject({ model: "gpt-6.2-sol", modelProvider: "openai" });
    expect(threadRequest.params).not.toHaveProperty("serviceTier");
    expect(turnStart.params).toMatchObject({ serviceTierForTurn: "default" });
    expect(turnStart.params).not.toHaveProperty("serviceTier");
  });
  it("waits for a pending Windows worker capture before any Stop terminates the process", async () => {
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-capture-race", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");
    let release!: () => void;
    const captured = new Promise<void>((resolve) => { release = resolve; });
    const capture = vi.spyOn(windowsCliTree, "captureWindowsChildren").mockReturnValue(captured);
    vi.spyOn(windowsCliTree, "windowsCaptureSettled").mockImplementation(() => capture.mock.calls.length ? captured : Promise.resolve());
    const kill = vi.spyOn(procs, "killCliTree");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    let stops: Promise<void>[];
    try {
      const first = fx.instance.adapter.interruptTurn("t-codex-capture-race");
      await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
      // A second Stop while the capture is pending skips the protocol interrupt and goes straight to termination.
      const second = fx.instance.adapter.interruptTurn("t-codex-capture-race");
      stops = [first, second];
      await new Promise((wake) => setTimeout(wake, 100));
      expect(kill).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", platform);
      release();
    }
    await Promise.all(stops!);
    expect(kill).toHaveBeenCalled();
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: false, stopReason: "interrupted" });
  }, hostTimeout(20_000));

  it("lifts redacted displaySummary from mcpToolCall arguments without setting command-only summary", async () => {
    const token = `ghp_${"c".repeat(36)}`;
    process.env.FAKE_CODEX_TOOL_SUMMARY = `Fixture alpha lookup with ${token}`;
    try {
      await fx.create({ mode: "mcp-tool-summary" });
      await fx.instance.adapter.sendTurn({ threadId: "t-codex-mcp-summary", text: "lookup alpha" });
      await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-codex-mcp-summary");
      const started = fx.recorder.events.find((e) => e.type === "item.started" && e.itemType === "tool" && e.itemId === "mcp-sum-1");
      expect(started).toMatchObject({
        type: "item.started",
        itemType: "tool",
        title: "probe_lookup",
        displaySummary: expect.stringContaining("Fixture alpha lookup"),
      });
      expect(started && "summary" in started ? started.summary : undefined).toBeUndefined();
      expect(JSON.stringify(started)).not.toContain(token);
      expect(JSON.stringify(started)).not.toContain("ghp_");
    } finally {
      delete process.env.FAKE_CODEX_TOOL_SUMMARY;
    }
  });
});
