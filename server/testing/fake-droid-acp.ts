#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const env = process.env;
if (argv[0] === "--version") {
  console.log("1.42.0");
  process.exit(0);
}
if (argv.join(" ") === "exec --help") {
  console.log("Available Models:\n  auto  Auto\n  first  First (default)\n  legacy  Legacy\n\nModel details:\n  - First: supports reasoning: Yes; supported: [low]; default: low\n  - Legacy: supports reasoning: Yes; supported: [low, xhigh]; default: low");
  process.exit(0);
}
const log = env.FAKE_DROID_LOG;
if (!log || argv.join(" ") !== "exec -o acp") process.exit(2);
const profile = env.FAKE_DROID_PROFILE;
const legacy = profile === "legacy" || profile === "legacy-once";
const key = !env.FACTORY_API_KEY ? "none" : env.FACTORY_API_KEY === "openmausbot-local" ? "local" : "provider";
const models = JSON.parse(env.FAKE_DROID_MODELS ?? '[{"value":"first","name":"First"},{"value":"second","name":"Second"}]');
const sessions = new Map<string, { model: string; effort: string; legacyModel?: string }>();
const prompts = new Map<string, number>();
let next = 0;
let client: string;
let contradictedOnce = false;
function send(message: object) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}
function chunk(sessionId: string, text: string) {
  send({ method: "session/update", params: { sessionId, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text },
  } } });
}
function done(sessionId: string, stopReason = "end_turn") {
  const id = prompts.get(sessionId);
  prompts.delete(sessionId);
  if (id !== undefined) {
    send({ id, result: { stopReason, ...(client === "openmausbot_memory" ? { usage: { inputTokens: 10, outputTokens: 5 } } : {}) } });
  }
}
function config(sessionId: string) {
  const state = sessions.get(sessionId)!;
  const effortOptions = profile === "legacy-none-effort"
    ? [{ value: "none", name: "None" }]
    : [{ value: "low", name: "Low" }, { value: "xhigh", name: "Extra high" }];
  return { configOptions: [
    { id: "model", type: "select", currentValue: state.model, options: models },
    { id: "reasoning_effort", type: "select", currentValue: profile === "legacy-none-effort" ? "none" : state.effort, options: effortOptions },
  ] };
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params = {}, result } = JSON.parse(line);
  if (method === "initialize") client = params.clientInfo.name;
  appendFileSync(log, JSON.stringify({ pid: process.pid, argv, client, key, method: method ?? "answer", params, result }) + "\n");
  const ok = (value: unknown = {}) => send({ id, result: value });
  const fail = (code: number, message?: string, data?: unknown) => send({
    id, error: { code, message: message ?? (code === -32601 ? "Method not found" : "Invalid params"), ...(data !== undefined ? { data } : {}) },
  });
  const sessionId = params.sessionId;
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: legacy ? {} : { resume: {}, close: {} },
          promptCapabilities: { image: !legacy, embeddedContext: true },
          mcpCapabilities: legacy ? {} : { http: true, sse: true },
          _meta: legacy ? {} : { factory: { promptWhileRunning: profile === "false-steer" ? false : true } },
        },
        authMethods: [{ id: "factory-api-key" }, ...(legacy ? [] : [{ id: "device-pairing" }])],
      });
    case "authenticate": {
      if (params.methodId !== "device-pairing") return fail(-32602);
      if (profile === "pair-hold") {
        const gate = env.FAKE_DROID_PAIR_GATE!;
        const timer = setInterval(() => {
          if (!existsSync(gate)) return;
          clearInterval(timer);
          const action = readFileSync(gate, "utf8").trim();
          if (action === "fail") return fail(-32000, "Authentication failed");
          if (action === "write") {
            const factory = join(env.FAKE_DROID_HOME!, ".factory");
            mkdirSync(factory, { recursive: true });
            writeFileSync(join(factory, "auth.v2.loginkeychain"), `paired-${Date.now()}-${Math.random()}`);
            return;
          }
          ok();
        }, 25);
        return;
      }
      if (profile !== "pair") return fail(-32602);
      const factory = join(env.FAKE_DROID_HOME!, ".factory");
      mkdirSync(factory, { recursive: true });
      writeFileSync(join(factory, "auth.v2.loginkeychain"), "paired");
      return ok();
    }
    case "session/resume":
    case "session/load":
    case "session/new": {
      if (method === "session/resume" && profile === "no-method") return fail(-32601);
      if (method === "session/resume" && profile === "invalid") return fail(-32602);
      if (method === "session/resume" && profile === "resume-internal") return fail(-32603, "Internal error");
      if (method === "session/resume" && profile === "resume-internal-quoted") return fail(-32603, `Session not found: "${sessionId}"`);
      if (method === "session/resume" && profile === "resume-other-session") return fail(-32000, "Conversation not found", { sessionId: "other" });
      if (method === "session/resume" && profile === "resume-auth") return fail(-32000, "Authentication required");
      if (method === "session/resume" && profile === "resume-missing") return fail(-32602, `Invalid params: Session "${sessionId}" not found`);
      if (method === "session/resume" && profile === "resume-missing-quoted") return fail(-32602, `Session not found: "${sessionId}"`);
      if (method === "session/resume" && profile === "resume-missing-generic") return fail(-32000, "Session not found");
      if (method === "session/resume" && profile === "resume-missing-conversation") return fail(-32000, "Conversation not found.");
      const sid = sessionId ?? "droid-" + ++next;
      sessions.set(sid, { model: "first", effort: "low" });
      const omitModes = profile === "no-modes" || profile === "contradict-mode-no-modes" || profile === "contradict-mode-once";
      return ok({
        sessionId: sid,
        ...(!omitModes && { modes: { currentModeId: "normal", availableModes: ["normal", "auto-low", "auto-high"].map((id) => ({ id })) } }),
        ...(!legacy && config(sid)),
      });
    }
    case "session/set_config_option": {
      if (legacy) return fail(-32601);
      const state = sessions.get(sessionId)!;
      if (params.configId === "model") {
        if (profile === "unconfirmed-model") return ok({});
        if (profile !== "stick-model") state.model = params.value;
      } else if (params.configId === "reasoning_effort") {
        state.effort = params.value;
        if (profile === "reset-at-variant") state.model = "first";
      } else return fail(-32602);
      if (profile === "reset-after-switch" && params.configId === "model") {
        const result = config(sessionId);
        state.model = "first";
        const update = { sessionUpdate: "config_option_update", ...config(sessionId) };
        process.stdout.write([
          { jsonrpc: "2.0", id, result },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId, update } },
        ].map((packet) => JSON.stringify(packet)).join("\n") + "\n");
        return;
      }
      return ok(config(sessionId));
    }
    case "session/set_mode":
      if (profile === "reset-at-mode") {
        sessions.get(sessionId)!.model = "first";
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "config_option_update", ...config(sessionId) } } });
      }
      if (profile === "deny-mode" && params.modeId === "normal") return fail(-32602);
      if (profile === "contradict-mode-no-modes" && params.modeId === "normal") {
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "auto-high" } } });
      }
      if (profile === "contradict-mode-once" && params.modeId === "normal" && !contradictedOnce) {
        contradictedOnce = true;
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "auto-high" } } });
      }
      return ok();
    case "session/set_model": {
      if (!legacy) return fail(-32601);
      const state = sessions.get(sessionId);
      if (profile === "legacy-once" && state?.legacyModel === params.modelId) return fail(-32602, "Model already set");
      if (state) state.legacyModel = params.modelId;
      return ok();
    }
    case "session/close":
      sessions.delete(sessionId);
      return ok();
    case "session/cancel":
      return done(sessionId, "cancelled");
    case "session/prompt":
      if (prompts.has(sessionId)) {
        chunk(sessionId, "steered");
        ok({ stopReason: "end_turn" });
        return done(sessionId);
      }
      prompts.set(sessionId, id);
      if (env.FAKE_DROID_ELICIT) {
        return send({ id: "ask-" + sessionId, method: "elicitation/create", params: {
          sessionId, ...JSON.parse(env.FAKE_DROID_ELICIT),
        } });
      }
      if (env.FAKE_DROID_FORM) {
        return send({ id: "ask-" + sessionId, method: "elicitation/create", params: {
          sessionId, mode: "form", message: "Choose", requestedSchema: JSON.parse(env.FAKE_DROID_FORM),
        } });
      }
      if (params.prompt[0].text === "hold") return chunk(sessionId, "working");
      chunk(sessionId, "done");
      return done(sessionId);
    case undefined: {
      const sid = id.slice("ask-".length);
      chunk(sid, "received");
      return done(sid);
    }
    default:
      if (id !== undefined) fail(-32601);
  }
});
