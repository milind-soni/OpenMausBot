import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { deviceSignInPrompt } from "../../../shared/device-sign-in.ts";
import { ensureDirs, instanceConfigs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { BUILT_IN_DRIVERS } from "../builtIn.ts";
import { classifyDevinError, DEVIN_SIGN_IN, DevinAgentDriver, devinCredentialsFiles, devinPastedLine, devinPermissionRequest, devinSignedIn, resolveDevinModelVariants, resolveDevinModels } from "./devin.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const MODELS = "swe-1-6-fast,claude-sonnet-5-5";
const MODES = "accept-edits,smart,ask,plan,bypass";

describe("Devin sign-in", () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "omb-devin-sign-in-"));
  });
  afterEach(async () => {
    await removeTempDir(scratch);
  });

  it("looks for the sign-in in %APPDATA% on Windows, and in the XDG data and config folders elsewhere", () => {
    const home = join(scratch, "home");
    const data = join(home, ".local", "share", "devin", "credentials.toml");
    const config = join(home, ".config", "devin", "credentials.toml");
    expect(devinCredentialsFiles({ HOME: home }, "linux")).toEqual([data, config]);
    expect(devinCredentialsFiles({ HOME: home }, "darwin")).toEqual([data, config]);
    expect(devinCredentialsFiles({ HOME: home, XDG_DATA_HOME: join(scratch, "data") }, "linux"))
      .toEqual([join(scratch, "data", "devin", "credentials.toml"), config]);
    expect(devinCredentialsFiles({ HOME: home, XDG_CONFIG_HOME: join(scratch, "cfg") }, "darwin"))
      .toEqual([data, join(scratch, "cfg", "devin", "credentials.toml")]);
    expect(devinCredentialsFiles({ HOME: home, XDG_DATA_HOME: "  ", XDG_CONFIG_HOME: "" }, "linux")).toEqual([data, config]);
    expect(devinCredentialsFiles({ USERPROFILE: home, APPDATA: join(scratch, "roaming") }, "win32"))
      .toEqual([join(scratch, "roaming", "devin", "credentials.toml")]);
    expect(devinCredentialsFiles({ USERPROFILE: home }, "win32")).toEqual([join(home, "AppData", "Roaming", "devin", "credentials.toml")]);
  });

  it("is signed in by WINDSURF_API_KEY", () => {
    const home = join(scratch, "home");
    expect(devinSignedIn({ HOME: home }, "linux")).toBe(false);
    expect(devinSignedIn({ HOME: home, WINDSURF_API_KEY: "  " }, "linux")).toBe(false);
    expect(devinSignedIn({ HOME: home, WINDSURF_API_KEY: "fixture-key" }, "linux")).toBe(true);
  });

  const signIn = (dir: string) => {
    mkdirSync(join(dir, "devin"), { recursive: true });
    writeFileSync(join(dir, "devin", "credentials.toml"), "token = \"fixture\"\n");
  };

  it.each(["linux", "darwin"] as const)("is signed in on %s by credentials in the data folder alone", (platform) => {
    const home = join(scratch, "home");
    expect(devinSignedIn({ HOME: home }, platform)).toBe(false);
    signIn(join(home, ".local", "share"));
    expect(existsSync(join(home, ".config"))).toBe(false);
    expect(devinSignedIn({ HOME: home }, platform)).toBe(true);
  });

  it.each(["linux", "darwin"] as const)("is signed in on %s by credentials in the config folder alone", (platform) => {
    const home = join(scratch, "home");
    expect(devinSignedIn({ HOME: home }, platform)).toBe(false);
    signIn(join(home, ".config"));
    expect(existsSync(join(home, ".local"))).toBe(false);
    expect(devinSignedIn({ HOME: home }, platform)).toBe(true);
  });

  it("follows XDG_DATA_HOME to the credentials", () => {
    const home = join(scratch, "home");
    const env = { HOME: home, XDG_DATA_HOME: join(scratch, "data") };
    signIn(join(home, ".local", "share"));
    expect(devinSignedIn(env, "linux")).toBe(false);
    signIn(join(scratch, "data"));
    expect(devinSignedIn(env, "linux")).toBe(true);
  });

  it("follows XDG_CONFIG_HOME to the credentials", () => {
    const home = join(scratch, "home");
    const env = { HOME: home, XDG_CONFIG_HOME: join(scratch, "cfg") };
    signIn(join(home, ".config"));
    expect(devinSignedIn(env, "linux")).toBe(false);
    signIn(join(scratch, "cfg"));
    expect(devinSignedIn(env, "linux")).toBe(true);
  });

  it("does not read Devin's config folder, present before any sign-in, as one", () => {
    const home = join(scratch, "home");
    const config = join(home, ".config", "devin");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "config.json"), "{}");
    expect(devinSignedIn({ HOME: home }, "linux")).toBe(false);
    expect(devinSignedIn({ HOME: home }, "darwin")).toBe(false);
  });

  it("finds a Windows sign-in under %APPDATA% only", () => {
    const home = join(scratch, "home");
    const roaming = join(scratch, "roaming");
    signIn(join(home, ".local", "share"));
    signIn(join(home, ".config"));
    expect(devinSignedIn({ USERPROFILE: home, APPDATA: roaming }, "win32")).toBe(false);
    signIn(roaming);
    expect(devinSignedIn({ USERPROFILE: home, APPDATA: roaming }, "win32")).toBe(true);
  });

  it.each([
    ["a code", "  fixture-code-0123456789\n", "fixture-code-0123456789"],
    ["the sign-in page's own address", "https://app.devin.ai/auth/cli/continue?state=fixture", null],
    ["two lines", "fixture-code-0123456789\nfixture-code-9876543210", null],
    ["a key press between its characters", "fixture-code\u001b[A0123456789", null],
    ["a sentence", "here is my code, thanks", null],
    ["something too short", "1234", null],
  ])("hands the CLI %s only when it can be the answer", (_what, pasted, line) => {
    expect(devinPastedLine(pasted)).toBe(line);
  });

  it("reads the page from the line devin 3000.18.13 prints in a terminal, on either host, and no other link", () => {
    const printed = (page: string) => stripVTControlCharacters(`\u001b7\r\n\r\nVisit \u001b]8;;${page}\u001b\\${page}\u001b]8;;\u001b\\ to sign in, then copy the code and paste it below.\r\n\r\n\u001b[?u\u001b[c`);
    const devin = "https://app.devin.ai/auth/cli/continue?state=95ad63ba-293d-4173-895e-e8ba436b5ea4&prompt=select_account&code_challenge=aIXNy13pfMGzGrDxnXcq0Bi5TRSpzWAfRTZSjmBTgtE&code_challenge_method=S256&cli_pkce_marker=1";
    const windsurf = "https://windsurf.com/devin/account/login?redirect_uri=chisel-show-auth-token&state=dd345c56-2f71-44cc-a8ac-f04f2b251df8&response_type=code&redirect_parameters_type=query&code_challenge=Zz7XAlcCyE8oMzyjq50lbuFrsQKAAVZ9oCkhScs1dj4&code_challenge_method=S256&cli_pkce_marker=1";
    expect(deviceSignInPrompt("devin", printed(devin))).toEqual({ authorizationUrl: devin });
    expect(deviceSignInPrompt("devin", printed(windsurf))).toEqual({ authorizationUrl: windsurf });
    expect(deviceSignInPrompt("devin", printed("https://app.devin.ai/settings"))).toBeNull();
    expect(deviceSignInPrompt("devin", printed(devin.replace("app.devin.ai", "app.devin.ai.example.com")))).toBeNull();
  });

  it("reads the login `devin auth logout` removes from its file, whatever WINDSURF_API_KEY says", () => {
    const home = join(scratch, "home");
    const env = { HOME: home, USERPROFILE: home, APPDATA: join(home, ".local", "share"), WINDSURF_API_KEY: "fixture-key" };
    expect(DEVIN_SIGN_IN.signInState!(env)).toBe("signed-out");
    signIn(join(home, ".local", "share"));
    expect(DEVIN_SIGN_IN.signInState!(env)).toBe("signed-in");
  });

  it("reads Devin's signed-out prompt refusal as a missing login, and nothing else", () => {
    expect(classifyDevinError({ code: -32000, message: "Please log in to use Devin. Use `/login` to authenticate again." })).toBe("invalid_credentials");
    expect(classifyDevinError({ code: -32000, message: "MCP server telegram: please log in" })).toBeUndefined();
    expect(classifyDevinError({ code: -32603, message: "Please log in to use Devin." })).toBeUndefined();
  });
});

describe("Devin permission requests", () => {
  const request = {
    sessionId: "s1",
    toolCall: { toolCallId: "call_1", _meta: { "cognition.ai/editableCommand": "curl -s https://example.com", "cognition.ai/permissionRule": "Exec(curl)" } },
    options: [
      { optionId: "allow_once", name: "Allow", kind: "allow_once" },
      { optionId: "allow_session", name: "Yes, allow `curl` commands (this session)", kind: "allow_always" },
      { optionId: "allow_always", name: "Yes, always allow `curl` commands in `project`", kind: "allow_always" },
      { optionId: "allow_always_global", name: "Yes, always allow `curl` commands in all projects", kind: "allow_always" },
      { optionId: "switch_bypass", name: "Yes, switch to bypass mode", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ],
  };

  it("keeps only the grants that end with the session, whatever order Devin lists them in", () => {
    for (const options of [request.options, [...request.options].reverse()]) {
      expect(devinPermissionRequest({ ...request, options }).options.map((option: { optionId: string }) => option.optionId).sort())
        .toEqual(["allow_once", "allow_session", "reject_once"]);
    }
  });

  it("never answers an Allow for leaving plan mode with bypass, whatever order Devin lists the modes in", () => {
    const modes = ["plan_bypass", "plan_accept_edits", "plan_smart"].map((optionId) => ({ optionId, name: optionId, kind: "allow_once" }));
    const exit = { sessionId: "s1", toolCall: { toolCallId: "call_3", title: "Exit plan mode" } };
    for (const options of [modes, [...modes].reverse()]) {
      expect(devinPermissionRequest({ ...exit, options }).options.map((option: { optionId: string }) => option.optionId).sort())
        .toEqual(["plan_accept_edits", "plan_smart"]);
    }
  });

  it("names the command Devin asks to run on the card", () => {
    expect(devinPermissionRequest(request).toolCall).toMatchObject({
      toolCallId: "call_1", kind: "execute", title: "curl -s https://example.com", rawInput: { command: "curl -s https://example.com" },
    });
    const edit = { toolCallId: "call_2", kind: "edit", title: "Edit a.ts" };
    expect(devinPermissionRequest({ ...request, toolCall: edit }).toolCall).toBe(edit);
  });
});

describe("Devin ACP driver", () => {
  let scratch: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  beforeEach(() => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-devin-contract-"));
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    recorder = undefined;
    await removeTempDir(scratch);
  });

  async function create(environment: Record<string, string> = {}) {
    instance = await DevinAgentDriver.create({
      instanceId: `devin-contract-${Math.random().toString(36).slice(2)}`, displayName: "Devin", enabled: true,
      environment: { FAKE_ACP_MODELS: MODELS, FAKE_ACP_MODES: MODES,
        FAKE_ACP_DUMP: join(scratch, "launch.json"), WINDSURF_API_KEY: "engine-fixture-key", ...environment },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    return { instance, recorder };
  }

  const prompts = () => readFileSync(join(scratch, "launch.json.prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const configCalls = () => JSON.parse(readFileSync(join(scratch, "launch.json.config.json"), "utf8")) as Array<{ method: string; params: any }>;
  const modeCalls = () => configCalls().filter((call) => call.params.configId === "mode").map((call) => call.params.value);

  it("is a built-in engine in fresh and existing fleets", () => {
    expect(BUILT_IN_DRIVERS.some((driver) => driver.driverKind === "devinAgent")).toBe(true);
    expect(instanceConfigs({}).devin?.driver).toBe("devinAgent");
    expect(instanceConfigs({ instances: { claude: { driver: "claudeAgent" } } }).devin?.driver).toBe("devinAgent");
    expect(DevinAgentDriver.install?.command).toMatchObject({
      darwin: expect.stringContaining("cli.devin.ai/install.sh"),
      linux: expect.stringContaining("cli.devin.ai/install.sh"),
      win32: expect.stringContaining("static.devin.ai/cli/setup.ps1"),
    });
    expect(DevinAgentDriver.metadata.displayName).toBe("Devin");
    expect(DevinAgentDriver.models).toEqual({ default: "agent-default", options: [{ id: "agent-default", label: "Devin default" }] });
  });

  it("lists the advertised models after Devin's own default", async () => {
    const catalog = await resolveDevinModels({ ...process.env, FAKE_ACP_MODELS: MODELS }, { cli: FAKE_CLI });
    expect(catalog.default).toBe("agent-default");
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", ...MODELS.split(",")]);
  });

  it("authenticates with the API key before model discovery's session/new", async () => {
    const dump = join(scratch, "discovery-auth.json");
    const rpc = join(scratch, "discovery-auth-rpc.json");
    const catalog = await resolveDevinModels({
      ...process.env, FAKE_ACP_MODELS: MODELS, FAKE_ACP_MODE: "auth-required-api-key", FAKE_ACP_AUTH_METHOD: "devin-browser",
      FAKE_ACP_EXPECTED_API_KEY: "engine-fixture-key", WINDSURF_API_KEY: "engine-fixture-key", FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_DUMP: rpc,
    }, { cli: FAKE_CLI });
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", ...MODELS.split(",")]);
    expect(JSON.parse(readFileSync(`${dump}.authenticate.json`, "utf8"))).toEqual({ methodId: "devin-browser", _meta: { api_key: "engine-fixture-key" } });
    const methods = JSON.parse(readFileSync(rpc, "utf8")) as string[];
    expect(methods.indexOf("authenticate")).toBeLessThan(methods.indexOf("session/new"));
  });

  it("fails discovery without calling authenticate when the CLI requires a key and none is available", async () => {
    const dump = join(scratch, "discovery-no-key.json");
    await expect(resolveDevinModels({
      ...process.env, WINDSURF_API_KEY: "", FAKE_ACP_MODELS: MODELS, FAKE_ACP_MODE: "auth-required-api-key", FAKE_ACP_AUTH_METHOD: "devin-browser",
      FAKE_ACP_EXPECTED_API_KEY: "engine-fixture-key", FAKE_ACP_DUMP: dump,
    }, { cli: FAKE_CLI })).rejects.toThrow(/ACP model discovery/);
    expect(existsSync(`${dump}.authenticate.json`)).toBe(false);
  });

  it("lists a catalog of more than 128 models (a Devin Pro account has 145) without switching to each one", async () => {
    const models = Array.from({ length: 145 }, (_, index) => `fixture-model-${index}`);
    const rpc = join(scratch, "discovery-rpc.json");
    const catalog = await resolveDevinModels({ ...process.env, FAKE_ACP_MODELS: models.join(","), FAKE_ACP_RPC_DUMP: rpc }, { cli: FAKE_CLI });
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", ...models]);
    expect(JSON.parse(readFileSync(rpc, "utf8"))).not.toContain("session/set_config_option");
  });

  it("says in the picker why its model list could not be read", async () => {
    const { instance } = await create({ FAKE_ACP_MODELS: "" });
    await instance.refreshModels!();
    expect(instance.modelsUnconfirmed).toBe(true);
    expect(instance.modelsUnreadable).toBe("failed");
    expect(instance.models.options.map((option) => option.id)).toEqual(["agent-default"]);
  });

  it("starts nothing when the instance is created", async () => {
    await create();
    expect(existsSync(join(scratch, "launch.json"))).toBe(false);
  });

  it("signs in from Settings on Linux, where the CLI can be given a terminal, and nowhere else", async () => {
    const { instance } = await create();
    const offered = process.platform === "linux" ? "function" : "undefined";
    expect([typeof instance.startAuthentication, typeof instance.completeAuthentication, typeof instance.signOut]).toEqual([offered, offered, offered]);
  });

  it("runs `devin acp` on the picked model in Code mode on Ask", async () => {
    const { instance, recorder } = await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "devin-ask", text: "hello", model: "claude-sonnet-5-5", approvalMode: "ask" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(recorder.events.every((event) => event.provider === "devinAgent")).toBe(true);
    const launch = JSON.parse(readFileSync(join(scratch, "launch.json"), "utf8"));
    expect(launch.argv.at(-1)).toBe("acp");
    expect(launch.env.WINDSURF_API_KEY).toBe("engine-fixture-key");
    expect(modeCalls()).toEqual(["accept-edits"]);
    expect(prompts().at(-1)).toMatchObject({ model: "claude-sonnet-5-5" });
  });

  it("authenticates the turn session before prompting and keeps the key out of argv and events", async () => {
    const { instance, recorder } = await create({
      FAKE_ACP_MODE: "auth-required-api-key", FAKE_ACP_AUTH_METHOD: "devin-browser", FAKE_ACP_EXPECTED_API_KEY: "engine-fixture-key",
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "devin-auth", text: "hello", model: "claude-sonnet-5-5", approvalMode: "ask" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(JSON.parse(readFileSync(join(scratch, "launch.json.authenticate.json"), "utf8"))).toEqual({
      methodId: "devin-browser", _meta: { api_key: "engine-fixture-key" },
    });
    const launch = JSON.parse(readFileSync(join(scratch, "launch.json"), "utf8"));
    expect(JSON.stringify(launch.argv)).not.toContain("engine-fixture-key");
    expect(JSON.stringify(recorder.events)).not.toContain("engine-fixture-key");
  });

  it("leaves Devin on its own default model, and bypasses permissions only under Full access", async () => {
    const { instance, recorder } = await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "devin-full", text: "hello", model: "agent-default", approvalMode: "full" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(configCalls().some((call) => call.params.configId === "model")).toBe(false);
    expect(modeCalls()).toEqual(["bypass"]);
  });

  it("fails the turn instead of prompting when Devin does not confirm the permission mode", async () => {
    const ack = join(scratch, "mode-ack.txt");
    writeFileSync(ack, "empty");
    const { instance, recorder } = await create({ FAKE_ACP_MODE_ACK_FILE: ack });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "devin-unconfirmed", text: "hello", model: "agent-default", approvalMode: "full" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(existsSync(join(scratch, "launch.json.prompts.jsonl"))).toBe(false);
  });

  it("replaces the session when the agents server's bearer changes between turns", async () => {
    const launches = join(scratch, "launches.txt");
    const { instance, recorder } = await create({ FAKE_ACP_LAUNCH_COUNT_FILE: launches });
    const turn = (text: string, token: string) => ({
      threadId: "devin-agents", text, model: "agent-default", approvalMode: "ask" as const,
      integrations: { agents: { command: "node", args: ["agents-proxy"], env: { OMB_COMMS_TOKEN: token } } },
    });
    const mounted = () => (JSON.parse(readFileSync(join(scratch, "launch.json.mcp.json"), "utf8")) as Array<{ name: string; env: Array<{ name: string; value: string }> }>)
      .find((server) => server.name === "agents");

    const first = await instance.adapter.sendTurn(turn("hello", "generation-1-token"));
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    expect(mounted()?.env).toContainEqual({ name: "OMB_COMMS_TOKEN", value: "generation-1-token" });
    const before = Number(readFileSync(launches, "utf8"));

    const second = await instance.adapter.sendTurn(turn("follow up", "generation-2-token"));
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);
    expect(Number(readFileSync(launches, "utf8"))).toBe(before + 1);
    expect(mounted()?.env).toContainEqual({ name: "OMB_COMMS_TOKEN", value: "generation-2-token" });
  });

  const largeCatalogFixture = () => {
    const current = "fixture-swe-2-high";
    const target = "fixture-swe-2-1-medium";
    const filler = Array.from({ length: 143 }, (_, index) => `fixture-model-${index}`);
    const models = [current, ...filler, target];
    const variants = {
      [current]: {
        id: "thought_level", currentValue: "high",
        options: ["medium", "high", "max"].map((value) => ({ value, name: value })),
      },
      [target]: {
        id: "thought_level", currentValue: "medium",
        options: ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: value })),
      },
    };
    return { current, target, models, variants: JSON.stringify(variants) };
  };

  it("leaves a non-current model without variants above 128, then reads only that model's own ladder", async () => {
    const fixture = largeCatalogFixture();
    const firstRpc = join(scratch, "discovery-large-rpc.json");
    const env = { ...process.env, FAKE_ACP_MODELS: fixture.models.join(","), FAKE_ACP_VARIANTS: fixture.variants };
    const catalog = await resolveDevinModels({ ...env, FAKE_ACP_RPC_DUMP: firstRpc }, { cli: FAKE_CLI });
    const current = catalog.options.find((option) => option.id === fixture.current);
    const target = catalog.options.find((option) => option.id === fixture.target);
    expect(current?.variants?.map((variant) => variant.id)).toEqual(["medium", "high", "max"]);
    expect(target?.variants).toBeUndefined();
    expect(JSON.parse(readFileSync(firstRpc, "utf8"))).not.toContain("session/set_config_option");

    const targetedRpc = join(scratch, "discovery-targeted-rpc.json");
    const read = await resolveDevinModelVariants({ ...env, FAKE_ACP_RPC_DUMP: targetedRpc }, { cli: FAKE_CLI }, fixture.target);
    expect(read).toMatchObject({ state: "confirmed" });
    expect(read?.state === "confirmed" ? read.variants.map((variant) => variant.id) : null).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect((JSON.parse(readFileSync(targetedRpc, "utf8")) as string[])
      .filter((method) => method === "session/set_config_option")).toHaveLength(1);
  });


  it("keeps targeted discovery to the selected model even when the catalog is below the variant limit", async () => {
    const models = ["fixture-current", "fixture-target"];
    const variants = JSON.stringify({
      "fixture-current": { id: "thought_level", currentValue: "high", options: ["medium", "high"].map((value) => ({ value, name: value })) },
      "fixture-target": { id: "thought_level", currentValue: "low", options: ["low", "medium"].map((value) => ({ value, name: value })) },
    });
    const rpc = join(scratch, "discovery-small-targeted-rpc.json");
    const read = await resolveDevinModelVariants(
      { ...process.env, FAKE_ACP_MODELS: models.join(","), FAKE_ACP_VARIANTS: variants, FAKE_ACP_RPC_DUMP: rpc },
      { cli: FAKE_CLI }, "fixture-target",
    );
    expect(read?.state).toBe("confirmed");
    expect((JSON.parse(readFileSync(rpc, "utf8")) as string[])
      .filter((method) => method === "session/set_config_option")).toHaveLength(1);
  });

  it("reports an unconfirmed targeted switch instead of treating it as an empty ladder", async () => {
    const models = ["fixture-current", "fixture-target"];
    const variants = JSON.stringify({
      "fixture-target": { id: "thought_level", currentValue: "low", options: ["low", "medium"].map((value) => ({ value, name: value })) },
    });
    const read = await resolveDevinModelVariants(
      { ...process.env, FAKE_ACP_MODELS: models.join(","), FAKE_ACP_VARIANTS: variants, FAKE_ACP_MODEL_STICKS: "1" },
      { cli: FAKE_CLI }, "fixture-target",
    );
    expect(read).toEqual({ state: "unconfirmed" });
  });


  it("reports a confirmed empty ladder distinctly from an unconfirmed switch", async () => {
    const read = await resolveDevinModelVariants(
      { ...process.env, FAKE_ACP_MODELS: "fixture-current,fixture-target", FAKE_ACP_VARIANTS: "{}" },
      { cli: FAKE_CLI }, "fixture-target",
    );
    expect(read).toEqual({ state: "confirmed", variants: [] });
  });

  it("merges the selected model's variants into the live catalog without inheriting another model's ladder", async () => {
    const fixture = largeCatalogFixture();
    const { instance } = await create({ FAKE_ACP_MODELS: fixture.models.join(","), FAKE_ACP_VARIANTS: fixture.variants });
    await instance.refreshModels!();
    expect(instance.models.options.find((option) => option.id === fixture.target)?.variants).toBeUndefined();
    await expect(instance.discoverModelVariants!(fixture.target)).resolves.toBe(true);
    expect(instance.models.options.find((option) => option.id === fixture.target)?.variants?.map((variant) => variant.id))
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(instance.models.options.find((option) => option.id === fixture.current)?.variants?.map((variant) => variant.id))
      .toEqual(["medium", "high", "max"]);
  });

  it("keeps the selection usable when targeted variant discovery fails", async () => {
    const fixture = largeCatalogFixture();
    const failure = join(scratch, "discovery-failure.json");
    const { instance } = await create({
      FAKE_ACP_MODELS: fixture.models.join(","), FAKE_ACP_VARIANTS: fixture.variants,
      FAKE_ACP_RPC_FAILURE_FILE: failure, FAKE_ACP_RPC_FAILURE_METHOD: "session/new",
    });
    await instance.refreshModels!();
    writeFileSync(failure, JSON.stringify({ code: -32603, message: "fixture discovery failure" }));
    await expect(instance.discoverModelVariants!(fixture.target)).resolves.toBe(false);
    expect(instance.models.options.some((option) => option.id === fixture.target)).toBe(true);
    expect(instance.models.options.find((option) => option.id === fixture.target)?.variants).toBeUndefined();
  });

});
