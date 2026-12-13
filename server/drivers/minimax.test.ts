import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keyOnlyEngine } from "../../shared/engine-sign-in.ts";
import { recordEvents } from "../testing/events.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";
import { decodeMinimaxConfig, loadLocalMiniMaxConfig, MinimaxDriver } from "./minimax.ts";

describe("MinimaxDriver", () => {
  const saved = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    key: process.env.MINIMAX_API_KEY,
    url: process.env.MINIMAX_BASE_URL,
  };
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "openmausbot-minimax-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.MINIMAX_API_KEY;
    delete process.env.MINIMAX_BASE_URL;
  });

  afterEach(() => {
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
    if (saved.userProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = saved.userProfile;
    if (saved.key === undefined) delete process.env.MINIMAX_API_KEY;
    else process.env.MINIMAX_API_KEY = saved.key;
    if (saved.url === undefined) delete process.env.MINIMAX_BASE_URL;
    else process.env.MINIMAX_BASE_URL = saved.url;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("offers only current official text models", () => {
    expect(MinimaxDriver.models).toEqual({
      default: "MiniMax-M3",
      options: [
        {
          id: "MiniMax-M4",
          label: "MiniMax M4",
          contextWindow: 1_000_000,
          variants: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Xhigh" },
            { id: "max", label: "Max" },
          ],
        },
        {
          id: "MiniMax-M3.1-Flash",
          label: "MiniMax M3.1 Flash",
          contextWindow: 1_000_000,
          variants: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Xhigh" },
            { id: "max", label: "Max" },
          ],
        },
        {
          id: "MiniMax-M3",
          label: "MiniMax M3",
          contextWindow: 1_000_000,
          variants: [{ id: "off", label: "No thinking" }],
        },
        { id: "MiniMax-M2.7", label: "MiniMax M2.7", contextWindow: 204_800 },
        { id: "MiniMax-M2.7-highspeed", label: "MiniMax M2.7 Highspeed", contextWindow: 204_800 },
      ],
    });
  });

  it("offers MiniMax's own thinking controls, and no other model any", () => {
    expect(MinimaxDriver.models.options.map((option) => [option.id, option.variants?.map((choice) => choice.id)]))
      .toEqual([
        ["MiniMax-M4", ["low", "medium", "high", "xhigh", "max"]],
        ["MiniMax-M3.1-Flash", ["low", "medium", "high", "xhigh", "max"]],
        ["MiniMax-M3", ["off"]],
        ["MiniMax-M2.7", undefined],
        ["MiniMax-M2.7-highspeed", undefined],
      ]);
  });

  it("is an API-key engine like Mistral, so Settings keeps its row and key after a key is saved", () => {
    expect(MinimaxDriver.metadata.access).toBe("api");
    expect(keyOnlyEngine({ access: MinimaxDriver.metadata.access, driverKind: "minimax", snapshot: {} })).toBe(true);
    expect(MinimaxDriver.models.options.some((option) => option.custom)).toBe(false);
  });

  it("every built-in engine set up only by a Settings key row is an API-key engine", () => {
    const keyRowOnly = BUILT_IN_DRIVERS.filter((driver) => driver.install?.settings === "connections" && !driver.install.command);
    expect(keyRowOnly.map((driver) => driver.driverKind)).toContain("minimax");
    expect(keyRowOnly.filter((driver) => driver.metadata.access !== "api").map((driver) => driver.driverKind)).toEqual([]);
  });

  it("normalizes custom API roots", () => {
    expect(decodeMinimaxConfig({ url: "https://example.test/", apiKeyEnv: "CUSTOM_KEY" }))
      .toEqual({ url: "https://example.test/v1" });
  });

  it("reads the official mmx-cli config and honors its region and model", () => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      api_key: " local-key ",
      region: "cn",
      default_text_model: "MiniMax-M2.7-highspeed",
    }));

    expect(loadLocalMiniMaxConfig(home)).toEqual({
      apiKey: "local-key",
      url: "https://api.minimaxi.com/v1",
      defaultModel: "MiniMax-M2.7-highspeed",
    });
  });

  const endpointCases: Array<{
    name: string; configuredUrl?: string; environmentUrl?: string;
    local: Record<string, string>; expectedUrl: string;
  }> = [
    { name: "explicit international URL over local CN region", configuredUrl: "https://api.minimax.io/v1", local: { region: "cn" }, expectedUrl: "https://api.minimax.io/v1" },
    { name: "normalized explicit international URL over local proxy", configuredUrl: " https://api.minimax.io/v1/ ", local: { base_url: "https://saved-proxy.example.test/v1" }, expectedUrl: "https://api.minimax.io/v1" },
    { name: "explicit custom URL over local CN region", configuredUrl: "https://chosen.example.test/", local: { region: "cn" }, expectedUrl: "https://chosen.example.test/v1" },
    { name: "international environment URL over local CN region", environmentUrl: "https://api.minimax.io/v1", local: { region: "cn" }, expectedUrl: "https://api.minimax.io/v1" },
    { name: "custom environment URL over local proxy", environmentUrl: "https://environment.example.test/v1", local: { base_url: "https://saved-proxy.example.test/v1" }, expectedUrl: "https://environment.example.test/v1" },
    { name: "instance URL over environment and local settings", configuredUrl: "https://api.minimax.io/v1", environmentUrl: "https://environment.example.test/v1", local: { region: "cn" }, expectedUrl: "https://api.minimax.io/v1" },
    { name: "local CN region when no explicit URL is set", local: { region: "cn" }, expectedUrl: "https://api.minimaxi.com/v1" },
    { name: "local proxy when no explicit URL is set", local: { base_url: "https://saved-proxy.example.test/v1" }, expectedUrl: "https://saved-proxy.example.test/v1" },
    { name: "international fallback when no URL is configured", local: {}, expectedUrl: "https://api.minimax.io/v1" },
  ];

  it.each(endpointCases)("routes a turn using $name", async ({ configuredUrl, environmentUrl, local, expectedUrl }) => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: "fixture-local-key", ...local }));
    if (environmentUrl) process.env.MINIMAX_BASE_URL = environmentUrl;
    const requests: Array<{ url: string; key: string | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), key: new Headers(init?.headers).get("authorization") });
      return new Response('data: {"choices":[{"delta":{"content":"fixture reply"}}]}\n\n' +
        'data: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-routing", displayName: "MiniMax fixture", enabled: true,
      config: decodeMinimaxConfig({ ...(configuredUrl === undefined ? {} : { url: configuredUrl }), tools: false }),
      environment: { MINIMAX_API_KEY: "fixture-instance-key" },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "routing-fixture", text: "fixture" });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(requests).toEqual([{ url: `${expectedUrl}/chat/completions`, key: "Bearer fixture-instance-key" }]);
    } finally {
      recorder.stop();
      await instance.dispose();
    }
  });

  it("skips blank environment credentials and does not probe on snapshot", async () => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: "local-key" }));
    process.env.MINIMAX_API_KEY = "   ";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const instance = await MinimaxDriver.create({
      instanceId: "minimax-test",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: { MINIMAX_API_KEY: "" },
    });

    await expect(instance.snapshot()).resolves.toMatchObject({ state: "available", authenticated: true });
    expect(fetchMock).not.toHaveBeenCalled();
    await instance.dispose();
  });

  it("streams content and usage with the MiniMax OpenAI contract", async () => {
    const anySignal = vi.spyOn(AbortSignal, "any");
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      request = init;
      return new Response(
        'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' +
          'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n' +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-turn",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: { MINIMAX_API_KEY: "secret" },
    });
    const recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ threadId: "thread", text: "private prompt" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    const body = JSON.parse(String(request?.body));

    expect(body).toMatchObject({
      model: "MiniMax-M3",
      stream: true,
      reasoning_split: true,
      stream_options: { include_usage: true },
    });
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    expect(anySignal).toHaveBeenCalledTimes(1);
    expect(completed).toMatchObject({ ok: true, usage: { input: 12, output: 3 } });
    recorder.stop();
    await instance.dispose();
  });

  it("uses the MiniMax CLI's M3.1 Flash default for a turn", async () => {
    mkdirSync(join(home, ".mmx"));
    writeFileSync(join(home, ".mmx", "config.json"), JSON.stringify({ default_text_model: "MiniMax-M3.1-Flash" }));
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' + 'data: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-flash", displayName: "MiniMax", enabled: true,
      config: MinimaxDriver.defaultConfig(), environment: { MINIMAX_API_KEY: "fixture-key" },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "flash", text: "hello" });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(body?.model).toBe("MiniMax-M3.1-Flash");
    } finally {
      recorder.stop();
      await instance.dispose();
    }
  });

  /** Runs one turn and returns every chat body the driver sent, in order. */
  async function chatBodies(
    model: string,
    variant?: string,
    answer?: (call: number) => Response,
  ): Promise<Array<Record<string, unknown>>> {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return answer?.(bodies.length)
        ?? new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-thinking",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: { MINIMAX_API_KEY: "secret" },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "thinking", text: "hi", model, ...(variant ? { variant } : {}) });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      return bodies;
    } finally {
      recorder.stop();
      await instance.dispose();
    }
  }

  it("sends the picked thinking depth as MiniMax's own reasoning_effort", async () => {
    const bodies = await chatBodies("MiniMax-M3.1-Flash", "high");
    expect(bodies[0]).toMatchObject({ model: "MiniMax-M3.1-Flash", reasoning_effort: "high" });
    expect(bodies[0]).not.toHaveProperty("thinking");
  });

  it("sends the picked thinking depth on MiniMax-M4 as reasoning_effort", async () => {
    const bodies = await chatBodies("MiniMax-M4", "low");
    expect(bodies[0]).toMatchObject({ model: "MiniMax-M4", reasoning_effort: "low" });
    expect(bodies[0]).not.toHaveProperty("thinking");
  });

  it("turns thinking off on MiniMax-M3 with MiniMax's own switch", async () => {
    const bodies = await chatBodies("MiniMax-M3", "off");
    expect(bodies[0]).toMatchObject({ model: "MiniMax-M3", thinking: { type: "disabled" } });
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
  });

  it("sends no thinking control when none was picked", async () => {
    const bodies = await chatBodies("MiniMax-M3.1-Flash");
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(bodies[0]).not.toHaveProperty("thinking");
  });

  it("sends nothing MiniMax would answer 400 to", async () => {
    const m4 = await chatBodies("MiniMax-M4", "off");
    expect(m4[0]).not.toHaveProperty("reasoning_effort");
    expect(m4[0]).not.toHaveProperty("thinking");
    const flash = await chatBodies("MiniMax-M3.1-Flash", "off");
    expect(flash[0]).not.toHaveProperty("reasoning_effort");
    expect(flash[0]).not.toHaveProperty("thinking");
    const older = await chatBodies("MiniMax-M2.7", "high");
    expect(older[0]).not.toHaveProperty("reasoning_effort");
    expect(older[0]).not.toHaveProperty("thinking");
  });

  it("never sends reasoning_effort none, which MiniMax refuses", async () => {
    // The provider answers as OpenAI does when tools and reasoning meet: the runtime drops to
    // reasoning-off, and MiniMax has no `reasoning_effort: "none"` to answer that with.
    const bodies = await chatBodies("MiniMax-M3", undefined, (call) => call === 1
      ? new Response(JSON.stringify({ error: { message: "Function tools with reasoning_effort are not supported in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'." } }), { status: 400, headers: { "content-type": "application/json" } })
      : new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }));
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) expect(body).not.toHaveProperty("reasoning_effort");
    expect(bodies.at(-1)).toMatchObject({ thinking: { type: "disabled" } });
  });

  it("smoke: offers ask_user and returns the person's reply verbatim", async () => {
    const askBody = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"ask1","type":"function","function":{"name":"ask_user","arguments":'
      + JSON.stringify(JSON.stringify({ questions: [{ question: "Ship the fixture?", options: [{ label: "Yes" }, { label: "No" }] }] }))
      + '}}]}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n'
      + 'data: [DONE]\n\n';
    const doneBody = 'data: {"choices":[{"delta":{"content":"done"}}]}\n\n'
      + 'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n'
      + 'data: [DONE]\n\n';
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      bodies.push(String(init?.body));
      return new Response(bodies.length === 1 ? askBody : doneBody, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-ask", displayName: "MiniMax", enabled: true,
      config: MinimaxDriver.defaultConfig(), environment: { MINIMAX_API_KEY: "secret" },
    });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
    const opened = await recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "question", tool: "ask_user", choices: ["Yes", "No"] });
    const reply = "The user answered your questions.\n\nQ: Ship the fixture?\nA: Yes";
    expect(await instance.adapter.respondToRequest("thread", opened.requestId!, { behavior: "answer", message: reply })).toBe("answered");
    const completed = await recorder.until((event) => event.type === "turn.completed");
    expect(completed).toMatchObject({ ok: true });
    expect(bodies[0]).toContain('"ask_user"');
    expect(JSON.parse(JSON.parse(bodies[1]!).messages.at(-1).content).result).toBe(reply);
    recorder.stop();
    await instance.dispose();
  }, 20_000);

  it("reports a bodyless stream clearly and releases the turn", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-empty",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: { MINIMAX_API_KEY: "secret" },
    });
    const recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ threadId: "thread", text: "hello" });
    const error = await recorder.until((event) => event.type === "runtime.error");
    const completed = await recorder.until((event) => event.type === "turn.completed");

    expect(error).toMatchObject({ message: "MiniMax returned no response body" });
    expect(completed).toMatchObject({ ok: false, stopReason: "error" });
    expect(instance.adapter.hasSession("thread")).toBe(false);
    recorder.stop();
    await instance.dispose();
  });
});

it("minimax preserves an explicit tools-off connection and rejects ambiguous flags", () => {
  expect(MinimaxDriver.decodeConfig({})).not.toHaveProperty("tools");
  expect(MinimaxDriver.decodeConfig({ tools: false })).toMatchObject({ tools: false });
  expect(MinimaxDriver.decodeConfig({ tools: true })).toMatchObject({ tools: true });
  expect(() => MinimaxDriver.decodeConfig({ tools: "false" })).toThrow("tools must be a boolean");
});
