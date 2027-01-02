import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";

// Deliberate opt-in: never discover the user's CLI; this runs a supplied OpenCode 2.3.2+ binary against a
// synthetic loopback provider in a disposable home.
const cli = process.env.OMB_OPENCODE2_E2E_CLI;
const test = cli ? it : it.skip;

interface Receipt {
  marker?: string;
  endpoint: string;
  tools: string[];
  systemHasEngine: boolean;
  systemHasToolGuidance: boolean;
  systemHasPersona: boolean;
  systemHasProjectRule: boolean;
  systemHasSoulA: boolean;
  systemHasSoulB: boolean;
  systemHasSoulC: boolean;
  userHasSoulA: boolean;
  userHasSoulB: boolean;
  userHasSoulC: boolean;
  historyHasTurnOne: boolean;
}

const textOf = (content: unknown): string => typeof content === "string"
  ? content
  : Array.isArray(content)
    ? content.map((part) => part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : "").join("\n")
    : "";

test("delivers OpenMausBot standing instructions at system priority through OpenCode and keeps native behavior", async () => {
  expect(isAbsolute(cli!), "Supply an explicit absolute OpenCode 2 CLI path").toBe(true);
  expect(existsSync(cli!)).toBe(true);
  const receipts: Receipt[] = [];
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) as { model?: string; messages?: Array<{ role?: string; content?: unknown }>; tools?: Array<{ function?: { name?: string }; name?: string }> } : {};
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      return;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = messages.filter((message) => message.role === "system").map((message) => textOf(message.content)).join("\n");
    const nonSystem = messages.filter((message) => message.role !== "system").map((message) => textOf(message.content)).join("\n");
    const marker = [...nonSystem.matchAll(/TURN_(?:ONE|TWO|THREE)_MARKER/g)].at(-1)?.[0];
    receipts.push({
      marker,
      endpoint: req.url ?? "",
      tools: (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name).filter((name): name is string => typeof name === "string"),
      systemHasEngine: system.includes("OpenCode"),
      systemHasToolGuidance: system.includes("Prefer dedicated tools over shell commands"),
      systemHasPersona: system.includes("You are System fixture"),
      systemHasProjectRule: system.includes("PROJECT_RULE_MARKER"),
      systemHasSoulA: system.includes("SOUL_ALPHA_MARKER"),
      systemHasSoulB: system.includes("SOUL_BETA_MARKER"),
      systemHasSoulC: system.includes("SOUL_GAMMA_MARKER"),
      userHasSoulA: nonSystem.includes("SOUL_ALPHA_MARKER"),
      userHasSoulB: nonSystem.includes("SOUL_BETA_MARKER"),
      userHasSoulC: nonSystem.includes("SOUL_GAMMA_MARKER"),
      historyHasTurnOne: nonSystem.includes("TURN_ONE_MARKER"),
    });
    const model = body.model ?? "fixture-model";
    const chunk = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: "chat_fixture", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${chunk({ role: "assistant", content: "fixture-ok" })}${chunk({}, "stop")}data: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Fixture provider address missing");
  const fixture = await launchVerificationServer().catch(async (error) => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    throw error;
  });
  const { dataDir, url, logPath } = fixture.info;
  const evidence: unknown[] = [{ fixture: fixture.info, provider: "synthetic loopback chat completions", cli }];
  let restarted: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${url}${path}`, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    const result = await response.json() as any;
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const control = async (args: string[]) => {
    const result = await runControlOmb([...args, "--url", url]) as any;
    evidence.push({ command: args, result });
    return result;
  };
  const isolatedEnv: NodeJS.ProcessEnv = {
    ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
    HOME: dataDir, USERPROFILE: dataDir, OMB_DATA_DIR: dataDir,
    APPDATA: join(dataDir, "AppData", "Roaming"), LOCALAPPDATA: join(dataDir, "AppData", "Local"),
    XDG_CONFIG_HOME: join(dataDir, ".config"), XDG_CACHE_HOME: join(dataDir, ".cache"),
    XDG_DATA_HOME: join(dataDir, ".local", "share"), HERMES_HOME: join(dataDir, ".hermes"),
    TEMP: join(dataDir, "tmp"), TMP: join(dataDir, "tmp"), TMPDIR: join(dataDir, "tmp"),
    OMB_PORT: new URL(url).port, OMB_WEBHOOK_PORT: String(Number(new URL(url).port) + 1),
    PATH: dirname(process.execPath), FAKE_CLAUDE_MODE: "happy",
  };
  for (const key of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ"]) {
    if (process.env[key]) isolatedEnv[key] = process.env[key];
  }
  const restart = async () => {
    await waitForExit(restarted ?? fixture.child, { signal: "SIGTERM" });
    const log = openSync(logPath, "a", 0o600);
    restarted = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env: isolatedEnv, stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/bots`, { signal: AbortSignal.timeout(2_000) })).ok; }
      catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
  };
  const mainRequest = (marker: string) => {
    const captured = receipts.filter((receipt) => receipt.marker === marker && receipt.endpoint === "/v1/chat/completions");
    expect(captured.length, `no model request for ${marker}`).toBeGreaterThan(0);
    return captured.find((receipt) => receipt.tools.length > 0) ?? captured.at(-1)!;
  };
  try {
    const nativeDir = join(dataDir, "opencode-fixture");
    mkdirSync(nativeDir);
    const project = join(dataDir, "project");
    mkdirSync(project);
    execFileSync("git", ["init", "-q"], { cwd: project });
    writeFileSync(join(project, "AGENTS.md"), "# Project\nPROJECT_RULE_MARKER: keep the project's own rules.\n");
    const baseURL = `http://127.0.0.1:${address.port}/v1`;
    const modelsPath = join(nativeDir, "models.json");
    writeFileSync(modelsPath, JSON.stringify({ fixture: {
      id: "fixture", name: "Fixture", env: [], npm: "@ai-sdk/openai-compatible", api: baseURL,
      models: {
        "fixture-model": {
          id: "fixture-model", name: "Fixture model", reasoning: false, attachment: false, tool_call: true,
          temperature: false, release_date: "2026-09-02", last_updated: "2026-09-02",
          modalities: { input: ["text"], output: ["text"] }, limit: { context: 100_000, output: 1_000 },
          cost: { input: 0, output: 0 }, provider: { npm: "@ai-sdk/openai-compatible" },
        },
      },
    } }));
    const configPath = join(nativeDir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      model: "fixture/fixture-model", small_model: "fixture/fixture-model", enabled_providers: ["fixture"],
      provider: { fixture: { npm: "@ai-sdk/openai-compatible", options: { apiKey: "synthetic-fixture-key", baseURL } } },
      autoupdate: false, share: "disabled",
    }));
    const wrapper = join(nativeDir, "opencode.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { spawn } from "node:child_process";',
      `const env = { ...process.env, OPENCODE_CONFIG: ${JSON.stringify(configPath)}, OPENCODE_MODELS_PATH: ${JSON.stringify(modelsPath)}, OPENCODE_DISABLE_MODELS_FETCH: "true", OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "true" };`,
      `const child = spawn(${JSON.stringify(cli)}, process.argv.slice(2), { env, stdio: "inherit" });`,
      'for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));',
      'child.on("exit", code => process.exit(code ?? 1));',
      'child.on("error", error => { console.error(error.message); process.exit(1); });',
    ].join("\n"), { mode: 0o700 });
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const ombConfigPath = join(dataDir, "config.json");
    const ombConfig = JSON.parse(readFileSync(ombConfigPath, "utf8"));
    ombConfig.instances.opencodeGo = { driver: "opencodeGo", displayName: "OpenCode fixture", config: { cli: wrapper } };
    writeFileSync(ombConfigPath, JSON.stringify(ombConfig));
    await restart();
    let modelId = "";
    await expect.poll(async () => {
      const instances = (await api("GET", "/api/instances")).instances;
      const instance = instances.find((entry: any) => entry.instanceId === "opencodeGo");
      modelId = instance?.models.options.find((entry: any) => entry.id === "fixture/fixture-model")?.id ?? "";
      return modelId;
    }, { timeout: 20_000 }).toBe("fixture/fixture-model");
    const { bot } = await control(["new-bot", "--name", "System fixture"]);
    const taskId = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${taskId}`, {
      modelSelection: { instanceId: "opencodeGo", model: modelId },
    });
    await api("PATCH", `/api/bots/${bot.id}`, {
      cwd: project, soul: "SOUL_ALPHA_MARKER: cite primary sources.",
    });
    const preview = await api("GET", `/api/bots/${bot.id}/system-prompt`);
    expect(preview.delivery).toBe("system");

    const send = async (marker: string) => {
      const before = receipts.length;
      const result = await control(["send", "--bot", bot.id, "--task", taskId, "--text", `${marker} Reply fixture-ok without using tools.`]);
      expect(result.success).toBe(true);
      expect((await control(["wait", "--bot", bot.id, "--task", taskId, "--timeout", "45"])).status).toBe("settled");
      expect(receipts.slice(before).some((receipt) => receipt.marker === marker)).toBe(true);
    };
    await send("TURN_ONE_MARKER");
    const first = mainRequest("TURN_ONE_MARKER");
    expect(first).toMatchObject({
      systemHasEngine: true, systemHasToolGuidance: true, systemHasPersona: true, systemHasProjectRule: true,
      systemHasSoulA: true, systemHasSoulB: false, systemHasSoulC: false,
      userHasSoulA: false, userHasSoulB: false, userHasSoulC: false,
    });
    expect(first.tools).toEqual(expect.arrayContaining(["read", "write", "edit"]));
    expect(first.tools.some((name) => ["shell", "bash", "execute"].includes(name))).toBe(true);
    evidence.push({ turnOne: first });

    await restart();
    await api("PATCH", `/api/bots/${bot.id}`, {
      soul: "SOUL_BETA_MARKER: prefer the primary record.",
    });
    await send("TURN_TWO_MARKER");
    const second = mainRequest("TURN_TWO_MARKER");
    expect(second).toMatchObject({
      systemHasEngine: true, systemHasToolGuidance: true, systemHasPersona: true, systemHasProjectRule: true,
      systemHasSoulA: false, systemHasSoulB: true, systemHasSoulC: false,
      userHasSoulA: false, userHasSoulB: false, userHasSoulC: false, historyHasTurnOne: true,
    });
    expect(second.tools).toEqual(expect.arrayContaining(["read", "write", "edit"]));
    expect((await api("GET", `/api/bots/${bot.id}/system-prompt`)).delivery).toBe("system");
    evidence.push({ turnTwo: second });

    await api("PATCH", `/api/bots/${bot.id}`, {
      soul: "SOUL_GAMMA_MARKER: follow the live edit.",
    });
    await send("TURN_THREE_MARKER");
    const third = mainRequest("TURN_THREE_MARKER");
    expect(third).toMatchObject({
      systemHasEngine: true, systemHasToolGuidance: true, systemHasPersona: true, systemHasProjectRule: true,
      systemHasSoulA: false, systemHasSoulB: false, systemHasSoulC: true,
      userHasSoulA: false, userHasSoulB: false, userHasSoulC: false, historyHasTurnOne: true,
    });
    expect(third.tools).toEqual(expect.arrayContaining(["read", "write", "edit"]));
    evidence.push({ turnThree: third });
  } finally {
    const evidencePath = `${logPath}.opencode-system-prompt.json`;
    writeFileSync(evidencePath, JSON.stringify({ evidence, receipts }, null, 2));
    await waitForExit(restarted, { signal: "SIGTERM" });
    await fixture.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    console.info(JSON.stringify({ logPath, evidencePath, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 180_000);
