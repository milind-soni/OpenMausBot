// Codex turns on the fake CLI, part 4; the fixture is server/testing/codex-driver-turns.ts.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type RuntimeEvent } from "../contracts.ts";
import { DATA_DIR, NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import { ChatGptPlanAuthController } from "./chatgpt-plan-auth.ts";
import { chatgptAccountHome } from "./codex-account-home.ts";
import { recordEvents } from "../testing/events.ts";
import { CodexDriver } from "./codex.ts";
import { rebuiltSessionNotice } from "../resume-recovery.ts";
import { formatQuestionAnswers } from "../../shared/ask-question.ts";
import * as procs from "../procs.ts";
import { FAKE_CLI, codexSandboxSuffix, processIsAlive, useCodexTurns } from "../testing/codex-driver-turns.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));
describe("CodexDriver turns (fake app-server)", () => {
  const fx = useCodexTurns();

  it.each([
    ["Cloud home", "OMB_CLOUD_ROLE", "home"],
    ["hosted enterprise", "OMB_ADMIN_URL", "https://admin.example.test"],
  ])("signs each added ChatGPT account in on %s with Codex's device code, in a Codex home of its own", async (_name, variable, value) => {
    vi.stubEnv(variable, value);
    const planCalls = (["models", "accessToken", "snapshot", "start", "signOut"] as const)
      .map((method) => vi.spyOn(ChatGptPlanAuthController.prototype, method).mockRejectedValue(new Error("Unexpected plan call")));
    const personHome = join(fx.scratch, ".codex"), loginLog = join(fx.scratch, "logins.jsonl"), dump = join(fx.scratch, "turn.json");
    mkdirSync(personHome, { recursive: true });
    writeFileSync(join(personHome, "config.toml"), "model = \"gpt-fake-default\"\n");
    const firstLogin = JSON.stringify({ auth_mode: "chatgpt", email: "first@example.test", tokens: { access_token: "fixture-first" } });
    writeFileSync(join(personHome, "auth.json"), firstLogin);
    const shared = { HOME: fx.scratch, USERPROFILE: fx.scratch, FAKE_CODEX_LOGIN_FILE: "1", FAKE_CODEX_LOGIN_LOG: loginLog, FAKE_CODEX_DUMP: dump, FAKE_CODEX_DUMP_TURNS_ONLY: "1" };
    const make = (instanceId: string, email: string, config: object, environment: Record<string, string> = {}) => CodexDriver.create({
      instanceId, displayName: instanceId, enabled: true, environment: { ...shared, FAKE_CODEX_DEVICE_EMAIL: email, ...environment },
      config: { cli: FAKE_CLI, fullAuto: false, ...config },
    });
    const first = await make("codex", "unused@example.test", {}, { CODEX_HOME: personHome });
    const work = await make(`chatgpt-work-${variable}`, "work@example.test", { authMode: "chatgpt-plan" });
    const spare = await make(`chatgpt-spare-${variable}`, "spare@example.test", { authMode: "chatgpt-plan" });
    const workHome = chatgptAccountHome(`chatgpt-work-${variable}`), spareHome = chatgptAccountHome(`chatgpt-spare-${variable}`);
    try {
      expect(workHome).not.toBe(spareHome);
      for (const home of [workHome, spareHome]) {
        expect(home.startsWith(join(DATA_DIR, "providers", "chatgpt-plan") + sep)).toBe(true);
        if (process.platform !== "win32") expect(statSync(home).mode & 0o777).toBe(0o700);
      }
      expect(work.authenticationMethod).toBeUndefined();
      expect(work.signOut).toBeTypeOf("function");
      expect(await work.snapshot()).toMatchObject({ state: "available", authenticated: false });

      const started = await work.startAuthentication!();
      expect(started).toMatchObject({ phase: "waiting", authorizationUrl: "https://auth.openai.com/codex/device", userCode: "0CSG-0IXIM" });
      await vi.waitFor(async () => expect((await work.getAuthentication!(started.flowId!)).phase).toBe("succeeded"), { timeout: 10_000 });

      // Only the work account's home got a login; the first account's login is untouched and the spare has none.
      expect(JSON.parse(readFileSync(join(workHome, "auth.json"), "utf8"))).toMatchObject({ email: "work@example.test" });
      expect(lstatSync(join(workHome, "auth.json")).isSymbolicLink()).toBe(false);
      expect(existsSync(join(spareHome, "auth.json"))).toBe(false);
      expect(readFileSync(join(personHome, "auth.json"), "utf8")).toBe(firstLogin);
      expect(realpathSync(join(workHome, "config.toml"))).toBe(realpathSync(join(personHome, "config.toml")));
      const logins = readFileSync(loginLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(logins.filter((call) => call.codexHome === workHome).map((call) => call.args.join(" ")))
        .toEqual(["login status", "login status", "login --device-auth", "login status"]);
      expect(logins.filter((call) => call.codexHome !== workHome).every((call) => call.args.join(" ") === "login status")).toBe(true);

      expect(await work.snapshot()).toMatchObject({ authenticated: true, account: { email: "work@example.test" } });
      expect(await spare.snapshot()).toMatchObject({ authenticated: false });
      expect(await first.snapshot()).toMatchObject({ authenticated: true, account: { email: "first@example.test" } });

      // A turn of the work account runs with its home, never the first account's.
      const turns = recordEvents(work.adapter);
      await work.adapter.sendTurn({ threadId: "work-turn", text: "Fixture" });
      await turns.until((event) => event.type === "turn.completed");
      expect(turns.events.find((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).env.CODEX_HOME).toBe(workHome);

      // Signing the work account out removes only its login.
      await work.signOut!();
      expect(existsSync(join(workHome, "auth.json"))).toBe(false);
      expect(readFileSync(join(personHome, "auth.json"), "utf8")).toBe(firstLogin);
      expect(await work.snapshot()).toMatchObject({ authenticated: false });
      expect(await first.snapshot()).toMatchObject({ authenticated: true });
      for (const call of planCalls) expect(call).not.toHaveBeenCalled();
    } finally {
      await Promise.all([first, work, spare].map((engine) => engine.dispose()));
    }
  });

  it("keeps the browser ChatGPT plan sign-in on the person's own computer", async () => {
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "", options: [] });
    await fx.create({ authMode: "chatgpt-plan" });
    expect(fx.instance.authenticationMethod).toBe("browser-pkce");
  });

  it.each(["signOut", "dispose"] as const)("invalidates pending ChatGPT token/model preparation on %s", async (action) => {
    const catalog = { default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }] };
    let releaseToken!: (value: string) => void;
    let releaseCatalog!: (value: typeof catalog) => void;
    const pendingToken = new Promise<string>(resolve => { releaseToken = resolve; });
    const pendingCatalog = new Promise<typeof catalog>(resolve => { releaseCatalog = resolve; });
    const token = vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-plan-token");
    const models = vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "", options: [] });
    vi.spyOn(ChatGptPlanAuthController.prototype, "signOut").mockResolvedValue();
    const spawn = vi.spyOn(procs, "spawnCli");
    await fx.create({ authMode: "chatgpt-plan" });
    models.mockReturnValueOnce(pendingCatalog);
    const changed = action === "dispose" ? "provider was removed" : "account changed";
    const preparingModels = fx.instance.adapter.sendTurn({ threadId: "plan-pending-models", text: "Continue", model: catalog.default });
    const rejectedModels = expect(preparingModels).rejects.toThrow(changed);
    await vi.waitFor(() => expect(models).toHaveBeenCalledTimes(2));
    token.mockReturnValueOnce(pendingToken);
    const preparingToken = fx.instance.adapter.sendTurn({ threadId: "plan-pending-token", text: "Continue", model: catalog.default });
    const rejectedToken = expect(preparingToken).rejects.toThrow(changed);

    await fx.instance[action]!();
    releaseToken("stale-plan-token");
    releaseCatalog(catalog);
    await Promise.all([rejectedModels, rejectedToken]);
    expect(fx.instance.models).toEqual({ default: "", options: [] });
    expect(spawn).not.toHaveBeenCalled();
    expect(fx.recorder.events).toEqual([]);
  });

  it.each(["0.164.0", "0.166.0"])("rejects stale background generation after a pending %s version probe", async (version) => {
    const catalog = { default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }] };
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue(catalog);
    vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("old-synthetic-token");
    vi.spyOn(ChatGptPlanAuthController.prototype, "signOut").mockResolvedValue();
    vi.spyOn(ChatGptPlanAuthController.prototype, "start").mockRejectedValue(new Error("synthetic login"));
    let release!: (err: Error | null, stdout: string) => void;
    const probe = vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _opts, cb) => { release = cb; });
    const spawn = vi.spyOn(procs, "spawnCli");
    await fx.create({ authMode: "chatgpt-plan" });
    const result = fx.instance.generateMemoryText!("synthetic background prompt");
    const rejected = expect(result).rejects.toThrow("ChatGPT account changed");
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    await fx.instance.signOut!();
    await expect(fx.instance.startAuthentication!()).rejects.toThrow("synthetic login");
    release(null, `codex-cli ${version}`);
    await rejected;
    expect(spawn).not.toHaveBeenCalled();
  });

  it("blocks new ChatGPT turns and sign-in while active tasks stop and credentials revoke", async () => {
    const catalog = { default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }] };
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue(catalog);
    const token = vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-plan-token");
    let releaseRevocation!: () => void;
    const pendingRevocation = new Promise<void>(resolve => { releaseRevocation = resolve; });
    let revokeAsked!: () => void;
    const revoking = new Promise<void>(resolve => { revokeAsked = resolve; });
    const revoke = vi.spyOn(ChatGptPlanAuthController.prototype, "signOut").mockImplementation(() => { revokeAsked(); return pendingRevocation; });
    const start = vi.spyOn(ChatGptPlanAuthController.prototype, "start");
    const spawn = vi.spyOn(procs, "spawnCli");
    process.env.FAKE_CODEX_INTERRUPT_SILENT = "1";
    process.env.FAKE_CODEX_INTERRUPT_GRACE_MS = "60";
    await fx.create({ authMode: "chatgpt-plan", mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "plan-running", text: "Continue", model: catalog.default });
    await fx.recorder.until(event => event.type === "request.opened");
    const signingOut = fx.instance.signOut!();
    const assertBlocked = async () => {
      await expect(fx.instance.adapter.sendTurn({ threadId: "plan-new-turn", text: "Continue", model: catalog.default })).rejects.toThrow("account changed");
      await expect(fx.instance.startAuthentication!()).rejects.toThrow("being disconnected");
    };
    try {
      // The first attempt lands during process shutdown, the second while token revocation is pending.
      await assertBlocked();
      expect(revoke).not.toHaveBeenCalled();
      // Revocation follows the task's process stopping, however long that takes; a sign-out that fails instead says why.
      await Promise.race([revoking, signingOut]);
      expect(revoke).toHaveBeenCalledOnce();
      await assertBlocked();
      // The turn ends when its process's pipes close, which can come just after the exit that lets the revocation start.
      await fx.recorder.until(event => event.type === "turn.completed");
      expect(fx.instance.adapter.hasSession("plan-running")).toBe(false);
      expect(spawn).toHaveBeenCalledOnce();
      expect(token).toHaveBeenCalledOnce();
      expect(start).not.toHaveBeenCalled();
    } finally {
      releaseRevocation();
      await signingOut;
    }
    expect(fx.instance.models).toEqual({ default: "", options: [] });
  });

  it("refuses ChatGPT sign-out when protocol interruption completes but process termination fails", async () => {
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }] });
    vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-plan-token");
    const revoke = vi.spyOn(ChatGptPlanAuthController.prototype, "signOut").mockResolvedValue();
    const dump = join(fx.scratch, "plan-failed-stop.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ authMode: "chatgpt-plan", mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "plan-failed-stop", text: "Continue", model: "gpt-6.1-sol" });
    await fx.recorder.until(event => event.type === "request.opened");
    const stopping = vi.spyOn(procs, "killCliTree").mockResolvedValue(false);
    try {
      await expect(fx.instance.signOut!()).rejects.toThrow("could not stop safely");
      await fx.recorder.until(event => event.type === "runtime.error" && event.message.includes("did not shut down"));
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.calls.some((call: { method: string }) => call.method === "turn/interrupt")).toBe(true);
      expect(processIsAlive(seen.pid)).toBe(true);
      expect(fx.instance.adapter.hasSession("plan-failed-stop")).toBe(true);
      expect(revoke).not.toHaveBeenCalled();
    } finally {
      stopping.mockRestore();
      await fx.instance.adapter.interruptTurn("plan-failed-stop");
    }
    await fx.recorder.until(event => event.type === "turn.completed");
    expect(fx.instance.adapter.hasSession("plan-failed-stop")).toBe(false);
  });

  it("reports local ChatGPT sign-out with a warning when remote revocation is unconfirmed", async () => {
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }] });
    vi.spyOn(ChatGptPlanAuthController.prototype, "snapshot").mockResolvedValue({ authenticated: false });
    const message = "Signed out locally, but remote revocation was not confirmed. Disconnect OpenMausBot in ChatGPT Settings → Usage to end access there.";
    vi.spyOn(ChatGptPlanAuthController.prototype, "signOut").mockRejectedValue(Object.assign(new Error(message), { code: "chatgpt_revocation_unconfirmed" }));
    await fx.create({ authMode: "chatgpt-plan" });
    await expect(fx.instance.signOut!()).resolves.toBeUndefined();
    expect(fx.instance.models).toEqual({ default: "", options: [] });
    expect(await fx.instance.snapshot()).toMatchObject({ authenticated: false, chatgptPlan: true, warning: { message } });
  });

  it("rebuilds a personal thread Codex no longer has, once, from the chat", async () => {
    await fx.create(); // fake rejects thread/resume outside resume mode
    const dump = join(fx.scratch, "personal-missing-thread.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const recoveryText = "Previous messages\nUser: go";
    await fx.instance.adapter.sendTurn({ threadId: "t-fallback", text: "go", resumeCursor: "gone-thread", recoveryText });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).toEqual(["initialize", "initialized", "config/read", "thread/resume", "thread/start", "turn/start"]);
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.input).toEqual([{ type: "text", text: recoveryText }]);
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toMatchObject([{ rebuilt: true }]);
    expect(fx.recorder.events.filter((e) => e.type === "runtime.notice")).toEqual([expect.objectContaining({ message: rebuiltSessionNotice("Codex") })]);
  });

  it("cold-starts an ephemeral room thread from the full window without trying to resume it", async () => {
    await fx.create();
    const dump = join(fx.scratch, "cold-ephemeral-room.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const recoveryText = "The whole room window\nUser: go on";
    const { turnId } = await fx.instance.adapter.sendTurn({
      threadId: "t-cold-room", text: "only the new line", resumeCursor: "unsaved-room-thread", recoveryText, ephemeral: true,
    });
    await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).not.toContain("thread/resume");
    expect(calls.find((call: { method: string }) => call.method === "thread/start").params.ephemeral).toBe(true);
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.input).toEqual([{ type: "text", text: recoveryText }]);
    expect(fx.recorder.events.filter((event) => event.type === "session.started" && event.turnId === turnId)).toMatchObject([{ rebuilt: true }]);
    expect(fx.recorder.events.filter((event) => event.type === "runtime.notice" && event.turnId === turnId)).toEqual([]);
  });

  it("unarchives an archived native thread and resumes it instead of failing every retry", async () => {
    await fx.create();
    const dump = join(fx.scratch, "archived-thread.json");
    process.env.FAKE_CODEX_DUMP = dump;
    vi.stubEnv("FAKE_CODEX_ARCHIVED", "1");
    await fx.instance.adapter.sendTurn({ threadId: "t-archived", text: "go on", resumeCursor: "archived-thread", recoveryText: "History\nUser: go on" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).toEqual(["initialize", "initialized", "config/read", "thread/resume", "thread/unarchive", "thread/resume", "thread/inject_items", "turn/start"]);
    expect(calls.find((call: { method: string }) => call.method === "thread/unarchive").params).toEqual({ threadId: "archived-thread" });
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.input).toEqual([{ type: "text", text: "go on" }]);
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toMatchObject([{ sessionId: "archived-thread" }]);
  });

  it("rebuilds an archived thread Codex will not unarchive, so the stale cursor is replaced", async () => {
    await fx.create();
    const dump = join(fx.scratch, "archived-refused.json");
    process.env.FAKE_CODEX_DUMP = dump;
    vi.stubEnv("FAKE_CODEX_ARCHIVED", "unarchive-fails");
    const recoveryText = "History\nUser: go on";
    await fx.instance.adapter.sendTurn({ threadId: "t-archived-refused", text: "go on", resumeCursor: "archived-thread", recoveryText });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).toEqual(["initialize", "initialized", "config/read", "thread/resume", "thread/unarchive", "thread/start", "turn/start"]);
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.input).toEqual([{ type: "text", text: recoveryText }]);
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toMatchObject([{ sessionId: "codex-thread-1", rebuilt: true }]);
  });

  // codex-cli 0.167.0's words for a session saved under another provider than the one Codex runs on.
  const PROVIDER_MISMATCH = {
    code: -32600,
    data: { type: "modelProviderMismatch", modelProvider: "custom", currentModelProvider: "magpie" },
    message: "This chat uses custom, but your current provider is magpie. Switch to custom to continue.",
  };

  it("rebuilds a thread Codex keeps under another provider, once, from the chat", async () => {
    await fx.create({ mode: "resume" });
    const dump = join(fx.scratch, "provider-mismatch.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_RESUME_ERROR = JSON.stringify(PROVIDER_MISMATCH);
    const recoveryText = "History\nUser: go on";
    await fx.instance.adapter.sendTurn({ threadId: "t-provider-moved", text: "go on", resumeCursor: "custom-thread", recoveryText, model: "magpie::m1" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).toEqual(["initialize", "initialized", "config/read", "thread/resume", "thread/start", "turn/start"]);
    expect(calls.find((call: { method: string }) => call.method === "thread/start").params).toMatchObject({ model: "m1", modelProvider: "magpie" });
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.input).toEqual([{ type: "text", text: recoveryText }]);
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toMatchObject([{ rebuilt: true }]);
  });

  it("rebuilds a thread whose resume codex-cli 0.169.0 refuses while loading the configuration", async () => {
    await fx.create({ mode: "resume" });
    const dump = join(fx.scratch, "provider-mismatch-0169.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_RESUME_ERROR = JSON.stringify({
      code: -32600,
      message: "failed to load configuration: Cannot change this thread's model provider from `provider-a` to `provider-b` on resume.",
    });
    const recoveryText = "History\nUser: go on";
    await fx.instance.adapter.sendTurn({ threadId: "t-provider-moved-0169", text: "go on", resumeCursor: "custom-thread", recoveryText, model: "provider-b::m2" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).toEqual(["initialize", "initialized", "config/read", "thread/resume", "thread/start", "turn/start"]);
    expect(calls.find((call: { method: string }) => call.method === "thread/start").params).toMatchObject({ model: "m2", modelProvider: "provider-b" });
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toMatchObject([{ rebuilt: true }]);
  });

  it.each([
    { ...PROVIDER_MISMATCH, data: undefined },
    { ...PROVIDER_MISMATCH, code: -32603 },
    { ...PROVIDER_MISMATCH, data: { type: "somethingElse" } },
  ])("does not rebuild on a resume rejection that is not a provider mismatch: %j", async (error) => {
    await fx.create({ mode: "resume" });
    const dump = join(fx.scratch, "not-provider-mismatch.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_RESUME_ERROR = JSON.stringify(error);
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await fx.instance.adapter.sendTurn({ threadId: "t-not-mismatch", text: "go on", resumeCursor: "custom-thread", recoveryText: "History\nUser: go on", model: "magpie::m1" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: false });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.some((call: { method: string }) => ["thread/start", "turn/start"].includes(call.method))).toBe(false);
  });

  it.each([
    ["custom::m1", "custom"],
    ["gpt-6-luna", "openai"],
  ])("starts Codex on the provider of the chosen model %s, not config.toml's", async (model, provider) => {
    await fx.create();
    const dump = join(fx.scratch, "launch-provider.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-launch-provider", text: "hi", model });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; calls: Array<{ method: string; params: any }> };
    const override = `model_provider=${JSON.stringify(provider)}`;
    expect(seen.argv[seen.argv.indexOf(override) - 1]).toBe("-c");
    expect(seen.calls.find((call) => call.method === "thread/start")?.params).toMatchObject({ modelProvider: provider });
  });

  it("leaves Codex on config.toml's provider when no model is chosen", async () => {
    await fx.create();
    const dump = join(fx.scratch, "launch-no-model.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-launch-no-model", text: "hi" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
    expect(seen.argv.some((arg) => arg.startsWith("model_provider="))).toBe(false);
  });

  it("completes a turn whose process exit could not be confirmed without waiting for the stall watchdog", async () => {
    await fx.create();
    vi.stubEnv("FAKE_CODEX_STOP_RETRY_MS", "50");
    vi.stubEnv("OMB_CODEX_SESSION_KEEP", "0");
    const stopping = vi.spyOn(procs, "killCliTree").mockResolvedValueOnce(false);
    await fx.instance.adapter.sendTurn({ threadId: "t-stop-unconfirmed", text: "hi" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed", 10_000)).resolves.toMatchObject({ ok: true, stopReason: null });
    expect(fx.recorder.events.some((e) => e.type === "runtime.error" && e.message.includes("did not shut down"))).toBe(true);
    expect(stopping.mock.calls.length).toBeGreaterThan(1);
    expect(fx.instance.adapter.hasSession("t-stop-unconfirmed")).toBe(false);

    fx.recorder.events.length = 0;
    stopping.mockResolvedValue(false);
    await fx.instance.adapter.sendTurn({ threadId: "t-stop-never", text: "hi" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed", 10_000)).resolves.toMatchObject({ ok: true });
    expect(fx.instance.adapter.hasSession("t-stop-never")).toBe(false);
  });

  it("relaunches after a transient startup failure even when the old process's stop is unconfirmed", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "relaunch-unconfirmed");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await fx.create();
    const stopping = vi.spyOn(procs, "killCliTree").mockImplementationOnce(async (child) => {
      child.kill("SIGKILL");
      return false;
    });
    await fx.instance.adapter.sendTurn({ threadId: "t-relaunch-unconfirmed", text: "hi" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed", 15_000)).resolves.toMatchObject({ ok: true });
    expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(readFileSync(join(fx.scratch, "relaunch-unconfirmed"), "utf8")).toBe("2");
    expect(stopping).toHaveBeenCalled();
    expect(fx.recorder.events.some((e) => e.type === "turn.completed" && e.stopReason === "shutdown_timeout")).toBe(false);
  }, 20_000);

  it("starts at most the host's launch slots at once and runs the rest as slots free", async () => {
    await fx.create();
    const log = join(fx.scratch, "startups.ndjson");
    vi.stubEnv("OMB_CODEX_LAUNCH_SLOTS", "2");
    vi.stubEnv("FAKE_CODEX_STARTUP_DELAY_MS", "150");
    vi.stubEnv("FAKE_CODEX_STARTUP_LOG", log);
    const threads = Array.from({ length: 10 }, (_, index) => `t-slot-${index}`);
    const turns = await Promise.all(threads.map((threadId) => fx.instance.adapter.sendTurn({ threadId, text: "hi" })));
    await expect.poll(() => fx.recorder.events.filter((e) => e.type === "turn.completed").length, { timeout: 30_000 }).toBe(10);
    for (const { turnId } of turns) expect(fx.recorder.events.find((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
    expect(fx.recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(10);
    expect(fx.recorder.events.filter((e) => e.type === "runtime.notice" && e.message.startsWith("Waiting for a free Codex slot")).length).toBeGreaterThanOrEqual(8);
    const entries = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; at: number; event: string });
    const spans = [...new Set(entries.map((entry) => entry.pid))].flatMap((pid) => {
      const start = entries.find((entry) => entry.pid === pid && entry.event === "initialize");
      const ready = entries.find((entry) => entry.pid === pid && entry.event === "turn/start");
      return start && ready ? [[start.at, ready.at] as const] : [];
    });
    expect(spans).toHaveLength(10);
    const overlap = Math.max(...spans.map(([at]) => spans.filter(([start, end]) => start <= at && at < end).length));
    expect(overlap).toBeLessThanOrEqual(2);
  }, 40_000);

  it("frees a launch slot once the turn is running, and a stop while waiting ends the waiting turn", async () => {
    await fx.create({ mode: "approval" });
    vi.stubEnv("OMB_CODEX_LAUNCH_SLOTS", "1");
    vi.stubEnv("FAKE_CODEX_STARTUP_DELAY_MS", "300");
    await Promise.all(["t-slot-held-1", "t-slot-held-2"].map((threadId) => fx.instance.adapter.sendTurn({ threadId, text: "one" })));
    await expect.poll(() => fx.recorder.events.filter((e) => e.type === "request.opened").length, { timeout: 15_000 }).toBe(2);
    await fx.instance.adapter.sendTurn({ threadId: "t-slot-held-3", text: "one" });
    await fx.instance.adapter.sendTurn({ threadId: "t-slot-held-4", text: "one" });
    await fx.recorder.until((e) => e.type === "runtime.notice" && e.threadId === "t-slot-held-4");
    expect(fx.instance.adapter.hasSession("t-slot-held-4")).toBe(true);
    await fx.instance.adapter.interruptTurn("t-slot-held-4");
    await expect(fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-slot-held-4")).resolves.toMatchObject({ ok: false, stopReason: "interrupted" });
    await Promise.all(["t-slot-held-1", "t-slot-held-2", "t-slot-held-3"].map((threadId) => fx.instance.adapter.interruptTurn(threadId)));
    await expect.poll(() => fx.recorder.events.filter((e) => e.type === "turn.completed").length, { timeout: 15_000 }).toBe(4);
  }, 40_000);

  it("names the missing Company model prerequisites instead of one blanket refusal", async () => {
    await fx.create({ managed: true });
    await expect(fx.instance.adapter.sendTurn({ threadId: "company-no-model", text: "hi" }))
      .rejects.toThrow("no model is selected");
    await expect(fx.instance.adapter.sendTurn({ threadId: "company-off-list-model", text: "hi", model: "personal-model" }))
      .rejects.toThrow("personal-model is not approved for your organization");
  });

  it("names a missing Company API key or CODEX_HOME instead of one blanket refusal", async () => {
    await fx.create({ managed: true, environment: { OPENMAUSBOT_COMPANY_API_KEY: "" } });
    await expect(fx.instance.adapter.sendTurn({ threadId: "company-no-key", text: "hi", model: "company-codex-model" }))
      .rejects.toThrow("OPENMAUSBOT_COMPANY_API_KEY is missing");
    await fx.create({ managed: true, environment: { CODEX_HOME: "" } });
    await expect(fx.instance.adapter.sendTurn({ threadId: "company-no-home", text: "hi", model: "company-codex-model" }))
      .rejects.toThrow("CODEX_HOME is missing");
  });

  it("rebuilds a missing Company native thread once with its approved model and canonical history", async () => {
    await fx.create({ managed: true });
    const dump = join(fx.scratch, "company-missing-thread.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const recoveryText = "User: Remember ALPHA.\nAssistant: Remembered.\nUser: What did I say?";
    const imagePath = join(fx.scratch, "current-image.png");
    writeFileSync(imagePath, "i");
    await fx.instance.adapter.sendTurn({
      threadId: "company-missing-thread", text: "What did I say?", resumeCursor: "gone-company-thread",
      recoveryText, model: "company-codex-model", system: "Keep current bot rules.", approvalMode: "full",
      cwd: fx.scratch, images: [{ path: imagePath, mime: "image/png", bytes: 1 }],
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.map((call: { method: string }) => call.method)).toEqual([
      "initialize", "initialized", "config/read", "thread/resume", "thread/start", "turn/start",
    ]);
    expect(seen.calls.find((call: { method: string }) => call.method === "thread/start").params).toMatchObject({
      model: "company-codex-model", modelProvider: "openmaus_company", cwd: fx.scratch,
      developerInstructions: expect.stringContaining("Keep current bot rules."),
      approvalPolicy: "never", sandbox: "danger-full-access", ephemeral: false,
    });
    expect(seen.calls.find((call: { method: string }) => call.method === "turn/start").params).toMatchObject({
      threadId: "codex-thread-1",
      input: [{ type: "text", text: recoveryText }, { type: "image", url: "data:image/png;base64,aQ==" }],
    });
    expect(seen.argv).toContain('model_provider="openmaus_company"');
    expect(JSON.stringify(seen.argv)).not.toContain("synthetic-company-fixture");
    expect(fx.recorder.events.filter((event) => event.type === "session.started")).toMatchObject([{ sessionId: "codex-thread-1", rebuilt: true }]);
  });

  it("does not announce a rebuilt Company thread when the recovery text is the turn itself", async () => {
    await fx.create({ managed: true });
    const dump = join(fx.scratch, "company-no-replay.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({
      threadId: "company-no-replay", text: "Continue", resumeCursor: "gone-company-thread",
      recoveryText: "Continue", model: "company-codex-model",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).toContain("thread/start");
    expect(fx.recorder.events.filter((event) => event.type === "session.started").at(-1)).not.toMatchObject({ rebuilt: true });
  });

  it("keeps successful Company resumes native without replaying the canonical transcript", async () => {
    await fx.create({ managed: true, mode: "resume" });
    const dump = join(fx.scratch, "company-resume.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({
      threadId: "company-resume", text: "Continue", resumeCursor: "company-existing-thread",
      recoveryText: "Old history must not be replayed", model: "company-codex-model",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).not.toContain("thread/start");
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.input).toEqual([{ type: "text", text: "Continue" }]);
  });

  it.each([undefined, "", "  \n"])("does not replace missing Company native history without canonical recovery text (%j)", async (recoveryText) => {
    await fx.create({ managed: true });
    const dump = join(fx.scratch, "company-no-recovery.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "company-no-recovery", text: "Continue", resumeCursor: "gone-thread", recoveryText, model: "company-codex-model" });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: false });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.some((call: { method: string }) => ["thread/start", "turn/start"].includes(call.method))).toBe(false);
  });

  it.each([
    { code: -32603, message: "401 Unauthorized: missing bearer" },
    { code: -32603, message: "503: This task was blocked by our safety systems." },
    { code: -32603, message: "network error: connection reset" },
    { code: -32600, message: "404 endpoint not found" },
    { code: -32600, message: "no rollout found for thread id another-thread" },
    { code: -32603, message: "no rollout found for thread id gone-thread" },
    { code: -32600, message: "thread not found in an unrelated provider response" },
  ])("does not rebuild Company history on an unrelated resume rejection: $message", async (error) => {
    await fx.create({ managed: true });
    const dump = join(fx.scratch, "company-rejected-resume.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_RESUME_ERROR = JSON.stringify(error);
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await fx.instance.adapter.sendTurn({
      threadId: "company-rejected-resume", text: "Continue", resumeCursor: "gone-thread",
      recoveryText: "History\nUser: Continue", model: "company-codex-model",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: false });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.some((call: { method: string }) => ["thread/start", "turn/start"].includes(call.method))).toBe(false);
    expect(fx.recorder.events.some((event) => event.type === "session.started")).toBe(false);
  });

  it("does not repeatedly rebuild Company history when the replacement start fails", async () => {
    await fx.create({ managed: true });
    const dump = join(fx.scratch, "company-failed-recovery.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_START_ERROR = JSON.stringify({ code: -32603, message: "503: unavailable" });
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await fx.instance.adapter.sendTurn({
      threadId: "company-failed-recovery", text: "Continue", resumeCursor: "gone-thread",
      recoveryText: "History\nUser: Continue", model: "company-codex-model",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: false });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.filter((call: { method: string }) => call.method === "thread/start")).toHaveLength(1);
    expect(calls.some((call: { method: string }) => call.method === "turn/start")).toBe(false);
    expect(fx.recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
  });

  it.each(["happy", "resume-then-missing"])("never rebuilds Company history again after user submission (%s)", async (mode) => {
    await fx.create({ managed: true, mode });
    const dump = join(fx.scratch, "company-submitted-turn.json");
    const attempts = join(fx.scratch, "company-submitted-attempts");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_STATE = attempts;
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await fx.instance.adapter.sendTurn({
      threadId: "company-submitted-turn", text: "Continue", resumeCursor: "gone-thread",
      recoveryText: "History\nUser: Continue", model: "company-codex-model",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: false });
    expect(readFileSync(attempts, "utf8")).toBe("1");
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    // resume-then-missing submitted against native history first, so it must not replay into a fresh session.
    expect(calls.filter((call: { method: string }) => call.method === "thread/start")).toHaveLength(mode === "happy" ? 1 : 0);
    expect(fx.recorder.events.filter((event) => event.type === "turn.retrying")).toHaveLength(mode === "happy" ? 0 : 1);
  });

  it.each(["instructions-unsupported", "instructions-unknown-variant"])("fails before user submission if native instruction updates are unsupported (%s)", async (mode) => {
    await fx.create({ mode });
    const dump = join(fx.scratch, "unsupported.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-old-codex", text: "go", system: "rules", resumeCursor: "old-session" });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: false });
    expect(fx.recorder.events.some((event) => event.type === "runtime.error" && event.message.includes("Update Codex"))).toBe(true);
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.some((call: { method: string }) => call.method === "turn/start" || call.method === "thread/start")).toBe(false);
  });

  it("explains an unsupported instruction update even when the current input is the full recovery prompt", async () => {
    await fx.create({ mode: "instructions-unsupported" });
    const { turnId } = await fx.instance.adapter.sendTurn({
      threadId: "t-full-input", text: "go", system: "rules", resumeCursor: "old-session", recoveryText: "go",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: true });
    expect(fx.recorder.events.filter((event) => event.type === "runtime.notice")).toMatchObject([
      { message: expect.stringContaining("Update Codex") },
    ]);
  });

  it.each(["instructions-unsupported", "instructions-unknown-variant"])("moves to a fresh session with the full block when native instruction updates are unsupported and recovery text is available (%s)", async (mode) => {
    await fx.create({ mode });
    const dump = join(fx.scratch, "unsupported-recovery.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const { turnId } = await fx.instance.adapter.sendTurn({
      threadId: "t-old-codex", text: "go", system: "rules", resumeCursor: "old-session", recoveryText: "History\nUser: earlier",
    });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{ method: string; params?: Record<string, unknown> }>;
    expect(calls.filter((call) => call.method === "thread/start")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
    const started = calls.find((call) => call.method === "thread/start")!;
    expect(String(started.params?.developerInstructions)).toContain("rules");
    const turn = calls.find((call) => call.method === "turn/start")!;
    expect(JSON.stringify(turn.params?.input)).toContain("earlier");
    expect(fx.recorder.events.filter((event) => event.type === "turn.retrying")).toMatchObject([{ reason: "instruction_unsupported" }]);
    expect(fx.recorder.events.filter((event) => event.type === "runtime.notice")).toMatchObject([
      { message: expect.stringContaining("cannot update instructions in an existing session") },
    ]);
    expect(fx.recorder.events.some((event) => event.type === "runtime.error" && String(event.message).includes("Update Codex"))).toBe(false);
  });

  it.each([
    ["resume", "codex-thread-1"],
    ["config-profile-unsupported", "codex-thread-1"],
  ])("reasserts current instructions across processes and %s recovery", async (mode, cursor) => {
    await fx.create({ mode });
    const dump = join(fx.scratch, "instructions.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const instructions = "You are Testy. Follow the bot rules. ".repeat(100);
    const systems = [instructions, instructions, "You are Renamed. Use the new rules.", "", undefined];
    for (const [index, system] of systems.entries()) {
      // Disposing the instance also rules out an in-memory instruction cache.
      if (index > 0) {
        fx.recorder.stop();
        await fx.instance.dispose();
        await fx.create({ mode });
      }
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId: "t-instructions",
        text: `message-${index}`,
        system,
        ...(index > 0 ? { resumeCursor: cursor } : {}),
        approvalMode: "custom",
      });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{
        method: string; params: Record<string, unknown>;
      }>;
      const threadCalls = calls.filter((call) => ["thread/start", "thread/resume"].includes(call.method));
      expect(threadCalls.length).toBeGreaterThan(0);
      const expectedDeveloper = system
        ? `${system}${codexSandboxSuffix}`
        : codexSandboxSuffix
          ? `No OpenMausBot bot-specific instructions remain.${codexSandboxSuffix}`
          : "";
      // A call naming a permission profile leaves the sandbox to that profile, so it carries no sandbox note; the
      // legacy-sandbox retry after a refused profile does.
      for (const call of threadCalls) expect(call.params.developerInstructions).toBe(call.params.permissions ? system ?? "" : expectedDeveloper);
      if (index > 0) expect(threadCalls[0].method).toBe("thread/resume");
      const updates = calls.filter((call) => call.method === "thread/inject_items");
      expect(updates).toHaveLength(index === 2 || index === 3 ? 1 : 0);
      if (updates.length) expect(JSON.stringify(updates[0].params)).toContain(system || "No OpenMausBot bot-specific instructions remain.");
      for (const call of calls.filter((call) => call.method === "turn/start")) {
        expect(call.params.input).toEqual([{ type: "text", text: `message-${index}` }]);
      }
    }
  });

  it.each(["ask", "auto", "full", "custom"] as const)("preserves configured native rules and keeps them private in %s mode", async (approvalMode) => {
    await fx.create({ mode: "resume" });
    process.env.FAKE_CODEX_INSTRUCTIONS = "Private native rules.";
    const dump = join(fx.scratch, "native-instructions.json");
    process.env.FAKE_CODEX_DUMP = dump;
    mkdirSync(NATIVE_DIR, { recursive: true });
    const threadId = `t-native-instructions-${approvalMode}`;
    for (const [index, system] of ["Bot rules.", "", undefined].entries()) {
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId, text: `message-${index}`, system, approvalMode,
        ...(index > 0 ? { resumeCursor: "codex-thread-1" } : {}),
      });
      await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: true });
      // One app-server serves all three turns, so its calls add up: the rules are replaced once, when they change.
      const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
      expect(calls.filter((call: { method: string }) => call.method === "thread/resume")).toHaveLength(0);
      const modeSuffix = approvalMode === "full" ? "" : codexSandboxSuffix;
      expect(calls.find((call: { method: string }) => call.method === "thread/start").params.developerInstructions).toBe(`Bot rules.${modeSuffix}\n\nPrivate native rules.`);
      const updates = calls.filter((call: { method: string }) => call.method === "thread/inject_items");
      expect(updates).toHaveLength(index ? 1 : 0);
      if (index) expect(JSON.stringify(updates[0].params)).toContain(JSON.stringify(`No OpenMausBot bot-specific instructions remain.${modeSuffix}\n\nPrivate native rules.`).slice(1, -1));
      expect(calls.filter((call: { method: string }) => call.method === "turn/start").at(-1).params.input).toEqual([{ type: "text", text: `message-${index}` }]);
    }
    await flushNativeLog(threadId);
    const nativeLog = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");
    expect(nativeLog).toContain("[effective config omitted]");
    expect(nativeLog).toContain("[developer instructions omitted]");
    expect(nativeLog).toContain("[developer instruction update omitted]");
    expect(nativeLog).not.toContain("Private native rules.");
    expect(nativeLog).not.toContain("Bot rules.");
    expect(nativeLog).not.toContain("innocuous-config-secret-7a9c");
  });

  it("surfaces an approval request and forwards the user's decision", async () => {
    await fx.create({ mode: "approval" });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-approve", text: "clean up", cwd: fx.scratch });
    const opened = (await fx.recorder.until((e) => e.type === "request.opened")) as Extract<
      RuntimeEvent,
      { type: "request.opened" }
    >;
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell", summary: "rm -rf scratch" });
    expect(opened).toHaveProperty("command", { command: "rm -rf scratch", cwd: realpathSync(fx.scratch) });

    await fx.instance.adapter.respondToRequest("t-approve", opened.requestId!, { behavior: "allow" });
    const resolved = await fx.recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "allow", source: "user" });

    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  it.each([
    { name: "complete native command", method: "item/commandExecution/requestApproval", params: { command: `printf '  ${"complete input ".repeat(30)}'\n  pwd  ` }, descriptor: true },
    { name: "shell with additional permissions", method: "item/commandExecution/requestApproval", params: { command: "pwd", additionalPermissions: { network: { enabled: true } } }, descriptor: true },
    { name: "shell with network approval", method: "item/commandExecution/requestApproval", params: { command: "pwd", networkApprovalContext: { host: "example.test", protocol: "https" } }, descriptor: true },
    { name: "argv command", method: "execCommandApproval", params: { command: ["echo", "do not join argv"] }, descriptor: false },
    { name: "display reason only", method: "item/commandExecution/requestApproval", params: { reason: "echo display only" }, descriptor: false },
    { name: "relative directory", method: "item/commandExecution/requestApproval", params: { command: "pwd", cwd: "unknown-relative-directory" }, descriptor: false },
    { name: "file edit with command property", method: "item/fileChange/requestApproval", params: { command: "echo not a shell approval" }, descriptor: false },
    { name: "additional permission", method: "item/permissions/requestApproval", params: { command: "echo not a shell approval", permissions: { network: { enabled: true } } }, descriptor: false },
  ])("emits a command descriptor only for trustworthy shell input: $name", async ({ method, params, descriptor }) => {
    await fx.create({ mode: "approval" });
    const effectiveCwd = join(fx.scratch, "effective-command-directory");
    const nativeParams = { cwd: effectiveCwd, ...params };
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({ method, params: nativeParams });
    await fx.instance.adapter.sendTurn({ threadId: "t-native-command-descriptor", text: "go", cwd: fx.scratch });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toHaveProperty("command", descriptor ? { command: params.command, cwd: effectiveCwd } : undefined);
    if (method === "item/permissions/requestApproval" || params.additionalPermissions || params.networkApprovalContext) {
      expect(opened).toHaveProperty("requiresExplicitApproval", true);
    }
    await fx.instance.adapter.respondToRequest("t-native-command-descriptor", opened.requestId!, { behavior: "deny" });
    await fx.recorder.until((event) => event.type === "turn.completed");
  });

  it("does not infer a helper's working directory from the parent turn", async () => {
    await fx.create({ mode: "approval" });
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({
      method: "item/commandExecution/requestApproval",
      params: { threadId: "helper-thread", command: "pwd" },
    });
    await fx.instance.adapter.sendTurn({ threadId: "t-helper-command-descriptor", text: "go", cwd: fx.scratch });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toHaveProperty("command", undefined);
    await fx.instance.adapter.respondToRequest("t-helper-command-descriptor", opened.requestId!, { behavior: "deny" });
    await fx.recorder.until((event) => event.type === "turn.completed");
  });

  it("answers a single-question ask and keeps its reply scoped to that question", async () => {
    await fx.create({ mode: "question" });
    const dump = join(fx.scratch, "question-single.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-single", text: "ask me" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "ask_user",
      summary: "Ship today?",
      choices: ["Yes", "No", "Maybe", "Later", "Soon", "Never"],
      questions: [{ question: "Ship today?", options: ["Yes", "No", "Maybe", "Later", "Soon", "Never"].map((label) => ({ label })) }],
    });
    expect(opened).toHaveProperty("command", undefined);

    await fx.instance.adapter.respondToRequest("t-question-single", opened.requestId!, { behavior: "answer", message: "Yes" });
    const resolved = await fx.recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "answer", source: "user" });

    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      answers: { "q-ship": { answers: ["Yes"] } },
    });
  });

  it("opens one card for a bundled ask and maps a block reply per question id (#1237)", async () => {
    await fx.create({ mode: "multi-question" });
    const dump = join(fx.scratch, "question-multi.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-multi", text: "ask me twice" });
    const opened = (await fx.recorder.until((e) => e.type === "request.opened")) as Extract<
      RuntimeEvent,
      { type: "request.opened" }
    >;
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "ask_user",
      summary: "Ship today? · Who reviews?",
      questions: [
        { question: "Ship today?", options: [{ label: "Yes" }, { label: "No" }] },
        { question: "Who reviews?", options: [{ label: "Ada" }, { label: "Lin" }] },
      ],
    });
    expect(opened.choices).toBeUndefined();
    expect(fx.recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(1);

    await fx.instance.adapter.respondToRequest("t-question-multi", opened.requestId!, {
      behavior: "answer",
      message: "The user answered your questions.\n\nQ: Ship today?\nA: Yes\n\nQ: Who reviews?\nA: Ada",
    });
    const resolved = await fx.recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "answer", source: "user" });

    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      answers: { "q-ship": { answers: ["Yes"] }, "q-review": { answers: ["Ada"] } },
    });
  });

  it("answers only the question ids a partial block reply covers", async () => {
    await fx.create({ mode: "multi-question" });
    const dump = join(fx.scratch, "question-partial.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-partial", text: "ask me twice" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");

    await fx.instance.adapter.respondToRequest("t-question-partial", opened.requestId!, {
      behavior: "answer",
      message: "The user answered your questions.\n\nQ: Ship today?\nA: Yes",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      answers: { "q-ship": { answers: ["Yes"] } },
    });
  });

  it("keeps multiline question markers inside their own Codex answer", async () => {
    await fx.create({ mode: "multi-question" });
    const dump = join(fx.scratch, "question-encoded.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-encoded", text: "ask me twice" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened") as Extract<RuntimeEvent, { type: "request.opened" }>;
    const pasted = "Ada\n\nQ: Ship today?\nA: No";
    await fx.instance.adapter.respondToRequest("t-encoded", opened.requestId!, {
      behavior: "answer", message: formatQuestionAnswers(opened.questions!, [["Yes"], [pasted]]),
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      answers: { "q-ship": { answers: ["Yes"] }, "q-review": { answers: [pasted] } },
    });
  });

  it("builds the card from the questions that parsed, not the raw entries", async () => {
    await fx.create({ mode: "mixed-question" });
    const dump = join(fx.scratch, "question-mixed.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-mixed", text: "ask me" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      summary: "Who reviews?",
      choices: ["Ada", "Lin"],
      questions: [{ question: "Who reviews?", options: [{ label: "Ada" }, { label: "Lin" }] }],
    });

    await fx.instance.adapter.respondToRequest("t-question-mixed", opened.requestId!, {
      behavior: "answer",
      message: "Q: Who reviews?\nA: First paragraph\n\nsecond paragraph",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      answers: { "q-review": { answers: ["First paragraph\n\nsecond paragraph"] } },
    });
  });

  it("refuses an empty ask instead of opening a card with nothing to answer", async () => {
    await fx.create({ mode: "empty-question" });
    const dump = join(fx.scratch, "question-empty.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-empty", text: "ask me nothing" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    expect(fx.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    const decision = JSON.parse(readFileSync(dump, "utf8")).decision;
    expect(decision.error.code).toBe(-32602);
    expect(decision.error.message).toContain("sent none");
  });

  it("refuses a malformed ask payload instead of opening an empty card", async () => {
    await fx.create({ mode: "malformed-question" });
    const dump = join(fx.scratch, "question-malformed.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-malformed", text: "ask me wrongly" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    expect(fx.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    const decision = JSON.parse(readFileSync(dump, "utf8")).decision;
    expect(decision.error.code).toBe(-32602);
    expect(decision.error.message).toContain("array of questions");
  });

  it("opens one question card for an async question and steers the answer into the running turn", async () => {
    const dump = join(fx.scratch, "codex-async.json");
    const gate = join(fx.scratch, "async-gate");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "async-question", environment: { FAKE_CODEX_ASYNC_QUESTION_GATE: gate } });
    await fx.instance.adapter.sendTurn({ threadId: "t-async-question", text: "which source?" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      blocking: false,
      tool: "ask_user",
      summary: "Which source should I use?",
      choices: ["Directly in OpenMausBot", "The official server in Executor"],
      questions: [{ question: "Which source should I use?", options: [{ label: "Directly in OpenMausBot" }, { label: "The official server in Executor" }] }],
    });
    expect(fx.recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toMatchObject({
      text: "Which source should I use?\n- Directly in OpenMausBot\n- The official server in Executor",
    });

    const answer = "The user answered your questions.\n\nQ: Which source should I use?\nA: Directly in OpenMausBot";
    await expect(fx.instance.adapter.respondToRequest("t-async-question", opened.requestId!, { behavior: "answer", message: answer })).resolves.toBe("answered");
    expect(await fx.recorder.until((e) => e.type === "request.resolved")).toMatchObject({ requestId: opened.requestId, blocking: false, behavior: "answer", source: "user" });
    expect(JSON.parse(readFileSync(dump, "utf8")).calls.find((c: any) => c.method === "turn/steer")?.params?.input).toEqual([{ type: "text", text: answer }]);

    writeFileSync(gate, "");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(1);
    await expect(fx.instance.adapter.respondToRequest("t-async-question", opened.requestId!, { behavior: "answer", message: answer })).resolves.toBe("unavailable");
  });

  it("leaves an async question the turn outlived to the harness's late answer", async () => {
    await fx.create({ mode: "async-question" });
    await fx.instance.adapter.sendTurn({ threadId: "t-async-late", text: "which source?" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.find((e) => e.type === "request.resolved")).toMatchObject({ requestId: opened.requestId, blocking: false, behavior: "deny", source: "system" });
    await expect(fx.instance.adapter.respondToRequest("t-async-late", opened.requestId!, { behavior: "answer", message: "Directly" })).resolves.toBe("unavailable");
  });

  it("keeps an async message as plain text when its questions offer nothing to pick", async () => {
    for (const questions of ["please", [], [{ title: "   ", options: ["Orphan"] }, { title: "Anything else?", options: null }]]) {
      await fx.create({ mode: "async-question", environment: { FAKE_CODEX_ASYNC_QUESTIONS: JSON.stringify(questions) } });
      await fx.instance.adapter.sendTurn({ threadId: "t-async-plain", text: "ask loosely" });
      await fx.recorder.until((e) => e.type === "turn.completed");
      const first = fx.recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text");
      expect(first).toMatchObject({ text: expect.stringContaining("Which source should I use?") });
      expect(fx.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
      fx.recorder.stop();
      await fx.instance.dispose();
    }
  });

  it("keeps a question open for days and still delivers the person's answer", async () => {
    await fx.create({ mode: "multi-question" });
    const dump = join(fx.scratch, "question-no-timeout.json");
    process.env.FAKE_CODEX_DUMP = dump;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let opened: RuntimeEvent;
    try {
      await fx.instance.adapter.sendTurn({ threadId: "t-question-no-timeout", text: "ask me" });
      opened = await fx.recorder.until((e) => e.type === "request.opened");
      await vi.advanceTimersByTimeAsync(72 * 60 * 60_000);
      expect(fx.recorder.events.some((e) => e.type === "request.resolved")).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    await fx.instance.adapter.respondToRequest("t-question-no-timeout", opened.requestId!, {
      behavior: "answer",
      message: "The user answered your questions.\n\nQ: Ship today?\nA: Yes",
    });
    const resolved = await fx.recorder.until((e) => e.type === "request.resolved" && e.requestId === opened.requestId);
    expect(resolved).toMatchObject({ behavior: "answer", source: "user" });
  });
});
