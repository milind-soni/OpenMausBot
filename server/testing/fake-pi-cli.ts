#!/usr/bin/env node
// Fake of the pi coding agent's `--mode rpc --no-session` stdio surface for pi.ts tests. Env knobs:
//   FAKE_STREAM_SCRIPT, FAKE_STREAM_CADENCE  a scripted reply chosen by a marker in the prompt (stream-script.ts)
//   FAKE_PI_MODE  happy (default) | tooluse | priced | priced-stop | permission | interleave | question-select | question-input
//     | turn-error | no-models | exit-early | compaction | compaction-recovery
//     | compaction-recovery-upstream | prompt-reject | omp-chunk
//     | omp-start-fail (omp accepts the prompt, then fails it before the agent starts: prompt_result agentInvoked false)
//     | session-slow (answers new_session after FAKE_PI_SESSION_DELAY_MS, default 800, and dumps {sessionReplied})
//   FAKE_PI_MODELS  provider/model pairs (default "ollama-cloud/glm-5.2,openai/gpt-4o")
//   FAKE_PI_DUMP  path to append {argv, env} JSON to
//   FAKE_PI_SESSION_FILE_IN_STATE_ONLY  new_session/switch_session return only {cancelled}, like official pi;
//     sessionFile is available from get_state
//   FAKE_PI_PERSIST_SESSION  persist prompts to disk and load them on switch_session
//   FAKE_PI_STEER_REFUSE  answer a steer with an explicit success:false
//   FAKE_PI_STEER_OUT_OF_ORDER  hold the first steer until a second arrives, then refuse the first and accept the second
//   FAKE_PI_CONTEXT_WINDOW  positive token count attached to every listed model
//   FAKE_PI_TOOLS  JSON tool calls ({name, args, result?, isError?}) for tooluse mode
//   FAKE_PI_MODEL_MISSING  exit at start, as pi does for a --model it does not know
//   FAKE_PI_MODEL_FUZZY  open a near match of the --model asked for, as pi's model pattern can
//   FAKE_PI_COMMANDS  JSON list get_commands answers ({name, description?, source}); "unsupported" refuses get_commands.
//     FAKE_PI_COMMANDS_DELAY_MS answers it that much later.
//     A prompt starting with an "extension" command's /name is answered {disposition: "handled"} with no run, like pi
// Like pi 1.8.0 it takes --provider/--model, --thinking, --session and --append-system-prompt at launch, opens a session
// at start (get_state names it) and writes the session file once a prompt arrives. Modes session-error and
// session-cancelled make a launch with --session fail to start or open another session; session-slow delays the first
// get_state answer.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { playStreamScript, streamScript, type StreamScript } from "./stream-script.ts";

const mode = process.env.FAKE_PI_MODE ?? "happy";
const extensionCommand = (message: string): boolean => {
  const listed = process.env.FAKE_PI_COMMANDS;
  if (!listed || listed === "unsupported" || !message.startsWith("/")) return false;
  const name = message.slice(1).split(/\s/)[0];
  return (JSON.parse(listed) as Array<{ name: string; source?: string }>).some((command) => command.name === name && command.source === "extension");
};
const listedWindow = Number(process.env.FAKE_PI_CONTEXT_WINDOW);
const modelWindow = Number.isFinite(listedWindow) && listedWindow > 0 ? { contextWindow: listedWindow } : {};
const modelPairs = (process.env.FAKE_PI_MODELS ?? "ollama-cloud/glm-5.2,openai/gpt-4o")
  .split(",")
  .filter(Boolean)
  .map((pair) => {
    const [provider, id] = pair.split("/");
    return { provider: provider ?? "x", id: id ?? "m", name: id ?? "m", ...modelWindow };
  });

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
const launchModel = flag("--model");
const launchProvider = flag("--provider");
const launchSession = flag("--session");
const systemPromptPath = flag("--append-system-prompt");

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("pi 0.84.2 (fake)\n");
  process.exit(0);
}

if (process.env.FAKE_PI_DUMP) {
  try {
    // Read OMB_MCP_CONFIG now: the driver deletes the temp file when the turn settles.
    let mcpConfig: unknown = null;
    if (process.env.OMB_MCP_CONFIG) {
      try {
        mcpConfig = JSON.parse(readFileSync(process.env.OMB_MCP_CONFIG, "utf8"));
      } catch {}
    }
    appendFileSync(
      process.env.FAKE_PI_DUMP,
      JSON.stringify({
        argv,
        envConfigured: ["PATH", "HOME", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY", "BOX_TOKEN"].filter(
          (k) => process.env[k] !== undefined,
        ),
        mcpConfig,
        agentDir: process.env.PI_CODING_AGENT_DIR ?? null,
        systemPrompt: systemPromptPath ? readFileSync(systemPromptPath, "utf8") : null,
        pid: process.pid,
      }) + "\n",
    );
    if (launchModel) appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ launchModel: { provider: launchProvider ?? null, modelId: launchModel } }) + "\n");
    if (flag("--thinking")) appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ thinkingLevel: flag("--thinking") }) + "\n");
    if (launchSession) appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ rpc: "launch-session", sessionPath: launchSession }) + "\n");
  } catch {}
}

if (argv[0] === "update" && argv.includes("--models")) {
  process.exit(mode === "update-error" ? 1 : 0);
}

if (mode === "exit-early") {
  if (process.env.FAKE_PI_EXIT_STDERR) process.stderr.write(process.env.FAKE_PI_EXIT_STDERR);
  process.exit(1);
}
if (launchModel && process.env.FAKE_PI_MODEL_MISSING) {
  process.stderr.write(`Error: Model "${launchProvider ? `${launchProvider}/` : ""}${launchModel}" not found. Use --list-models to see available models.\n`);
  process.exit(1);
}
if (launchSession && mode === "session-error") {
  process.stderr.write("Error: fake pi: session unavailable\n");
  process.exit(1);
}

// The extension's own line for a server it could not mount, in two writes.
if (process.env.FAKE_PI_MCP_FAILED && !argv.includes("--no-session")) {
  process.stderr.write("[openmausbot-pi-");
  process.stderr.write(`mcp] ${process.env.FAKE_PI_MCP_FAILED} did not start: Remote MCP request failed\n`);
  process.stderr.write("[openmausbot-pi-mcp] notes: skipped a tool with no valid name\n");
}

const send = (obj: any) => process.stdout.write(JSON.stringify(obj) + "\n");
// omp's RPC v2: the runtime announces v1 with a 1 MiB frame cap and stubs bigger responses unless the
// client negotiated protocol 2; v2 sends them as `rpc_chunk` frames to reassemble.
const ompChunkMode = mode === "omp-chunk";
let negotiatedV2 = false;
let chunkSeq = 0;
const sendChunked = (frame: any) => {
  const bytes = Buffer.from(JSON.stringify(frame), "utf8");
  const size = Math.ceil(bytes.length / 3);
  const count = Math.max(2, Math.ceil(bytes.length / size));
  const chunkId = `rpc-${++chunkSeq}`;
  for (let index = 0; index < count; index++) {
    send({
      type: "rpc_chunk",
      chunkId,
      index,
      count,
      byteLength: bytes.length,
      data: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
    });
  }
};
if (ompChunkMode) {
  send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 });
}
let sessionCounter = 0;
let currentSessionFile: string | null = null;
const sessionDirArg = flag("--session-dir");
const currentModel = launchModel
  ? { provider: launchProvider ?? launchModel.split("/")[0], id: (launchProvider ? launchModel : launchModel.split("/").slice(1).join("/")) + (process.env.FAKE_PI_MODEL_FUZZY ? "-big" : "") }
  : null;
if (sessionDirArg) {
  if (launchSession && mode !== "session-cancelled") {
    currentSessionFile = launchSession;
    if (process.env.FAKE_PI_PERSIST_SESSION && process.env.FAKE_PI_DUMP) {
      appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ loadedHistory: JSON.parse(readFileSync(launchSession, "utf8")) }) + "\n");
    }
  } else {
    sessionCounter = 1;
    currentSessionFile = join(sessionDirArg, `pi-session-${process.pid}-${sessionCounter}.json`);
    if (process.env.FAKE_PI_PERSIST_SESSION) writeFileSync(currentSessionFile, "[]");
  }
}
const heldSteerFrames: any[] = [];
let stateAnswered = false;

const streamTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  for (const delta of ["Hello", " from", " pi"]) {
    send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
  }
  send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 12, output: 3 } }, usage: { input: 12, output: 3 } });
  send({ type: "agent_end" });
};

let scriptRun = 0;
const streamScriptTurn = (script: StreamScript) => {
  const run = ++scriptRun;
  let tools = 0;
  const usage = { input: 0, output: 0 };
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  playStreamScript(script, {
    cancelled: () => run !== scriptRun,
    chunk: (step, piece) => send({ type: "message_update", usage, assistantMessageEvent: "think" in step
      ? { type: "thinking_delta", contentIndex: 0, delta: piece } : { type: "text_delta", contentIndex: 0, delta: piece } }),
    end: (step) => {
      if (!("tool" in step)) return;
      const id = `script_call_${++tools}`;
      send({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: step.tool } });
      send({ type: "tool_execution_end", toolCallId: id, toolName: "bash", isError: false, result: { content: [{ type: "text", text: "ok" }] } });
      send({ type: "turn_end", message: { stopReason: "toolUse", usage }, usage });
      send({ type: "turn_start" });
    },
    done: (failure) => {
      send({ type: "turn_end", message: failure ? { stopReason: "error", errorMessage: failure, usage } : { stopReason: "end_turn", usage: { input: 12, output: 3 } }, usage });
      send({ type: "agent_end" });
    },
  });
};

// Un-negotiated, the v1 transport replaces each chunked frame with the `rpc_frame_error` stub.
const streamChunkedTurn = () => {
  for (const frame of [
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_start", contentIndex: 0 } },
    { type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello" } },
    { type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " from" } },
    { type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " pi" } },
    { type: "turn_end", message: { stopReason: "end_turn", usage: { input: 12, output: 3 } }, usage: { input: 12, output: 3 } },
    { type: "agent_end" },
  ]) {
    if (negotiatedV2) sendChunked(frame);
    else send({ type: "rpc_frame_error", originalType: frame.type, error: "RPC frame exceeded the transport limit" });
  }
  setTimeout(() => process.exit(0), 50);
};

const streamErrorTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({
    type: "turn_end",
    message: {
      stopReason: "error",
      errorMessage: "Invalid schema for function 'computer_browser_prepare'",
      usage: { input: 0, output: 0 },
    },
    usage: { input: 0, output: 0 },
  });
  send({ type: "agent_end" });
};

const streamCompactionTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "before" } });
  // A failed attempt (pi reports it with errorMessage, not aborted) and a skipped one (no result, no error, e.g. an
  // expired credential); FAKE_PI_COMPACTION_FAILS_ONLY=1 stops there, otherwise one attempt succeeds with a summary.
  send({ type: "compaction_start", reason: "threshold" });
  send({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false, errorMessage: "Compaction failed" });
  send({ type: "compaction_start", reason: "threshold" });
  send({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false });
  // An extension can also hand back a result with an empty or non-text summary: nothing usable was made, so no marker either.
  send({ type: "compaction_start", reason: "threshold" });
  send({ type: "compaction_end", reason: "threshold", result: { summary: " ", firstKeptEntryId: "e1", tokensBefore: 100 }, aborted: false, willRetry: false });
  send({ type: "compaction_end", reason: "threshold", result: { summary: {}, firstKeptEntryId: "e1", tokensBefore: 100 }, aborted: false, willRetry: false });
  if (process.env.FAKE_PI_COMPACTION_FAILS_ONLY !== "1") {
    send({ type: "compaction_start", reason: "threshold" });
    send({ type: "compaction_end", reason: "threshold", result: { summary: "fake summary", firstKeptEntryId: "e1", tokensBefore: 100 }, aborted: false, willRetry: false });
  }
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "compacted" } });
  send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 12, output: 3 } }, usage: { input: 12, output: 3 } });
  send({ type: "agent_end" });
};

// Post-run overflow recovery: turn_end and a non-terminal agent_end, compaction, one more turn, then the terminal agent_end.
const streamCompactionRecoveryTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "recovered" } });
  send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 12, output: 3 } }, usage: { input: 12, output: 3 } });
  send({ type: "agent_end", isTerminal: false });
  setTimeout(() => {
    send({ type: "compaction_start", reason: "overflow" });
    send({ type: "compaction_end", reason: "overflow", result: undefined, aborted: false, willRetry: false });
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" } });
    send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 4, output: 1 } }, usage: { input: 4, output: 1 } });
    send({ type: "agent_end", isTerminal: true });
  }, 30);
};

// The same in upstream pi's dialect: willRetry instead of isTerminal, closing with agent_settled.
const streamCompactionRecoveryUpstreamTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "recovered" } });
  send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 12, output: 3 } }, usage: { input: 12, output: 3 } });
  send({ type: "agent_end", willRetry: true });
  setTimeout(() => {
    send({ type: "compaction_start", reason: "overflow" });
    send({ type: "compaction_end", reason: "overflow", result: undefined, aborted: false, willRetry: true });
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" } });
    send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 4, output: 1 } }, usage: { input: 4, output: 1 } });
    send({ type: "agent_end", willRetry: false });
    send({ type: "agent_settled" });
  }, 30);
};

const streamToolTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  const calls = process.env.FAKE_PI_TOOLS ? JSON.parse(process.env.FAKE_PI_TOOLS) : [{ name: "bash", args: { command: "echo hi", password: "pi-input-secret" }, result: { content: [{ type: "text", text: "hi" }], api_key: "pi-output-secret" } }];
  for (const [index, call] of calls.entries()) {
    const toolCallId = `call_${index + 1}`;
    send({ type: "tool_execution_start", toolCallId, toolName: call.name, args: call.args });
    send({ type: "tool_execution_end", toolCallId, toolName: call.name, isError: call.isError ?? false, result: call.result ?? { content: [{ type: "text", text: "Tool completed" }] } });
  }
  send({ type: "turn_end", message: { stopReason: "toolUse", usage: { input: 5, output: 1 } }, usage: { input: 5, output: 1 } });
  send({ type: "turn_start" });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done" } });
  send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 12, output: 2 } }, usage: { input: 12, output: 2 } });
  send({ type: "agent_end" });
};

// pi's real Usage shape (pi-ai): cached tokens and the priced cost ride on message.usage, not a top-level usage.
const piUsage = (input: number, output: number, cacheRead: number, cacheWrite: number, total: number) =>
  ({ input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } });

// Like pi, the assistant message_end carries the call's usage before its tool runs; turn_end repeats it.
const startPricedToolTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: piUsage(5, 1, 100, 20, 0.0021) } });
  send({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "echo hi" } });
};

const streamPricedTurn = () => {
  startPricedToolTurn();
  send({ type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "hi" }] } });
  send({ type: "turn_end", message: { stopReason: "toolUse", usage: piUsage(5, 1, 100, 20, 0.0021) } });
  send({ type: "turn_start" });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done" } });
  send({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: piUsage(12, 2, 120, 0, 0.0004) } });
  send({ type: "turn_end", message: { stopReason: "stop", usage: piUsage(12, 2, 120, 0, 0.0004) } });
  send({ type: "agent_end" });
};

const streamPermissionTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "extension_ui_request", id: "ask-1", method: "select", title: "Run bash: echo hi?", options: ["Allow once", "Deny"] });
};

const streamQuestionSelectTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "extension_ui_request", id: "ask-select", method: "select", title: "Which color?",
    options: process.env.FAKE_PI_QUESTION_OPTIONS ? JSON.parse(process.env.FAKE_PI_QUESTION_OPTIONS) : ["Blue", "Green"] });
};

const streamQuestionInputTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "extension_ui_request", id: "ask-input", method: process.env.FAKE_PI_ASK_METHOD ?? "input", title: process.env.FAKE_PI_ASK_TITLE ?? "Which city?" });
};

const streamInterleaveTurn = () => {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "before one" } });
  send({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "echo one" } });
  send({ type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", isError: false });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "before two" } });
  send({ type: "tool_execution_start", toolCallId: "call_2", toolName: "bash", args: { command: "echo two" } });
  send({ type: "tool_execution_end", toolCallId: "call_2", toolName: "bash", isError: false });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "after" } });
  send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 12, output: 3 } }, usage: { input: 12, output: 3 } });
  send({ type: "agent_end" });
};

const finishPermissionTurn = () => {
  send({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "echo hi" } });
  send({ type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", isError: false });
  send({ type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" } });
  send({ type: "turn_end", message: { stopReason: "end_turn", usage: { input: 8, output: 1 } }, usage: { input: 8, output: 1 } });
  send({ type: "agent_end" });
};

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch {
      continue;
    }
    handle(cmd);
  }
});
process.stdin.on("end", () => process.exit(0));

function handle(cmd: any) {
  switch (cmd.type) {
    case "negotiate_protocol":
      // Vanilla pi 1.0.2 refuses the unknown command and keeps working.
      if (!ompChunkMode) {
        send({ id: cmd.id, type: "response", command: "negotiate_protocol", success: false, error: "Unknown command: negotiate_protocol" });
        return;
      }
      if (cmd.protocolVersion === 2) {
        negotiatedV2 = true;
        send({ type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
      } else {
        send({ type: "response", command: "negotiate_protocol", success: false, error: "fake pi: only protocol version 2 is supported" });
      }
      return;
    case "get_available_models": {
      const response = {
        type: "response",
        command: "get_available_models",
        success: true,
        data: { models: mode === "no-models" ? [] : modelPairs },
      };
      if (ompChunkMode && !negotiatedV2) {
        send({ type: "response", command: "get_available_models", success: false, error: "RPC response exceeded the transport limit" });
        return;
      }
      if (ompChunkMode) sendChunked(response);
      else send(response);
      return;
    }
    case "get_commands": {
      const listed = process.env.FAKE_PI_COMMANDS;
      if (listed === "unsupported") send({ type: "response", command: "get_commands", success: false, error: "Unknown command: get_commands" });
      else {
        const answer = () => send({ type: "response", command: "get_commands", success: true, data: { commands: listed ? JSON.parse(listed) : [] } });
        const delay = Number(process.env.FAKE_PI_COMMANDS_DELAY_MS ?? 0);
        if (delay > 0) setTimeout(answer, delay); else answer();
      }
      return;
    }
    case "get_state": {
      const state = { type: "response", command: "get_state", success: true, data: {
        model: currentModel, thinkingLevel: flag("--thinking") ?? "off", isStreaming: false, isCompacting: false,
        steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", sessionFile: currentSessionFile,
        sessionId: `s-${sessionCounter}`, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
      } };
      if (mode !== "session-slow" || stateAnswered) {
        stateAnswered = true;
        send(state);
        return;
      }
      stateAnswered = true;
      setTimeout(() => {
        if (process.env.FAKE_PI_DUMP) appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ sessionReplied: true }) + "\n");
        send(state);
      }, Number(process.env.FAKE_PI_SESSION_DELAY_MS ?? 800));
      return;
    }
    case "new_session":
      if (mode === "session-error") {
        send({ type: "response", command: "new_session", success: false, error: "fake pi: session unavailable" });
        return;
      }
      sessionCounter += 1;
      currentSessionFile = join(argv.includes("--session-dir") ? argv[argv.indexOf("--session-dir") + 1]! : "/fake", `pi-session-${process.pid}-${sessionCounter}.json`);
      if (process.env.FAKE_PI_PERSIST_SESSION) writeFileSync(currentSessionFile, "[]");
      const sessionData = process.env.FAKE_PI_SESSION_FILE_IN_STATE_ONLY
        ? { cancelled: false }
        : { sessionId: `s-${sessionCounter}`, sessionFile: currentSessionFile };
      const sessionReply = { type: "response", command: "new_session", success: true, data: sessionData };
      if (process.env.FAKE_PI_DUMP) {
        try { appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ rpc: "new_session" }) + "\n"); } catch {}
      }
      if (mode !== "session-slow") {
        send(sessionReply);
        return;
      }
      setTimeout(() => {
        if (process.env.FAKE_PI_DUMP) appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ sessionReplied: true }) + "\n");
        send(sessionReply);
      }, Number(process.env.FAKE_PI_SESSION_DELAY_MS ?? 800));
      return;
    case "switch_session":
      if (mode === "session-cancelled") {
        send({ type: "response", command: "switch_session", success: true, data: { cancelled: true } });
        return;
      }
      if (mode === "session-error") {
        send({ type: "response", command: "switch_session", success: false, error: "fake pi: session unavailable" });
        return;
      }
      currentSessionFile = cmd.sessionPath ?? currentSessionFile;
      if (process.env.FAKE_PI_PERSIST_SESSION && currentSessionFile && process.env.FAKE_PI_DUMP) {
        appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ loadedHistory: JSON.parse(readFileSync(currentSessionFile, "utf8")) }) + "\n");
      }
      const switchData = process.env.FAKE_PI_SESSION_FILE_IN_STATE_ONLY
        ? { cancelled: false }
        : { sessionId: "s-resumed", sessionFile: currentSessionFile };
      if (process.env.FAKE_PI_DUMP) {
        try { appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ rpc: "switch_session", sessionPath: currentSessionFile }) + "\n"); } catch {}
      }
      send({ type: "response", command: "switch_session", success: true, data: switchData });
      return;
    case "set_model": {
      if (process.env.FAKE_PI_DUMP) {
        try {
          appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ setModel: { provider: cmd.provider, modelId: cmd.modelId } }) + "\n");
        } catch {}
      }
      send({ type: "response", command: "set_model", success: true, data: { id: cmd.modelId, provider: cmd.provider } });
      return;
    }
    case "set_thinking_level":
      if (process.env.FAKE_PI_DUMP) {
        try {
          appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ thinkingLevel: cmd.level }) + "\n");
        } catch {}
      }
      send({ type: "response", command: "set_thinking_level", success: true });
      return;
    case "prompt":
      if (mode === "prompt-reject") {
        // pi rejects a prompt submitted while a compaction runs.
        send({ type: "response", command: "prompt", success: false, error: "fake pi: compaction in progress" });
        return;
      }
      if (currentSessionFile) {
        const history = existsSync(currentSessionFile) ? JSON.parse(readFileSync(currentSessionFile, "utf8")) : [];
        writeFileSync(currentSessionFile, JSON.stringify([...history, cmd.message]));
      }
      if (process.env.FAKE_PI_DUMP) {
        try {
          appendFileSync(
            process.env.FAKE_PI_DUMP,
            JSON.stringify({ prompt: { message: cmd.message, ...(Array.isArray(cmd.images) ? { images: cmd.images } : {}) } }) + "\n",
          );
        } catch {}
      }
      if (extensionCommand(String(cmd.message ?? ""))) {
        send({ type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
        return;
      }
      send({ type: "response", command: "prompt", success: true });
      if (mode === "omp-start-fail") {
        const error = "System prompt changed repeatedly during before_agent_start; original input was not delivered.";
        send({ type: "response", command: "prompt", success: false, error });
        send({ type: "prompt_result", agentInvoked: false, status: "error", error: { message: error, retryable: false }, sessionSettled: true });
        return;
      }
      if (streamScript(String(cmd.message ?? ""))) streamScriptTurn(streamScript(String(cmd.message ?? ""))!);
      else if (mode === "tooluse") streamToolTurn();
      else if (mode === "priced") streamPricedTurn();
      else if (mode === "priced-stop") startPricedToolTurn();
      else if (mode === "permission") streamPermissionTurn();
      else if (mode === "question-select") streamQuestionSelectTurn();
      else if (mode === "question-input") streamQuestionInputTurn();
      else if (mode === "interleave") streamInterleaveTurn();
      else if (mode === "turn-error") streamErrorTurn();
      else if (mode === "compaction") streamCompactionTurn();
      else if (mode === "compaction-recovery") streamCompactionRecoveryTurn();
      else if (mode === "compaction-recovery-upstream") streamCompactionRecoveryUpstreamTurn();
      else if (mode === "omp-chunk") streamChunkedTurn();
      else streamTurn();
      return;
    case "steer": {
      if (process.env.FAKE_PI_DUMP) {
        try {
          appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ steer: { id: cmd.id, message: cmd.message } }) + "\n");
        } catch {}
      }
      const steerAck = (frame: any, success: boolean) =>
        send({
          type: "response",
          command: "steer",
          ...(frame.id !== undefined ? { id: frame.id } : {}),
          ...(success ? { success: true } : { success: false, error: "fake pi: nothing to steer" }),
        });
      if (process.env.FAKE_PI_STEER_OUT_OF_ORDER) {
        if (heldSteerFrames.length === 0) {
          heldSteerFrames.push(cmd);
          return;
        }
        steerAck(heldSteerFrames[0], false);
        steerAck(cmd, true);
        heldSteerFrames.length = 0;
        return;
      }
      steerAck(cmd, !process.env.FAKE_PI_STEER_REFUSE);
      return;
    }
    case "extension_ui_response":
      if (process.env.FAKE_PI_DUMP) {
        try {
          appendFileSync(process.env.FAKE_PI_DUMP, JSON.stringify({ uiResponse: cmd }) + "\n");
        } catch {}
      }
      if (cmd.id === "ask-1") finishPermissionTurn();
      else if (cmd.id === "ask-select" || cmd.id === "ask-input") finishPermissionTurn();
      return;
    case "abort":
      scriptRun += 1;
      send({ type: "turn_end", message: { stopReason: "cancelled", usage: { input: 0, output: 0 } }, usage: { input: 0, output: 0 } });
      return;
    default:
      return;
  }
}
