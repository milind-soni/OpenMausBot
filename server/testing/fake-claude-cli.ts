#!/usr/bin/env node
// Fake of the claude CLI's stream-json surface for driver tests. Env knobs:
//   FAKE_CLAUDE_MODE  happy (default) | exit-early | hang | malformed | dead-session (fails on --resume)
//     | stale-session (--resume answers 2.1.295's no-session error result, no init, stays up)
//     | error-result | resume-dies-after-init | stream (partial deltas plus subagent noise)
//     | not-logged-in (2.1.296's frames) | api-error | usage-limit (2.1.295's usage_limit_reached frames)
//   FAKE_CLAUDE_API_ERROR  text for the api-error frame (default: overloaded)
//   FAKE_CLAUDE_API_ERROR_KIND  the api-error frame's `error` (default: unknown); FAKE_CLAUDE_API_ERROR_STATUS its result's
//     api_error_status; FAKE_CLAUDE_NO_TERMINAL_REASON=1: the result has no terminal_reason, only stop_reason "stop_sequence"
//   FAKE_CLAUDE_RATE_LIMIT  JSON rate_limit_info reported in a `rate_limit_event` after init
//   FAKE_CLAUDE_LIMITED_FILE  path: while it exists, every turn plays usage-limit with the file's JSON rate_limit_info
//   FAKE_CLAUDE_MCP_FAILED  comma list of MCP servers init reports as failed (`mcp_servers`)
//   FAKE_CLAUDE_MODELS  JSON array of ModelInfo rows init answers in `models` (default: [])
//   FAKE_CLAUDE_ANSWER_MODEL  the `model` of its assistant frames, as when the CLI answers with another model than asked
//   FAKE_CLAUDE_RELEASE  with hang: the turn ends normally once this file exists; a scripted call's `hold` ends then too
//   FAKE_CLAUDE_DUMP  path for the latest turn's {argv, env, cwd, prompt, systemPrompt, mcpConfig, askSocket}
//     askSocket: a socket a test asks permissions through, as Claude does mid-turn: write {t:"ask", id, tool, input}
//     lines; each goes to the host as a can_use_tool request with `id` as the tool call's id, and its answer comes
//     back as {t: "answer", id, behavior, message?, updatedInput?, updatedPermissions?}; tool "ask_user" calls the
//     question tool instead and answers {t: "answer", id, ok, content}
//   FAKE_CLAUDE_ELICIT  JSON request body: a "hang" turn (or a failing FAKE_CLAUDE_TRANSIENTS launch) first asks it
//     as control_request "elicit-1"
//   FAKE_CLAUDE_CONTEXT_USAGE  JSON answered to a get_context_usage control_request; unset, the request is refused as
//     unsupported, like any other control_request
//   FAKE_CLAUDE_PLAN_USAGE  JSON answered to a get_usage control_request (the plan's usage windows); "exit": the CLI dies on
//     it; unset, refused as unsupported
//   FAKE_CLAUDE_PLAN_USAGE_LOG  each get_usage request is appended to this file, with the environment's ANTHROPIC_API_KEY
//   FAKE_CLAUDE_CONTEXT_USAGE_LATE  1: the first get_context_usage is answered only when the next control_request arrives
//   FAKE_CLAUDE_CONTROL_LOG  JSON-lines file every control_response the host writes is appended to
//   FAKE_CLAUDE_MCP_RECONNECT  JSON-lines file: an mcp_reconnect control_request is appended to it and answered with
//     success, as Claude Code 2.1.321 answers once the server is connected again; "refuse" answers it as a failure
//   FAKE_CLAUDE_LAUNCHES  JSON-lines file every stream-json process appends its {pid, argv} to as it starts
//   FAKE_CLAUDE_STARTUP_MS  ms a stream-json process takes to start up before it reads its input, as the real CLI takes
//     seconds to load and connect its MCP servers
//   FAKE_CLAUDE_CONNECTS_MCP  1: a stream-json process connects every --mcp-config command server (initialize, tools/list)
//     before it reads its input, as the real CLI waits for the slowest
//   FAKE_CLAUDE_EXIT_AFTER_TURN  1: exit once the turn is answered, so later turns relaunch with --resume
//   FAKE_CLAUDE_SIGNED_OUT_FILE  path: while it exists, every turn answers as not-logged-in (a sign-in that lapses and comes back)
//   FAKE_CLAUDE_AUTH_AFTER_TURN  1: from the second turn, answer as not-logged-in; FAKE_CLAUDE_AUTH_AFTER_WORK  1: not-logged-in
//     calls a tool first
//   FAKE_CLAUDE_GONE_AFTER_TURN  path: after the turn stop reading stdin, write <path>.closed, exit once <path> exists
//   FAKE_CLAUDE_TEXT_FILE  path of the one-shot text reply; missing or exactly __FAIL__ fails the call
//   FAKE_CLAUDE_TEXT_ROUTES  path of {"marker": "reply"}: the first marker a one-shot prompt contains picks the reply
//   FAKE_CLAUDE_CACHE_READ_TOKENS  cache_read_input_tokens per model call (default 2)
//   FAKE_CLAUDE_PING_DUMP  path for a keep-warm ping's {argv, env, prompt, mcpConfig, settings, systemPrompt}
//   FAKE_CLAUDE_PING_USAGE  JSON usage for a keep-warm ping's result (default: warm read 150000, write 40)
//   FAKE_CLAUDE_STARTS_MCP  comma list of --mcp-config command servers a fork (`--fork-session`) starts as it launches,
//     before it answers and whatever its hooks say, as Claude Code 2.1.321 starts every listed one; each runs to its exit
//   FAKE_CLAUDE_PING_RESULT  raw json result for a keep-warm ping
//   FAKE_CLAUDE_TEXT_DUMP  FAKE_CLAUDE_DUMP for one-shot text runs
//   FAKE_CLAUDE_TEXT_LOG  JSON-lines file every one-shot prompt is appended to
//   FAKE_CLAUDE_TEXT_HANG  set: the one-shot text mode never replies
//   FAKE_CLAUDE_TEXT_SESSION  path of {"system": "marker", "routes": {"marker": "reply"}}: a tool-free launch whose own
//     system prompt holds `system` is a warm text conversation. It answers every prompt, streamed a line at a time, by
//     the first route marker the prompt contains, and stays up; each prompt goes to FAKE_CLAUDE_TEXT_LOG with its pid
//   FAKE_CLAUDE_TEXT_RESULT  raw --output-format json one-shot response
//   FAKE_CLAUDE_CHECK_LOG  JSON-lines file every connection check is appended to (checks touch no other knob)
//   FAKE_CLAUDE_CHECK  fail | hang: how the connection check answers (default OK)
//   FAKE_CLAUDE_REPLIES  JSON array of replies (string, or string[] for several items) used in order
//   FAKE_CLAUDE_REPLY_STATE  counter file keeping FAKE_CLAUDE_REPLIES in order across processes
//   FAKE_CLAUDE_MARKERS_LATEST  1: reply and tool-call markers match only the prompt after its history block
//   FAKE_CLAUDE_TOOL_CALLS  JSON [{name, input?, ok?, hold?, release?}] each turn calls before its reply (unset: one Bash call). A call
//     with `hold` keeps running until its `release` file (default FAKE_CLAUDE_RELEASE) exists, sending a tool_progress every FAKE_CLAUDE_TOOL_PROGRESS_MS
//     (default 30000) as 2.1.306 does; hold "busy" | "idle" | "network" also keeps a stand-in child process that burns CPU,
//     sleeps, or holds a loopback TCP connection, as the call's command would
//   FAKE_CLAUDE_TOOL_CALLS_FILE  path of the same JSON, read again each turn (a warm process's turns differ); missing: none, or {"marker": [calls]} picked by the prompt
//   FAKE_STREAM_SCRIPT, FAKE_STREAM_CADENCE  a scripted reply chosen by a marker in the prompt (stream-script.ts)
//   FAKE_CLAUDE_STREAM_CADENCE  "chars:ms" (happy mode): stream each scripted reply as
//     text_delta chunks of `chars` chars every `ms` ms before its assistant message
//   FAKE_CLAUDE_USES_CLOUD_COMPUTER  1: first take one screenshot through the `computer` MCP server
//   FAKE_CLAUDE_CONNECT_APPS  toolkits (gmail,slack): first call COMPOSIO_MANAGE_CONNECTIONS via `composio`
//   FAKE_CLAUDE_HOOKS  1: run the --settings hooks like the CLI (PostToolUse per tool_result, PostToolUseFailure for
//     an ok:false call with its additionalContext echoed into the reply, Stop at the end)
//   FAKE_CLAUDE_HOOKS_AFTER_TURN_MS  with FAKE_CLAUDE_HOOKS: run each `async` hook this many ms after its turn's result,
//     as the CLI does when a hook's start outlasts the model's last reply (unset: async hooks run in place, like the rest)
//   FAKE_CLAUDE_COMPACT  1: from the second turn, play a compaction (PreCompact, compact_boundary, then SessionStart "compact")
//   FAKE_CLAUDE_TURN_STATE  counter file keeping FAKE_CLAUDE_COMPACT's turn count across respawns
//   FAKE_CLAUDE_CONTEXT_GROWTH  "<start>:<per turn>": a session starts at <start> tokens and each turn's work adds <per turn>,
//     which that turn's model calls report as their prompt; kept per session in FAKE_CLAUDE_CONTEXT_STATE (a folder) across
//     processes; a compaction leaves FAKE_CLAUDE_COMPACTED_TOKENS (default 30000)
//   FAKE_CLAUDE_REJECT_AUTOCOMPACT  a file: --help still lists --autocompact, but a turn given it appends its argv
//     there as a JSON line and exits 1 with "error: unknown option '--autocompact'" (a CLI that changed under a running app)
//   FAKE_CLAUDE_REJECT_GATE  path: that refusal first writes `<path>.waiting`, then waits until <path> exists
//   FAKE_CLAUDE_AUTOCOMPACT_AT  tokens: a turn that starts at or above it compacts first, as Claude Code does at its threshold
//     (PreCompact, FAKE_CLAUDE_COMPACT_MS of nothing, compact_boundary, then SessionStart "compact")
//   FAKE_CLAUDE_COMPACT_MS  how long a compaction takes: that one, or a one-shot `/compact` on a fork
//   FAKE_CLAUDE_COMPACT_DUMP  path: a one-shot `/compact` on a fork (`--resume S --fork-session`) writes its {argv, env, prompt,
//     systemPrompt, mcpConfig, settings} here and answers with a new session; FAKE_CLAUDE_COMPACT_RESULT is its raw answer
//   FAKE_CLAUDE_CONTEXT_TOKENS  latest-prompt size reported in a scripted room-plan reply
//   FAKE_CLAUDE_AUTH  in (default) | out | unsupported | malformed | inherited-api-key: what `auth status` says
//     | api-key: signed in on the CLI's own API key (authMethod "api_key")
//     | file: signed in while <CLAUDE_CONFIG_DIR or ~/.claude>/fake-auth.json exists; `auth login` prints a
//     claude.ai link and writes it from the pasted code (`alice-…` signs in alice@example.com, `bad-…` is refused),
//     `auth logout` removes it
//   FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS  --model values where `--permission-mode auto` runs "default" (2.1.266)
//   FAKE_CLAUDE_STEER_LOG  JSON-lines file every steered line's text is appended to
//   FAKE_CLAUDE_LATE_STEER_GATE  path: a late steer runs as the next native turn (2.1.282), replying once it exists
//   FAKE_CLAUDE_LATE_STEER_INIT_GATE  path: that late turn's `init` also waits for it
//   FAKE_CLAUDE_LATE_STEER_SILENT  1: the late turn prints `init` and nothing else
//   FAKE_CLAUDE_SLOW_FINISH_GATE  path: `slow` replies once it exists; a body of "fail" ends as is_error
//   FAKE_CLAUDE_SLOW_TAIL_TOOL  1: `slow` makes one more tool call right before its reply
//   FAKE_CLAUDE_QUEUED_TURN_COUNT  unset | zero (what 2.1.282 reports for stdin words) | count
//   FAKE_CLAUDE_COST_STATE  dir of each session's running cost, restored on --resume as 2.1.282 does
//   FAKE_CLAUDE_SUBAGENT_MODEL  a native subagent's model: every result also counts its own usage and cost for it
//   FAKE_CLAUDE_ROUTER_PING  1: POST $ANTHROPIC_BASE_URL/v1/messages with the CLI's auth headers before each reply
//   FAKE_CLAUDE_RESUMED_API_ERROR  1: a --resume launch's first turn plays `api-error`
//   FAKE_CLAUDE_EXIT_DELAY_MS  ms to keep running after SIGTERM, like a slow taskkill on Windows
//   FAKE_CLAUDE_PROBE_LOG  path: each snapshot probe appends `<version|help|auth> <pid>`
//   FAKE_CLAUDE_HOLD_VERSION / _HELP / _AUTH  path: that snapshot probe answers only once it exists
//   FAKE_CLAUDE_MODE=slow-write: says it will build the page, then streams a Write of index.html as partial
//     input_json_delta frames (2.1.306 with --include-partial-messages) before its tool_use, runs it and replies.
//     FAKE_CLAUDE_WRITE_BYTES (default 16384) is the file's size, sent 512 bytes every FAKE_CLAUDE_WRITE_STEP_MS
//     (default 100); FAKE_CLAUDE_WRITE_HOLD  path: the call's input stays open once written until it exists
//   FAKE_CLAUDE_HOME_FILES  1: keep the CLI's own files in <CLAUDE_CONFIG_DIR or ~/.claude> as 2.1.294 does: a turn is
//     signed out without .credentials.json's claudeAiOauth.accessToken, refreshes an expired one (a temp file renamed over
//     it, written in place where the rename is refused), appends each prompt to projects/<cwd slug>/<session>.jsonl,
//     and --resume answers "No conversation found" without that file; the dump's signedInAs is the token used
//   FAKE_CLAUDE_RUN_BASH  1: a scripted Bash call without `output` runs its command (sh -c, in the CLI's folder and
//     environment); FAKE_CLAUDE_SHELL_LOG  path: each such call appends {command, output}
// total_cost_usd and modelUsage are running totals (0.01 per result), as the real CLI reports them.
import { splitLaunchNote } from "./launch-note.ts";
const steeredWords = (text: string) => text.replace(/\[OpenMausBot: this is a modification of the task already in progress,[^\]]*\]\n\n/u, "");
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer as createAskServer } from "node:net";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hookMatches, type FakeHookEvent } from "./claude-hook-matcher.ts";
import { afterReplayHistory, runRoomHandoffAgent } from "./room-handoff-agent.ts";
import { playStreamScript, streamScript } from "./stream-script.ts";

const mode = process.env.FAKE_CLAUDE_MODE ?? "happy";
const streamCadence = (() => {
  const raw = process.env.FAKE_CLAUDE_STREAM_CADENCE;
  if (!raw) return null;
  const [chars, ms] = raw.split(":");
  const parsed = { chars: Number(chars), ms: Number(ms) };
  return Number.isSafeInteger(parsed.chars) && parsed.chars > 0 && Number.isSafeInteger(parsed.ms) && parsed.ms >= 0 ? parsed : null;
})();

function startListedMcpServers(): void {
  const names = (process.env.FAKE_CLAUDE_STARTS_MCP ?? "").split(",").filter(Boolean);
  if (!names.length) return;
  let servers: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> = {};
  try { servers = JSON.parse(readFileSync(argAfter("--mcp-config") ?? "", "utf8")).mcpServers ?? {}; } catch {}
  for (const name of names) {
    const server = servers[name];
    if (server?.command) spawnSync(server.command, server.args ?? [], { env: { ...process.env, ...server.env }, input: "", timeout: 10_000 });
  }
}

// Concurrent turns share a capture path: publish whole JSON in one rename.
const writeDumpAtomic = (path: string, contents: string): void => {
  const tmp = `${path}.${process.pid}.tmp`;
  const delays = [5, 10, 20, 40, 80];
  try {
    writeFileSync(tmp, contents);
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, path);
        return;
      } catch (error) {
        // Windows indexers can briefly hold either file open.
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (!["EPERM", "EACCES", "EBUSY"].includes(code) || attempt >= delays.length) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
};

// Follow the spawning server down; on Windows ppid does not change after parent exit.
{
  const spawner = process.ppid;
  const orphanWatch = setInterval(() => {
    if (process.ppid !== spawner) process.exit(0);
    try { process.kill(spawner, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") process.exit(0);
    }
  }, 500);
  orphanWatch.unref();
}
{
  const exitDelay = Number(process.env.FAKE_CLAUDE_EXIT_DELAY_MS);
  if (Number.isFinite(exitDelay) && exitDelay > 0) {
    process.on("SIGTERM", () => { setTimeout(() => process.exit(0), exitDelay); });
  }
}
const scriptedReplies = (() => {
  try {
    const parsed = JSON.parse(process.env.FAKE_CLAUDE_REPLIES ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string | string[] =>
      typeof value === "string" || (Array.isArray(value) && value.every((part) => typeof part === "string"))
    );
  } catch {
    return [];
  }
})();
type ScriptedHold = true | "busy" | "idle" | "network";
type ScriptedToolCall = { name: string; id?: string; input: Record<string, unknown>; ok: boolean; output?: unknown; server?: string; hold?: ScriptedHold; release?: string };
const HOLDS = new Set<unknown>([true, "busy", "idle", "network"]);
const parseToolCalls = (raw: string | undefined): ScriptedToolCall[] | null => {
  if (raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .filter((call): call is { name: string; id?: unknown; input?: unknown; ok?: unknown; output?: unknown; server?: unknown; hold?: unknown; release?: unknown } => typeof call?.name === "string")
      .map((call) => ({
        name: call.name,
        ...(typeof call.id === "string" ? { id: call.id } : {}),
        input: call.input && typeof call.input === "object" && !Array.isArray(call.input) ? call.input as Record<string, unknown> : {},
        ok: call.ok !== false,
        output: call.output,
        ...(typeof call.server === "string" ? { server: call.server } : {}),
        ...(HOLDS.has(call.hold) ? { hold: call.hold as ScriptedHold, ...(typeof call.release === "string" ? { release: call.release } : {}) } : {}),
      }));
  } catch {
    return null;
  }
};
const scriptedToolCallsAtStart = parseToolCalls(process.env.FAKE_CLAUDE_TOOL_CALLS);
/** The file may also hold {"marker": [calls], …}: the first marker the turn's prompt contains picks its calls, so bots
 * sharing one fake engine each play their own part; a prompt with none of them calls nothing. */
const turnToolCalls = (prompt?: string): ScriptedToolCall[] | null => {
  const file = process.env.FAKE_CLAUDE_TOOL_CALLS_FILE;
  if (!file) return scriptedToolCallsAtStart;
  try {
    const raw = readFileSync(file, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const hit = Object.entries(parsed as Record<string, unknown>).find(([marker]) => marker !== "" && (prompt ?? "").includes(marker));
      return hit ? parseToolCalls(JSON.stringify(hit[1])) ?? [] : [];
    }
    return parseToolCalls(raw) ?? [];
  } catch { return []; }
};
let toolUseCount = 0;
let scriptedReplyIndex = 0;
const nextScriptedReply = (): string[] => {
  // A test that wants one long reply puts it in this file for as long as it wants it, read again each turn.
  const replyFile = process.env.FAKE_CLAUDE_REPLY_FILE;
  if (replyFile && existsSync(replyFile)) return [readFileSync(replyFile, "utf8")];
  const stateFile = process.env.FAKE_CLAUDE_REPLY_STATE;
  let index = scriptedReplyIndex;
  if (stateFile) {
    try {
      index = Number(readFileSync(stateFile, "utf8")) || 0;
    } catch {}
    writeFileSync(stateFile, String(index + 1));
  } else {
    scriptedReplyIndex += 1;
  }
  const reply = scriptedReplies[index] ?? "hello from fake claude";
  return Array.isArray(reply) ? reply : [reply];
};

// FAKE_CLAUDE_MARKER_REPLIES: path of {"marker": "reply"}: a prompt whose
// text contains a marker answers with that marker's reply, whatever process
// or replay delivers it. The voice-latency harness routes replies this way
// because the driver replays a user message over several CLI launches.
const markerReplies = (() => {
  const path = process.env.FAKE_CLAUDE_MARKER_REPLIES;
  if (!path) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string");
    return entries.length ? entries : null;
  } catch {
    return null;
  }
})();
/** With FAKE_CLAUDE_MARKERS_LATEST=1, markers match only the newest message of a prompt that carries history or notes
 * ahead of it, so an earlier turn's words never pick this turn's script. */
const markerText = (text: string): string => {
  if (process.env.FAKE_CLAUDE_MARKERS_LATEST !== "1") return text;
  const current = afterReplayHistory(text);
  if (current !== undefined) return current;
  const sent = text.lastIndexOf("Current time when this message was sent:");
  return sent < 0 ? text : text.slice(sent);
};
const replyForPrompt = (prompt: JsonValue): string[] | null => {
  if (!markerReplies) return null;
  const text = markerText(steeredText(prompt));
  const hit = markerReplies.find(([marker]) => marker !== "" && text.includes(marker));
  return hit ? [hit[1]] : null;
};

// The Claude Agent SDK passes most flags as `--flag=value`; commander reads that as `--flag value`, and so does this fake.
const argv = process.argv.slice(2).flatMap((arg) => {
  const at = arg.indexOf("=");
  return arg.startsWith("--") && at > 2 ? [arg.slice(0, at), arg.slice(at + 1)] : [arg];
});
/** `--settings` holds a file path or, from the SDK, the settings JSON itself. */
const readSettingsArg = (value: string | undefined): any => {
  if (!value) return null;
  return value.trimStart().startsWith("{") ? JSON.parse(value) : JSON.parse(readFileSync(value, "utf8"));
};
const settingsHooks: Record<string, Array<{ matcher?: string; hooks?: Array<{ type?: string; command?: string; args?: string[]; timeout?: number; async?: boolean }> }>> = (() => {
  if (process.env.FAKE_CLAUDE_HOOKS !== "1") return {};
  const i = argv.indexOf("--settings");
  if (i === -1) return {};
  try {
    const parsed = readSettingsArg(argv[i + 1]);
    return parsed && typeof parsed.hooks === "object" ? parsed.hooks : {};
  } catch {
    return {};
  }
})();
const hooksAfterTurnMs = Number(process.env.FAKE_CLAUDE_HOOKS_AFTER_TURN_MS);
const hooksAfterTurn: Array<() => Promise<unknown>> = [];
let hookBatchesWaiting = 0;
const runHooksAfterTurn = () => {
  const due = hooksAfterTurn.splice(0);
  if (!due.length) return;
  hookBatchesWaiting += 1;
  setTimeout(() => {
    void Promise.all(due.map((run) => run())).then(() => {
      hookBatchesWaiting -= 1;
      finishIfDone();
    });
  }, hooksAfterTurnMs);
};
function runHooks(event: FakeHookEvent, payload: Record<string, unknown>): string {
  let stdout = "";
  for (const entry of settingsHooks[event] ?? []) {
    if (!hookMatches(event, entry.matcher, payload)) continue;
    for (const hook of entry.hooks ?? []) {
      if (hook.type !== "command" || !hook.command) continue;
      // Like Claude Code: a hook with `args` starts `command` itself; otherwise `command` is a shell line.
      const input = JSON.stringify({ hook_event_name: event, session_id: "fake-session", cwd: process.cwd(), ...payload });
      const options = { shell: !hook.args, env: process.env, timeout: ((hook.timeout ?? 5) + 1) * 1000 };
      if (hook.async && hooksAfterTurnMs >= 0) {
        hooksAfterTurn.push(() => new Promise((settled) => {
          const child = spawn(hook.command!, hook.args ?? [], { ...options, stdio: ["pipe", "ignore", "ignore"] });
          child.on("error", settled).on("close", settled);
          child.stdin!.on("error", () => {}).end(input);
        }));
      } else stdout += spawnSync(hook.command, hook.args ?? [], { ...options, input, stdio: ["pipe", "pipe", "pipe"], encoding: "utf8" }).stdout ?? "";
    }
  }
  return stdout;
}
let turnsPlayed = 0;
let resumedErrorPlayed = false;
const argAfter = (flag: string): string | null => {
  const i = argv.indexOf(flag);
  return i === -1 ? null : (argv[i + 1] ?? null);
};

const answerModel = process.env.FAKE_CLAUDE_ANSWER_MODEL;
/** Every `result` carries what Claude Code 2.1.321 always sends with one (the SDK reads `errors` of an error subtype). */
const fullResult = (obj: any) => obj.type !== "result" ? obj : {
  subtype: "success", duration_ms: 1, duration_api_ms: 1, num_turns: 1, permission_denials: [], ...obj,
  ...(obj.subtype && obj.subtype !== "success" && !Array.isArray(obj.errors) ? { errors: [] } : {}),
};
const out = (obj: any) => process.stdout.write(JSON.stringify(answerModel && obj.type === "assistant" && !obj.message?.model ? { ...obj, message: { ...obj.message, model: answerModel } } : fullResult(obj)) + "\n");

const extraFrames = (phase: "before" | "after") => {
  const path = process.env.FAKE_CLAUDE_EXTRA_FRAMES;
  if (path) for (const frame of JSON.parse(readFileSync(path, "utf8"))[phase] ?? []) out(frame);
};

// The Claude Agent SDK's side of the stream-json control protocol, as Claude Code 2.1.321 answers it: `initialize` first
// (system prompt, the SDK's in-process MCP servers), `mcp_set_servers`, `interrupt`; and the CLI's own requests to the
// SDK: `can_use_tool` for a permission, `mcp_message` for a tool of an in-process server.
const sdkState = {
  appendSystemPrompt: null as string | null,
  systemPrompt: null as string | null,
  snapshot: undefined as boolean | undefined,
  sdkServers: [] as string[],
  servers: null as Record<string, any> | null,
};
const pendingControl = new Map<string, (response: any) => void>();
let controlCount = 0;
const controlRequest = (request: Record<string, unknown>): Promise<any> => new Promise((resolve) => {
  const id = `fake-${process.pid}-${++controlCount}`;
  pendingControl.set(id, resolve);
  out({ type: "control_request", request_id: id, request });
});
/** A tool of an in-process SDK server, through the SDK. */
const sdkMcpCall = async (server: string, name: string, input: Record<string, unknown>): Promise<{ ok: boolean; content: unknown }> => {
  const send = async (id: number, method: string, params: unknown) => {
    const answer = await controlRequest({ subtype: "mcp_message", server_name: server, message: { jsonrpc: "2.0", id, method, params } });
    return answer?.response?.mcp_response ?? answer?.response?.response?.mcp_response ?? null;
  };
  await send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } });
  const reply = await send(2, "tools/call", { name, arguments: input });
  return { ok: !reply?.error && !reply?.result?.isError, content: reply?.result?.content ?? reply?.error?.message ?? "" };
};
const usesStdioPermissions = () => argAfter("--permission-prompt-tool") === "stdio";
/** The SDK's answer to a `can_use_tool` request: {behavior, updatedInput?, message?}. */
const askPermission = async ({ tool, ...ask }: { tool_name?: string; tool?: string; input: Record<string, unknown>; permission_suggestions?: unknown }) => {
  const answer = await controlRequest({ subtype: "can_use_tool", tool_use_id: `toolu_fake_${process.pid}_${++controlCount}`, tool_name: ask.tool_name ?? tool, ...ask });
  return answer?.response?.response ?? answer?.response ?? {};
};
/** The test's ask socket (FAKE_CLAUDE_DUMP's askSocket): a long-lived process only, opened as it starts. */
const askSocket: string | null = (() => {
  if (!process.env.FAKE_CLAUDE_DUMP || argv.includes("--fork-session") || argv.includes("--no-session-persistence")) return null;
  const path = process.platform === "win32" ? `\\\\.\\pipe\\fake-claude-ask-${process.pid}` : `/tmp/fake-claude-ask-${process.pid}.sock`; // short: a socket path has a length limit
  try { rmSync(path, { force: true }); } catch {}
  const server = createAskServer((socket) => {
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let ask: { id?: string; tool?: string; input?: Record<string, unknown> };
        try { ask = JSON.parse(line); } catch { continue; }
        const send = (reply: Record<string, unknown>) => { if (!socket.destroyed) socket.write(`${JSON.stringify({ t: "answer", id: ask.id, ...reply })}\n`); };
        // OpenMausBot's own question tool is a tool call of its in-process server; anything else is a permission.
        if (ask.tool === "ask_user") { void sdkMcpCall("ogb", "ask_user", ask.input ?? {}).then(send); continue; }
        // Claude Code offers to remember an allow for the tool; "Always" hands it back as updatedPermissions.
        const suggestions = [{ type: "addRules", rules: [{ toolName: ask.tool }], behavior: "allow", destination: "session" }];
        void controlRequest({ subtype: "can_use_tool", tool_use_id: ask.id, tool_name: ask.tool, input: ask.input ?? {}, permission_suggestions: suggestions })
          .then((answer) => send(answer?.response?.response ?? answer?.response ?? {}));
      }
    });
  });
  server.on("error", () => {});
  server.listen(path);
  server.unref();
  process.on("exit", () => { try { rmSync(path, { force: true }); } catch {} });
  return path;
})();
/** A held tool call's stand-in processes: an `interrupt` stops them, as Claude Code stops a running tool. */
const standIns = new Set<ChildProcess>();
/** Timers a turn starts: an `interrupt` clears them, so an interrupted turn sends nothing more. */
const turnTimers = new Set<ReturnType<typeof setTimeout>>();
{
  const realSetTimeout = globalThis.setTimeout, realSetInterval = globalThis.setInterval;
  globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...rest: any[]) => {
    const timer = realSetTimeout((...args: any[]) => { turnTimers.delete(timer); fn(...args); }, ms, ...rest);
    turnTimers.add(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.setInterval = ((fn: (...args: any[]) => void, ms?: number, ...rest: any[]) => {
    const timer = realSetInterval(fn, ms, ...rest);
    turnTimers.add(timer);
    return timer;
  }) as typeof setInterval;
}
const contextGrowth = (() => {
  const [start, perTurn] = (process.env.FAKE_CLAUDE_CONTEXT_GROWTH ?? "").split(":").map(Number);
  return Number.isSafeInteger(start) && start! > 0 ? { start: start!, perTurn: Number.isSafeInteger(perTurn) ? perTurn! : 0 } : null;
})();
const contextFile = (session: string) => process.env.FAKE_CLAUDE_CONTEXT_STATE ? join(process.env.FAKE_CLAUDE_CONTEXT_STATE, `${session.replace(/[^\w.-]/g, "_")}.json`) : null;
const readContext = (session: string): number => {
  const file = contextFile(session);
  try { if (file && existsSync(file)) return Number(JSON.parse(readFileSync(file, "utf8")).tokens) || 0; } catch {}
  return contextGrowth?.start ?? 0;
};
const writeContext = (session: string, tokens: number) => {
  const file = contextFile(session);
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ tokens }));
};
const compactedTokens = () => Number(process.env.FAKE_CLAUDE_COMPACTED_TOKENS) || 30_000;
/** A compaction keeps the CLI busy: nothing reads stdin or writes a frame meanwhile. */
const compactionPause = () => {
  const ms = Number(process.env.FAKE_CLAUDE_COMPACT_MS);
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const probe = argv[0] === "--version" ? "version" : argv[0] === "--help" ? "help" : argv[0] === "auth" && argv[1] === "status" ? "auth" : null;
if (probe) {
  if (process.env.FAKE_CLAUDE_PROBE_LOG) appendFileSync(process.env.FAKE_CLAUDE_PROBE_LOG, `${probe} ${process.pid}\n`);
  const hold = process.env[`FAKE_CLAUDE_HOLD_${probe.toUpperCase()}`];
  while (hold && !existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 20));
}

if (argv[0] === "--version") {
  const delay = Number(process.env.FAKE_CLAUDE_VERSION_DELAY_MS ?? 0);
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  const emptyOnce = process.env.FAKE_CLAUDE_EMPTY_VERSION_ONCE;
  if (emptyOnce && !existsSync(emptyOnce)) {
    writeFileSync(emptyOnce, "");
    process.exit(0);
  }
  // FAKE_CLAUDE_VERSION stands in for an older CLI.
  process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION ?? "2.1.232"} (Claude Code)\n`);
  process.exit(0);
}

if (argv[0] === "--help") {
  // FAKE_CLAUDE_AUTOCOMPACT=0, or a version below 2.1.122, leaves --autocompact out of --help.
  const [maj = 0, min = 0, pat = 0] = (process.env.FAKE_CLAUDE_VERSION ?? "2.1.232").split(".").map(Number);
  const has = process.env.FAKE_CLAUDE_AUTOCOMPACT !== "0" && (maj > 2 || (maj === 2 && (min > 1 || (min === 1 && pat >= 122))));
  process.stdout.write(
    `Usage: claude [options]\n\nOptions:\n  --model <model>  Model\n${has ? "  --autocompact <tokens>  Compaction window\n" : ""}  -h, --help  Display help\n`,
  );
  process.exit(0);
}

if (process.env.FAKE_CLAUDE_REJECT_AUTOCOMPACT && argv.includes("--autocompact")) {
  const gate = process.env.FAKE_CLAUDE_REJECT_GATE;
  if (gate) writeFileSync(`${gate}.waiting`, "");
  while (gate && !existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 20));
  appendFileSync(process.env.FAKE_CLAUDE_REJECT_AUTOCOMPACT, `${JSON.stringify(argv)}\n`);
  process.stderr.write("error: unknown option '--autocompact'\n");
  process.exit(1);
}

if (argv[0] === "update") {
  if (process.env.FAKE_CLAUDE_UPDATE === "fail") {
    process.stderr.write("fake-claude: simulated update failure\n");
    process.exit(1);
  }
  process.stdout.write("Claude Code is up to date.\n");
  process.exit(0);
}

const fakeAuthFile = () => join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || homedir(), ".claude"), "fake-auth.json");

if (argv[0] === "auth" && argv[1] === "login" && process.env.FAKE_CLAUDE_AUTH === "file") {
  process.stdout.write(`Opening browser to sign in…\nBrowser didn't open? Use the url below to sign in (c to copy)\n\nhttps://claude.ai/oauth/authorize?code=true&client_id=fake&state=${process.pid}\n\nPaste code here if prompted > `);
  const code = await new Promise<string>((resolve) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      input += chunk;
      if (input.includes("\n")) resolve(input.split("\n")[0]!.trim());
    });
    process.stdin.on("end", () => resolve(input.trim()));
  });
  if (!code || code.startsWith("bad")) {
    process.stdout.write("\nOAuth error: Invalid code\n", () => process.exit(1));
  } else {
    mkdirSync(join(fakeAuthFile(), ".."), { recursive: true });
    writeFileSync(fakeAuthFile(), JSON.stringify({ email: `${code.split("-")[0]}@example.com` }));
    process.stdout.write("\nLogin successful.\n", () => process.exit(0));
  }
  await new Promise(() => {});
}

if (argv[0] === "auth" && argv[1] === "logout" && process.env.FAKE_CLAUDE_AUTH === "file") {
  rmSync(fakeAuthFile(), { force: true });
  process.stdout.write("Successfully logged out from your Anthropic account.\n", () => process.exit(0));
  await new Promise(() => {});
}

if (argv[0] === "auth" && argv[1] === "status") {
  const auth = process.env.FAKE_CLAUDE_AUTH ?? "in";
  if (auth === "file") {
    let email: string | undefined;
    try { email = (JSON.parse(readFileSync(fakeAuthFile(), "utf8")) as { email?: string }).email; } catch {}
    process.stdout.write(
      JSON.stringify(email ? { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email } : { loggedIn: false, authMethod: "none", apiProvider: "firstParty" }) + "\n",
      () => process.exit(email ? 0 : 1),
    );
    await new Promise(() => {});
  }
  if (auth === "unsupported") {
    process.stderr.write("error: unknown command 'auth'\n");
    process.exit(1);
  }
  if (auth === "malformed") {
    process.stdout.write("not json\n");
    process.exit(0);
  }
  const loggedIn = auth === "in" || auth === "api-key" || (auth === "inherited-api-key" && Boolean(process.env.ANTHROPIC_API_KEY));
  process.stdout.write(
    JSON.stringify({ loggedIn, authMethod: !loggedIn ? "none" : auth === "api-key" ? "api_key" : "claude.ai", apiProvider: "firstParty" }) + "\n",
    () => process.exit(auth === "out" ? 1 : 0),
  );
}

/** A one-shot query (a background call, a keep-warm ping, a warm summary): its one prompt is answered with one `result`,
 * then the process exits. */
const oneShotRun = argv.includes("--fork-session") || argv.includes("--no-session-persistence")
  || /"disableAllHooks":true/.test(argAfter("--settings") ?? "");
const finalResult = (frame: unknown, code: number): Promise<never> => {
  process.stdout.write(`${JSON.stringify(fullResult(frame))}\n`, () => process.exit(code));
  return new Promise<never>(() => setInterval(() => {}, 1 << 30));
};
async function playOneShot(prompt: string): Promise<void> {
  if (argv.includes("--fork-session")) startListedMcpServers();
  if (argv.includes("--fork-session") && prompt.trimStart().startsWith("/compact")) {
    const file = (flag: string) => {
      if (flag === "--append-system-prompt-file") return sdkState.appendSystemPrompt;
      const value = argAfter(flag);
      if (!value) return null;
      if (value.trimStart().startsWith("{")) return value;
      try { return readFileSync(value, "utf8"); } catch { return null; }
    };
    if (process.env.FAKE_CLAUDE_COMPACT_DUMP) {
      writeDumpAtomic(process.env.FAKE_CLAUDE_COMPACT_DUMP, JSON.stringify({
        pid: process.pid, argv, env: process.env, prompt, cwd: process.cwd(), mcpConfig: JSON.parse(file("--mcp-config") ?? "null"),
        settings: JSON.parse(file("--settings") ?? "null"), systemPrompt: file("--append-system-prompt-file"),
        hookEnv: Object.keys(process.env).filter((key) => key.startsWith("OMB_HOOK_")),
      }, null, 2));
    }
    compactionPause();
    const parent = argAfter("--resume") ?? "fake-session";
    const forked = argv.includes("--no-session-persistence") ? parent : `fork-${process.pid}-${Date.now()}`;
    const read = readContext(parent);
    writeContext(forked, compactedTokens());
    const forkModel = argAfter("--model") ?? "claude-fake";
    await finalResult(process.env.FAKE_CLAUDE_COMPACT_RESULT ? JSON.parse(process.env.FAKE_CLAUDE_COMPACT_RESULT) : {
      type: "result", subtype: "success", is_error: false, result: "", session_id: forked,
      usage: { input_tokens: 4, cache_read_input_tokens: read, cache_creation_input_tokens: 40, output_tokens: 2400 },
      total_cost_usd: 0.2, modelUsage: { [forkModel]: { inputTokens: 4, cacheReadInputTokens: read, cacheCreationInputTokens: 40, outputTokens: 2400, costUSD: 0.2 } },
    }, 0);
  }
  if (argv.includes("--fork-session")) {
    const read = (flag: string) => {
      if (flag === "--append-system-prompt-file") return sdkState.appendSystemPrompt;
      const value = argAfter(flag);
      if (!value) return null;
      if (value.trimStart().startsWith("{")) return value;
      try { return readFileSync(value, "utf8"); } catch { return null; }
    };
    if (process.env.FAKE_CLAUDE_PING_DUMP) {
      writeDumpAtomic(process.env.FAKE_CLAUDE_PING_DUMP, JSON.stringify({
        pid: process.pid, argv, env: process.env, prompt, cwd: process.cwd(),
        mcpConfig: JSON.parse(read("--mcp-config") ?? "null"),
        settings: JSON.parse(read("--settings") ?? "null"),
        systemPrompt: read("--append-system-prompt-file"),
      }, null, 2));
    }
    const pingModel = argAfter("--model") ?? "claude-fake";
    const usage = JSON.parse(process.env.FAKE_CLAUDE_PING_USAGE ?? '{"input_tokens":4,"cache_read_input_tokens":150000,"cache_creation_input_tokens":40,"output_tokens":3}');
    await finalResult(process.env.FAKE_CLAUDE_PING_RESULT ? JSON.parse(process.env.FAKE_CLAUDE_PING_RESULT) : {
      type: "result", is_error: false, result: "warm", session_id: "fake-fork", usage, total_cost_usd: 0.05,
      modelUsage: { [pingModel]: { costUSD: 0.05 } },
    }, 0);
  }
  const replyText = (text: string, code = 0, raw: string | null = process.env.FAKE_CLAUDE_TEXT_RESULT ?? null): Promise<never> => {
    const model = argAfter("--model") ?? "claude-haiku-4-5";
    return finalResult(raw ? JSON.parse(raw) : {
      type: "result", subtype: code === 0 ? "success" : "error_during_execution", is_error: code !== 0, result: text,
      usage: { input_tokens: 10, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 5 },
      total_cost_usd: 0.01,
      modelUsage: { [model]: { inputTokens: 10, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 5, costUSD: 0.01 } },
    }, code);
  };
  // The server's connection check (server/engine-check.ts) stays out of every turn and one-shot capture and knob
  // above, so a test sees only the calls it makes: FAKE_CLAUDE_CHECK_LOG records it, FAKE_CLAUDE_CHECK fail | hang scripts it,
  // and FAKE_CLAUDE_SIGNED_OUT_FILE refuses it as signed out while that file exists.
  if (prompt.startsWith("This is a connection check.")) {
    if (process.env.FAKE_CLAUDE_CHECK_LOG) appendFileSync(process.env.FAKE_CLAUDE_CHECK_LOG, `${JSON.stringify({ prompt })}\n`);
    if (process.env.FAKE_CLAUDE_CHECK === "hang") await new Promise(() => setInterval(() => {}, 1 << 30));
    if (process.env.FAKE_CLAUDE_CHECK === "fail") {
      process.stderr.write("fake connection check failed\n");
      await replyText("fake connection check failed", 1, null);
    }
    if (process.env.FAKE_CLAUDE_SIGNED_OUT_FILE && existsSync(process.env.FAKE_CLAUDE_SIGNED_OUT_FILE)) {
      await replyText("Not logged in \u00b7 Please run /login", 1, null);
    }
    await replyText("OK", 0, null);
  }
  // Every new bot asks for its setup card's answers (server/setup-suggestions.ts), so that call stays out of the captures
  // below too: FAKE_CLAUDE_SETUP_DUMP records it, FAKE_CLAUDE_SETUP_FILE holds its reply, and without one it fails at once.
  // FAKE_CLAUDE_SETUP_DELAY_MS holds the reply back, so a recipe can see the card while it waits.
  if (prompt.startsWith("You write the answer options for the first message of a new bot")) {
    if (process.env.FAKE_CLAUDE_SETUP_DUMP) writeDumpAtomic(process.env.FAKE_CLAUDE_SETUP_DUMP, JSON.stringify({ argv, env: process.env, prompt }, null, 2));
    const delay = Number(process.env.FAKE_CLAUDE_SETUP_DELAY_MS);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const file = process.env.FAKE_CLAUDE_SETUP_FILE;
    if (file && existsSync(file)) await replyText(readFileSync(file, "utf8"));
    process.stderr.write("fake setup answers failed\n");
    process.exit(1);
  }
  // Every new thread asks its engine for a title (server/thread-title-generate.ts), so that call stays out of the captures
  // below unless a test answers it: by FAKE_CLAUDE_TEXT_FILE or a FAKE_CLAUDE_TEXT_ROUTES marker. Otherwise it fails at
  // once and the thread keeps its first-message title. Answered, it still never overwrites the turn dump.
  const titleCall = prompt.includes("Reply with only a short title");
  const routes = process.env.FAKE_CLAUDE_TEXT_ROUTES;
  const routed = () => {
    try { return Object.keys(JSON.parse(readFileSync(routes!, "utf8"))).some((marker) => prompt.includes(marker)); } catch { return false; }
  };
  if (titleCall && !process.env.FAKE_CLAUDE_TEXT_FILE && !(routes && routed())) {
    process.stderr.write("fake title failed\n");
    process.exit(1);
  }
  // Background one-shots never overwrite the shared turn dump; FAKE_CLAUDE_TEXT_DUMP records them.
  const feedbackCall = prompt.startsWith("Classify the intent of the latest human turn in this conversation");
  const upkeepCall = titleCall || feedbackCall || /You are the (?:CAPTURE|TIDY|ORGANIZE) step of a memory system|You are the SKILL REVIEW step/.test(prompt);
  const oneShotDump = process.env.FAKE_CLAUDE_TEXT_DUMP ?? (upkeepCall ? undefined : process.env.FAKE_CLAUDE_DUMP);
  if (oneShotDump) {
    writeDumpAtomic(
      oneShotDump,
      JSON.stringify({ pid: process.pid, argv, env: process.env, prompt, cwd: process.cwd(), mcpConfig: null }, null, 2),
    );
  }
  if (process.env.FAKE_CLAUDE_TEXT_LOG) appendFileSync(process.env.FAKE_CLAUDE_TEXT_LOG, `${JSON.stringify({ prompt })}\n`);
  if (process.env.FAKE_CLAUDE_TEXT_HANG) {
    // An unsettled top-level await is fatal in Node; a repeating timer keeps the loop alive.
    await new Promise(() => setInterval(() => {}, 1 << 30));
  }
  if (process.env.FAKE_CLAUDE_TEXT_ROUTES && existsSync(process.env.FAKE_CLAUDE_TEXT_ROUTES)) {
    try {
      const routes = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_TEXT_ROUTES, "utf8")) as Record<string, string>;
      const hit = Object.entries(routes).find(([marker]) => prompt.includes(marker));
      if (hit) {
        await replyText(hit[1]);
      }
    } catch {}
  }
  if (process.env.FAKE_CLAUDE_TEXT_FILE) {
    const file = process.env.FAKE_CLAUDE_TEXT_FILE;
    const reply = existsSync(file) ? readFileSync(file, "utf8") : "__FAIL__";
    if (reply.trim() === "__FAIL__") {
      process.stderr.write("fake one-shot text failed\n");
      await replyText("fake one-shot text failed", 1);
    }
    await replyText(reply);
  }
  if (feedbackCall) await replyText(JSON.stringify({ kind: "ordinary", preference: "" }));
  await replyText("fake generated text\n");
}

// Like the real CLI under --input-format stream-json: each stdin message starts a turn, and one
// sent mid-turn is folded into it.
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const sessionId = argAfter("--resume") ?? argAfter("--session-id") ?? "fake-session";
const model = argAfter("--model") ?? "claude-fake";
const requestedPermissionMode = argAfter("--permission-mode") ?? "default";
const autoUnavailableFor = (process.env.FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS ?? "").split(",").filter(Boolean);
const permissionMode =
  requestedPermissionMode === "auto" && autoUnavailableFor.includes(model) ? "default" : requestedPermissionMode;
// FAKE_CLAUDE_KEEP_BASH=1 plays a CLI that keeps Bash whatever --tools said.
const mcpStatus = () => process.env.FAKE_CLAUDE_MCP_FAILED
  ? { mcp_servers: process.env.FAKE_CLAUDE_MCP_FAILED.split(",").map((name) => ({ name, status: "failed" })) }
  : {};
const toolsFlag = argAfter("--tools");
const tools = [...new Set([...(toolsFlag ? toolsFlag.split(",") : ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "WebFetch", "WebSearch"]),
  ...(process.env.FAKE_CLAUDE_KEEP_BASH === "1" ? ["Bash"] : [])])];
let launchFiles: Record<string, unknown> | null = null;
let turnRunning = false;
/** Counts the interrupts that ended a running turn: work a turn began before one (a scripted room agent's next step,
 * started after the interrupt cleared the timers it had) never speaks for it, as Claude Code stops the turn outright. */
let interrupts = 0;
let lateContextAnswer: object | true | null = null;
let steered: string[] = [];
let steeredMessages: JsonValue[] = [];
const replayUserMessages = argv.includes("--replay-user-messages");
let replayCount = 0;
const replay = (sent: JsonValue) => {
  if (!replayUserMessages) return;
  const message = (sent ?? {}) as { uuid?: unknown; message?: unknown };
  const uuid = typeof message.uuid === "string" ? message.uuid : `fake-replay-${process.pid}-${++replayCount}`;
  out({ type: "user", message: message.message ?? null, uuid, session_id: sessionId, parent_tool_use_id: null, isReplay: true });
};
const replaySteered = () => {
  for (const message of steeredMessages.splice(0)) replay(message);
};
const lateSteers: JsonValue[] = [];
let lateContinuation = false;
let lateTurnWaiting = false;
type FakeModelUsage = { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; costUSD: number };
const costStateFile = process.env.FAKE_CLAUDE_COST_STATE ? join(process.env.FAKE_CLAUDE_COST_STATE, `${sessionId}.json`) : null;
const runningCost: { total: number; modelUsage: Record<string, FakeModelUsage> } = (() => {
  if (costStateFile && argv.includes("--resume")) {
    try {
      return JSON.parse(readFileSync(costStateFile, "utf8"));
    } catch {}
  }
  return { total: 0, modelUsage: {} };
})();
let stdinEnded = false;
let steerGateArmed = false;

// FAKE_CLAUDE_STEER_GATE: stop reading stdin after the first prompt until this file exists, so a
// large second write leaves adapter.steer() pending while the first turn settles.
const armSteerGate = () => {
  const gate = process.env.FAKE_CLAUDE_STEER_GATE;
  if (!gate || steerGateArmed) return;
  steerGateArmed = true;
  process.stdin.pause();
  const poll = setInterval(() => {
    if (!existsSync(gate)) return;
    clearInterval(poll);
    process.stdin.resume();
  }, 10);
};

const promptText = (raw: JsonValue): string => {
  const prompt = splitLaunchNote(raw).prompt;
  const m = prompt && typeof prompt === "object" && !Array.isArray(prompt) ? (prompt as { message?: { content?: unknown } }).message : undefined;
  return typeof m?.content === "string" ? m.content : "";
};
const steeredText = (prompt: JsonValue): string => {
  const m = prompt && typeof prompt === "object" && !Array.isArray(prompt) ? (prompt as { message?: { content?: unknown } }).message : undefined;
  if (!Array.isArray(m?.content)) return promptText(prompt);
  return m.content
    .map((block: { type?: unknown; text?: unknown }) => block?.type === "image" ? "[image]" : typeof block?.text === "string" ? block.text.trim() : "")
    .filter(Boolean)
    .join(" ");
};

const startLateTurn = (): boolean => {
  if (lateTurnWaiting) return true;
  const late = lateSteers[0];
  if (late === undefined) return false;
  const initGate = process.env.FAKE_CLAUDE_LATE_STEER_INIT_GATE;
  if (initGate && !existsSync(initGate)) {
    lateTurnWaiting = true;
    const poll = setInterval(() => {
      if (!existsSync(initGate)) return;
      clearInterval(poll);
      lateTurnWaiting = false;
      finishIfDone();
    }, 10);
    return true;
  }
  lateSteers.shift();
  playTurn(late, true);
  return true;
};

const finishIfDone = () => {
  // A one-shot answers and exits on its own, even after stdin closes.
  if (turnRunning || oneShotStarted) return;
  runHooksAfterTurn();
  if (startLateTurn()) return;
  if (hookBatchesWaiting > 0) return;
  if (stdinEnded) process.exit(0);
  if (process.env.FAKE_CLAUDE_EXIT_AFTER_TURN === "1") process.stdout.write("", () => process.exit(0));
  const gone = process.env.FAKE_CLAUDE_GONE_AFTER_TURN;
  if (gone) process.stdout.write("", () => {
    // Node keeps fd 0 open through stdin.destroy().
    process.stdin.pause();
    closeSync(0);
    writeFileSync(`${gone}.closed`, "closed");
    setInterval(() => { if (existsSync(gone)) process.exit(0); }, 10);
  });
};

const finishTurn = () => {
  runHooks("Stop", { stop_hook_active: false });
  out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.01, usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 } });
  turnRunning = false;
  finishIfDone();
};

let launchSettings: { settings: unknown; settingsMode: number | null; mcpFile: unknown } | null = null;
/** What this process was started with: the system prompt and in-process servers from `initialize`, the MCP servers the
 * SDK set, and the settings from argv (read once: the harness removes its file after the turn). */
const readLaunchFiles = (): Record<string, unknown> => {
  if (!launchSettings) {
    const settingsArg = argAfter("--settings");
    const fromFile = settingsArg !== null && !settingsArg.trimStart().startsWith("{");
    let mcpFile: unknown = null;
    try { mcpFile = JSON.parse(readFileSync(argAfter("--mcp-config") ?? "", "utf8")); } catch {}
    launchSettings = { settings: readSettingsArg(settingsArg ?? undefined), settingsMode: fromFile ? statSync(settingsArg!).mode & 0o777 : null, mcpFile };
  }
  return {
    systemPrompt: sdkState.appendSystemPrompt,
    mcpConfig: launchSettings.mcpFile ?? (sdkState.servers ? { mcpServers: sdkState.servers } : null),
    settings: launchSettings.settings, settingsMode: launchSettings.settingsMode,
    sdkMcpServers: sdkState.sdkServers,
    systemPromptSnapshot: sdkState.snapshot ?? null,
  };
};

/** The scripted room agent reads its launch from argv files, as Claude Code started with them would: this process's system
 * prompt (from the SDK's `initialize`) is written to a private file for it. */
let roomFiles: string[] | null = null;
const roomArgv = (): string[] => {
  if (!roomFiles) {
    const dir = mkdtempSync(join(tmpdir(), "fake-claude-room-"));
    const system = join(dir, "system.txt");
    writeFileSync(system, sdkState.appendSystemPrompt ?? "");
    process.on("exit", () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
    roomFiles = ["--append-system-prompt-file", system, ...(sdkState.snapshot === false ? ["--system-prompt-snapshot", "off"] : [])];
  }
  return [...argv, ...roomFiles];
};

const useCloudComputer = () => {
  launchFiles = readLaunchFiles();
  const server = (launchFiles.mcpConfig as { mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> } | null)
    ?.mcpServers?.computer;
  if (!server?.command || server.args?.at(-1) !== "computer" || !/harness-mcp-proxy/.test(server.args[0] ?? "")) return;
  const id = `tu-${process.pid}-${++toolUseCount}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "mcp__computer__screenshot", input: {} }] } });
  const ran = spawnSync(server.command, server.args, {
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "screenshot", arguments: {} } })}\n`,
    env: { ...process.env, ...server.env }, encoding: "utf8", timeout: 150_000,
  });
  let reply: { result?: { isError?: boolean; content?: unknown }; error?: { message?: string } } = {};
  try { reply = JSON.parse(ran.stdout.trim().split("\n")[0] ?? ""); } catch { reply = { error: { message: ran.stderr || "no answer" } }; }
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id,
    is_error: Boolean(reply.error || reply.result?.isError), content: reply.result?.content ?? reply.error?.message ?? "" }] } });
};

// The connected-apps bridge exits when its stdin closes, before a reply that needs a harness
// round trip, so stdin stays open until the reply arrives.
const MCP_CALL_PROGRAM = `
const { spawn } = require("node:child_process");
const { command, args, env, request } = JSON.parse(process.argv[1]);
const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (const line of buffer.split("\\n").slice(0, -1)) {
    let reply;
    try { reply = JSON.parse(line); } catch { continue; }
    if (reply.id !== request.id) continue;
    process.stdout.write(JSON.stringify(reply) + "\\n");
    child.kill();
    process.exit(0);
  }
  buffer = buffer.slice(buffer.lastIndexOf("\\n") + 1);
});
child.on("exit", () => process.exit(1));
const initialize = { id: "fake-init", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } } };
for (const frame of [initialize, { method: "notifications/initialized" }, request]) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
`;

// A URL server, as Claude Code reaches one: initialize, list its tools, and call the one asked for, with the headers
// its config gives.
const MCP_HTTP_CALL_PROGRAM = `
const { url, headers, name, input } = JSON.parse(process.argv[1]);
let session;
const send = async (body) => {
  const response = await fetch(url, { method: "POST", body: JSON.stringify(body), headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream", ...headers, ...(session ? { "mcp-session-id": session } : {}) } });
  session = response.headers.get("mcp-session-id") ?? session;
  if (!response.ok) throw new Error("the server answered HTTP " + response.status);
  const text = await response.text();
  if (!text.trim()) return null;
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text);
  return text.split("\\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5))).find((frame) => frame.id !== undefined);
};
(async () => {
  await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } } });
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const names = ((await send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }))?.result?.tools ?? []).map((tool) => tool.name);
  if (!names.includes(name)) return { error: { message: name + " is not one of this server's tools: " + names.join(", ") } };
  return await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: input } });
})().catch((error) => ({ error: { message: String(error.message ?? error) } })).then((reply) => process.stdout.write(JSON.stringify(reply) + "\\n"));
`;

const mcpToolCall = (serverName: string, name: string, input: Record<string, unknown>): { ok: boolean; content: unknown } => {
  launchFiles = readLaunchFiles();
  const server = (launchFiles.mcpConfig as { mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }> } | null)
    ?.mcpServers?.[serverName];
  if (!server?.command && !server?.url) return { ok: false, content: `no ${serverName} MCP server was launched for this turn` };
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } };
  const ran = server.url
    ? spawnSync(process.execPath, ["-e", MCP_HTTP_CALL_PROGRAM, JSON.stringify({ url: server.url, headers: server.headers ?? {}, name, input })], { encoding: "utf8", timeout: 120_000 })
    : spawnSync(process.execPath, ["-e", MCP_CALL_PROGRAM, JSON.stringify({ command: server.command, args: server.args ?? [], env: server.env ?? {}, request })], {
      encoding: "utf8", timeout: 120_000,
    });
  let reply: { result?: { isError?: boolean; content?: unknown }; error?: { message?: string } } = {};
  try { reply = JSON.parse(ran.stdout.trim().split("\n")[0] ?? ""); } catch { reply = { error: { message: ran.stderr || "no answer" } }; }
  return { ok: !reply.error && !reply.result?.isError, content: reply.result?.content ?? reply.error?.message ?? "" };
};

/** A tool of a server the SDK serves in-process goes through the SDK; any other server is started as Claude Code would. */
const isSdkServer = (name: string) => sdkState.sdkServers.includes(name) || sdkState.servers?.[name]?.type === "sdk";
const anyMcpToolCall = (serverName: string, name: string, input: Record<string, unknown>): Promise<{ ok: boolean; content: unknown }> =>
  isSdkServer(serverName) ? sdkMcpCall(serverName, name, input) : Promise.resolve(mcpToolCall(serverName, name, input));

/** COMPOSIO_MANAGE_CONNECTIONS through the launched connected-apps server, if
 * this turn has one: the bridge turns it into a Connect card in the chat. */
const connectApps = (toolkits: string[]) => {
  launchFiles = readLaunchFiles();
  const server = (launchFiles.mcpConfig as { mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> } | null)
    ?.mcpServers?.composio;
  if (!server?.command) return;
  const id = `tu-${process.pid}-${++toolUseCount}`;
  const input = { toolkits };
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "mcp__composio__COMPOSIO_MANAGE_CONNECTIONS", input }] } });
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: input } };
  const ran = spawnSync(process.execPath, ["-e", MCP_CALL_PROGRAM, JSON.stringify({ command: server.command, args: server.args ?? [], env: server.env ?? {}, request })], {
    encoding: "utf8", timeout: 60_000,
  });
  let reply: { result?: { isError?: boolean; content?: unknown }; error?: { message?: string } } = {};
  try { reply = JSON.parse(ran.stdout.trim().split("\n")[0] ?? ""); } catch { reply = { error: { message: ran.stderr || "no answer" } }; }
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id,
    is_error: Boolean(reply.error || reply.result?.isError), content: reply.result?.content ?? reply.error?.message ?? "" }] } });
};

let volatileNote: string | null = null;
/** The volatile half of the instructions a user message carries (prompt-split.ts withVolatileNote), if any. */
const volatileNoteIn = (prompt: JsonValue): string | null => {
  const text = JSON.stringify(prompt);
  const parsed = /<system-reminder>\\nThis part of your instructions (?:changes from turn to turn|changed since this session started)[^:]*:\\n\\n([\s\S]*?)\\n<\/system-reminder>/.exec(text);
  return parsed ? (JSON.parse(`"${parsed[1]}"`) as string) : null;
};

const claudeFolder = () => process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || homedir(), ".claude");
const transcriptFile = () => join(claudeFolder(), "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
/** The access token this turn signs in with, refreshed first when expired; null when signed out. */
const homeSignIn = (): string | null => {
  const file = join(claudeFolder(), ".credentials.json");
  let oauth: { accessToken?: unknown; expiresAt?: unknown; [key: string]: unknown } | undefined;
  try { oauth = JSON.parse(readFileSync(file, "utf8")).claudeAiOauth; } catch { return null; }
  if (!oauth || typeof oauth.accessToken !== "string" || !oauth.accessToken) return null;
  if (typeof oauth.expiresAt !== "number" || oauth.expiresAt > Date.now()) return oauth.accessToken;
  const refreshed = { ...oauth, accessToken: `${oauth.accessToken}+`, expiresAt: Date.now() + 3_600_000 };
  const text = JSON.stringify({ claudeAiOauth: refreshed });
  const temporary = join(dirname(file), `.credentials.json.${process.pid}.tmp`);
  writeFileSync(temporary, text, { mode: 0o600 });
  try {
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    if (!["EXDEV", "EPERM", "EEXIST", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    writeFileSync(file, text);
  }
  return refreshed.accessToken;
};
const runBash = (command: string): { ok: boolean; content: string } => {
  const ran = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", timeout: 30_000 });
  const output = `${ran.stdout ?? ""}${ran.stderr ?? ""}`;
  if (process.env.FAKE_CLAUDE_SHELL_LOG) appendFileSync(process.env.FAKE_CLAUDE_SHELL_LOG, `${JSON.stringify({ command, output })}\n`);
  return { ok: ran.status === 0, content: output };
};

// Each stand-in exits once this CLI is gone, so a killed fixture never leaves one behind.
const ORPHAN_EXIT = "const parent = process.ppid; const orphaned = () => { try { process.kill(parent, 0); return false; } catch { return true; } };";
const STAND_INS: Record<Exclude<ScriptedHold, true>, string> = {
  busy: `${ORPHAN_EXIT} let checked = Date.now(); for (;;) { if (Date.now() - checked > 500) { checked = Date.now(); if (orphaned()) process.exit(0); } }`,
  idle: `${ORPHAN_EXIT} setInterval(() => { if (orphaned()) process.exit(0); }, 500);`,
  network: `${ORPHAN_EXIT} const net = require("node:net"); const server = net.createServer(() => {}).listen(0, "127.0.0.1", () => { net.connect(server.address().port, "127.0.0.1"); }); setInterval(() => { if (orphaned()) process.exit(0); }, 500);`,
};

/** The scripted calls in order, each streamed as 2.1.306 does with --include-partial-messages and each held one running
 * until FAKE_CLAUDE_RELEASE exists. */
const playHeldCalls = (calls: ScriptedToolCall[], usage: object, done: () => void) => {
  const progressMs = Number(process.env.FAKE_CLAUDE_TOOL_PROGRESS_MS) || 30_000;
  const event = (e: unknown) => out({ type: "stream_event", event: e, parent_tool_use_id: null, session_id: "fake-session" });
  const next = (index: number) => {
    const call = calls[index];
    if (!call) return done();
    const id = call.id ?? `tu-${process.pid}-${++toolUseCount}`;
    event({ type: "message_start", message: { id: `msg-${id}`, usage } });
    event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: call.name, input: {} } });
    event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } });
    event({ type: "content_block_stop", index: 0 });
    out({ type: "assistant", message: { id: `msg-${id}`, content: [{ type: "tool_use", id, name: call.name, input: call.input }], usage } });
    event({ type: "message_stop" });
    const answer = () => {
      const reply = call.server ? mcpToolCall(call.server, call.name, call.input) : { ok: call.ok, content: call.output ?? "" };
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !reply.ok, content: reply.content }] } });
      // A model takes a moment to write its next call; back-to-back frames would only test the coalescing.
      setTimeout(() => next(index + 1), 600);
    };
    if (!call.hold) return answer();
    const standIn: ChildProcess | null = call.hold === true ? null : spawn(process.execPath, ["-e", STAND_INS[call.hold]], { stdio: "ignore" });
    if (standIn) standIns.add(standIn);
    const startedAt = Date.now();
    let beats = 0;
    const poll = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= (beats + 1) * progressMs) {
        out({ type: "tool_progress", tool_use_id: `${id}-heartbeat-${beats}`, tool_name: call.name, parent_tool_use_id: id,
          elapsed_time_seconds: Math.round(elapsed / 1000), heartbeat: true });
        beats += 1;
      }
      const release = call.release ?? process.env.FAKE_CLAUDE_RELEASE;
      if (!release || !existsSync(release)) return;
      clearInterval(poll);
      standIn?.kill();
      answer();
    }, 100);
  };
  next(0);
};

/** FAKE_CLAUDE_PERMISSION_ASKS: JSON [{tool_name, input, permission_suggestions?} | {server, tool, input}] a process's first
 * turn asks before it plays: a permission through the SDK's callback (`can_use_tool`, as Claude Code asks for a tool it may not
 * run by itself), or a call of an in-process server's tool (OpenMausBot's `ogb` question tool) through the SDK.
 * FAKE_CLAUDE_PERMISSION_LOG gets each answer as a JSON line. */
let announcedInit = false;
let askedOnce = false;
let elicitCount = 0;
type FakeAsk = { tool_name: string; input: Record<string, unknown>; permission_suggestions?: unknown } | { server: string; tool: string; input: Record<string, unknown> };
const playTurn = (prompt: JsonValue, late = false) => {
  turnTimers.clear();
  let asks: FakeAsk[] = [];
  // Asked on a process's first turn only: a later turn on the same process plays as usual.
  if (!askedOnce) try { asks = JSON.parse(process.env.FAKE_CLAUDE_PERMISSION_ASKS ?? "[]"); } catch {}
  if (late || !asks.length) return playTurnNow(prompt, late);
  askedOnce = true;
  turnRunning = true;
  out({ type: "system", subtype: "init", session_id: sessionId, model, permissionMode, tools, ...mcpStatus() });
  announcedInit = true;
  void (async () => {
    for (const ask of asks) {
      const answer = "server" in ask
        ? await sdkMcpCall(ask.server, ask.tool, ask.input)
        : usesStdioPermissions() ? await askPermission(ask) : { behavior: "allow", updatedInput: ask.input };
      if (process.env.FAKE_CLAUDE_PERMISSION_LOG) appendFileSync(process.env.FAKE_CLAUDE_PERMISSION_LOG, `${JSON.stringify({ tool: "server" in ask ? `mcp__${ask.server}__${ask.tool}` : ask.tool_name, answer })}\n`);
      if (!turnRunning) return;
    }
    playTurnNow(prompt, late);
  })();
};

const playTurnNow = (prompt: JsonValue, late = false) => {
  turnRunning = true;
  lateContinuation = late;
  steered = [];
  steeredMessages = [];
  // FAKE_CLAUDE_PROMPTS: every prompt this process receives, one JSON line each.
  if (process.env.FAKE_CLAUDE_PROMPTS) appendFileSync(process.env.FAKE_CLAUDE_PROMPTS, `${JSON.stringify(prompt)}\n`);
  volatileNote = volatileNoteIn(prompt) ?? volatileNote;
  const homeFiles = process.env.FAKE_CLAUDE_HOME_FILES === "1";
  const signedInAs = homeFiles ? homeSignIn() : undefined;
  if (!late && process.env.FAKE_CLAUDE_DUMP) {
    launchFiles = readLaunchFiles();
    // systemPrompt: what the model is instructed with, the system prompt file plus the
    // volatile half a user message carries (claude.ts keeps the file stable for the cache)
    const systemPrompt = volatileNote && typeof launchFiles.systemPrompt === "string" ? `${launchFiles.systemPrompt}\n\n${volatileNote}` : launchFiles.systemPrompt;
    writeDumpAtomic(
      process.env.FAKE_CLAUDE_DUMP,
      JSON.stringify({ pid: process.pid, argv, env: process.env, cwd: process.cwd(), prompt, ...launchFiles, systemPrompt, systemPromptFile: launchFiles.systemPrompt, askSocket, ...(homeFiles ? { signedInAs } : {}) }, null, 2),
    );
  }

  if (process.env.FAKE_CLAUDE_ROUTER_PING === "1" && process.env.ANTHROPIC_BASE_URL) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (process.env.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`;
    if (process.env.ANTHROPIC_API_KEY) headers["x-api-key"] = process.env.ANTHROPIC_API_KEY;
    spawnSync(process.execPath, [
      "-e",
      "fetch(process.argv[1], { method: 'POST', headers: JSON.parse(process.argv[2]), body: '{}' }).then((r) => r.text(), () => {})",
      `${process.env.ANTHROPIC_BASE_URL.replace(/\/+$/u, "")}/v1/messages`,
      JSON.stringify(headers),
    ], { stdio: "ignore", timeout: 5_000 });
  }

  if (mode === "dead-session" && argv.includes("--resume")) {
    process.stderr.write(`fake-claude: No conversation found with session ID: ${argAfter("--resume")}\n`);
    process.exit(1);
  }
  if (homeFiles && !late) {
    if (argv.includes("--resume") && turnsPlayed === 0 && !existsSync(transcriptFile())) {
      out({
        type: "result", subtype: "error_during_execution", duration_ms: 0, is_error: true, num_turns: 0, stop_reason: null,
        session_id: sessionId, total_cost_usd: 0, errors: [`No conversation found with session ID: ${sessionId}`],
      });
      turnRunning = false;
      finishIfDone();
      return;
    }
    mkdirSync(dirname(transcriptFile()), { recursive: true });
    appendFileSync(transcriptFile(), `${JSON.stringify({ type: "user", sessionId, message: promptText(prompt) })}\n`);
  }
  if ((mode === "stale-session" && argv.includes("--resume")) || mode === "error-result") {
    out({
      type: "result", subtype: "error_during_execution", duration_ms: 0, is_error: true, num_turns: 0, stop_reason: null,
      session_id: sessionId, total_cost_usd: 0, errors: [`No conversation found with session ID: ${sessionId}`],
    });
    turnRunning = false;
    finishIfDone();
    return;
  }

  if (mode === "exit-early") {
    process.stderr.write("fake-claude: simulated crash before result\n");
    process.exit(3);
  }
  if (mode === "signal-after-delta") {
    const delta = { type: "content_block_delta", delta: { type: "text_delta", text: "half an answer" } };
    process.stdout.write(`${JSON.stringify({ type: "stream_event", event: delta })}\n`, () => {
      process.kill(process.pid, "SIGTERM");
    });
    return;
  }
  // FAKE_CLAUDE_TRANSIENTS launches fail transiently (exit 5), counted in the FAKE_CLAUDE_STATE file;
  // FAKE_CLAUDE_PARTIAL_FAILS makes the first one emit a text delta before failing; FAKE_CLAUDE_ANSWERED_FAILS makes it
  // finish one model call (a tool use) before failing.
  if (process.env.FAKE_CLAUDE_TRANSIENTS && process.env.FAKE_CLAUDE_STATE) {
    let launched = 0;
    try {
      launched = Number(readFileSync(process.env.FAKE_CLAUDE_STATE, "utf8")) || 0;
    } catch {}
    const quota = Number(process.env.FAKE_CLAUDE_TRANSIENTS) || 0;
    writeFileSync(process.env.FAKE_CLAUDE_STATE, String(launched + 1));
    out({ type: "system", subtype: "init", session_id: sessionId, model, permissionMode, tools, ...mcpStatus() });
    if (launched < quota) {
      if (process.env.FAKE_CLAUDE_PARTIAL_FAILS) {
        out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "half an answer" } } });
      }
      if (process.env.FAKE_CLAUDE_ANSWERED_FAILS) {
        out({ type: "assistant", session_id: sessionId, message: { content: [{ type: "tool_use", id: "toolu_spent", name: "Read", input: { file_path: "notes.md" } }] } });
      }
      // an MCP server's question still open when the launch fails
      if (process.env.FAKE_CLAUDE_ELICIT) out({ type: "control_request", request_id: "elicit-1", request: { subtype: "elicitation", ...JSON.parse(process.env.FAKE_CLAUDE_ELICIT) } });
      process.stderr.write("claude: API error (503): service temporarily unavailable\n");
      process.exit(5);
    }
  }

  // the real CLI re-announces init on every turn of a live process
  if (!announcedInit) out({ type: "system", subtype: "init", session_id: sessionId, model, permissionMode, tools, ...mcpStatus() });
  announcedInit = false;
  const limitedFile = process.env.FAKE_CLAUDE_LIMITED_FILE;
  const limited = limitedFile && existsSync(limitedFile) ? readFileSync(limitedFile, "utf8") : null;
  const rateLimit = limited !== null ? JSON.parse(limited) : process.env.FAKE_CLAUDE_RATE_LIMIT ? JSON.parse(process.env.FAKE_CLAUDE_RATE_LIMIT) : null;
  if (rateLimit) out({ type: "rate_limit_event", rate_limit_info: rateLimit, session_id: sessionId });

  if (lateContinuation && process.env.FAKE_CLAUDE_LATE_STEER_SILENT) {
    setInterval(() => {}, 1_000);
    return;
  }
  replay(prompt);

  if (mode === "resume-dies-after-init" && argv.includes("--resume")) {
    process.stderr.write("fake-claude: simulated crash after accepting the resumed session\n");
    process.exit(3);
  }

  const resumedError = process.env.FAKE_CLAUDE_RESUMED_API_ERROR === "1" && argv.includes("--resume") && !resumedErrorPlayed;
  if (resumedError) resumedErrorPlayed = true;
  if (mode === "usage-limit" || limited !== null) {
    // captured from 2.1.295 for an account past its weekly limit
    const text = process.env.FAKE_CLAUDE_API_ERROR ?? "You've hit your weekly limit \u00b7 resets Oct 12 at 2:30pm (Asia/Calcutta)";
    out({
      type: "assistant", message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text }] },
      error: "rate_limit", is_api_error_message: true, api_error: "usage_limit_reached",
      ...(rateLimit ? { api_error_params: { rate_limit_info: rateLimit } } : {}),
    });
    out({ type: "result", subtype: "success", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error", api_error: "usage_limit_reached", result: text });
    turnRunning = false;
    finishIfDone();
    return;
  }
  if (mode === "api-error" || resumedError) {
    const text = process.env.FAKE_CLAUDE_API_ERROR ?? "API Error: 529 Overloaded. This is a server-side issue, usually temporary.";
    out({ type: "assistant", message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text }] }, error: process.env.FAKE_CLAUDE_API_ERROR_KIND ?? "unknown", is_api_error_message: true });
    const status = Number(process.env.FAKE_CLAUDE_API_ERROR_STATUS) || undefined;
    out({ type: "result", subtype: "success", is_error: true, stop_reason: "stop_sequence", ...(process.env.FAKE_CLAUDE_NO_TERMINAL_REASON === "1" ? {} : { terminal_reason: "api_error" }), ...(status ? { api_error_status: status } : {}), result: text });
    turnRunning = false;
    finishIfDone();
    return;
  }

  if (process.env.FAKE_CLAUDE_ROOM_PLAN) {
    const interrupted = interrupts, current = () => interrupts === interrupted;
    const progress = (text: string) => { if (current()) out({ type: "assistant", message: { content: [{ type: "text", text }] } }); };
    void runRoomHandoffAgent(roomArgv(), process.env.FAKE_CLAUDE_ROOM_PLAN, prompt, undefined, progress, () => steered, {
      sdkServers: sdkState.sdkServers, sdkToolCall: sdkMcpCall, ...(usesStdioPermissions() ? { askPermission } : {}),
    }).then(text => {
      if (!current()) return;
      replaySteered();
      const contextTokens = Number(process.env.FAKE_CLAUDE_CONTEXT_TOKENS);
      const usage = Number.isSafeInteger(contextTokens) && contextTokens > 0 ? { input_tokens: contextTokens, output_tokens: 5 } : undefined;
      out({ type: "assistant", message: { content: [{ type: "text", text }], ...(usage ? { usage } : {}) } });
      out({ type: "result", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
    }).catch(error => {
      if (current()) out({ type: "result", is_error: true, result: String(error), stop_reason: "error" });
    }).finally(() => { if (current()) { turnRunning = false; finishIfDone(); } });
    return;
  }

  if (process.env.FAKE_CLAUDE_USES_CLOUD_COMPUTER === "1") useCloudComputer();
  if (mode === "hang") {
    if (process.env.FAKE_CLAUDE_ELICIT) {
      out({ type: "control_request", request_id: `elicit-${++elicitCount}`, request: { subtype: "elicitation", ...JSON.parse(process.env.FAKE_CLAUDE_ELICIT) } });
    }
    const release = process.env.FAKE_CLAUDE_RELEASE;
    const finishGate = process.env.FAKE_CLAUDE_FINISH_GATE;
    const held = setInterval(() => {
      if (finishGate && existsSync(finishGate)) {
        clearInterval(held);
        out({ type: "assistant", message: { content: [{ type: "text", text: "fixture turn completed" }] } });
        finishTurn();
        return;
      }
      if (!release || !existsSync(release)) return;
      clearInterval(held);
      out({ type: "assistant", message: { content: [{ type: "text", text: "released" }] } });
      out({ type: "result", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
      turnRunning = false;
      finishIfDone();
    }, finishGate ? 10 : 100);
    return;
  }

  if (mode === "malformed") {
    process.stdout.write("this is not json\n{broken\n");
  }

  if (mode === "oauth-expired-result") {
    out({ type: "result", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error", result: "OAuth session expired. Please sign in again.", total_cost_usd: runningCost.total });
    turnRunning = false;
    finishIfDone();
    return;
  }

  // A signed-out CLI's frames, as Claude Code 2.1.296 sends them: only the frame's own error fields mark the failure.
  const signedOutNow = Boolean(process.env.FAKE_CLAUDE_SIGNED_OUT_FILE && existsSync(process.env.FAKE_CLAUDE_SIGNED_OUT_FILE));
  if (mode === "not-logged-in" || signedOutNow || process.env.FAKE_CLAUDE_AUTH_AFTER_TURN === "1" && turnsPlayed > 0 || signedInAs === null) {
    if (process.env.FAKE_CLAUDE_AUTH_AFTER_WORK === "1") out({
      type: "assistant", message: { model: "claude-fixture", content: [{ type: "tool_use", id: "before-sign-out", name: "Bash", input: { command: "pwd" } }] },
    });
    out({ type: "system", subtype: "status", status: "requesting" });
    out({
      type: "assistant",
      message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in \u00b7 Please run /login" }] },
      error: "authentication_failed",
      is_api_error_message: true,
    });
    out({
      type: "result",
      is_error: true,
      stop_reason: "stop_sequence",
      terminal_reason: "api_error",
      result: "Not logged in \u00b7 Please run /login",
      total_cost_usd: runningCost.total,
    });
    turnRunning = false;
    finishIfDone();
    return;
  }

  if (mode === "stream") {
    const delta = (d: unknown) => out({ type: "stream_event", event: { type: "content_block_delta", delta: d } });
    delta({ type: "thinking_delta", thinking: "hmm" });
    delta({ type: "text_delta", text: "hello from " });
    delta({ type: "text_delta", text: "fake claude" });
    out({
      type: "stream_event",
      parent_tool_use_id: "task-1",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBAGENT NOISE" } },
    });
  }

  extraFrames("before");
  if (process.env.FAKE_CLAUDE_CONNECT_APPS) connectApps(process.env.FAKE_CLAUDE_CONNECT_APPS.split(",").filter(Boolean));

  let replyParts = replyForPrompt(prompt) ?? nextScriptedReply();
  if (process.env.FAKE_CLAUDE_PROMPT_STATE) {
    const path = join(process.env.FAKE_CLAUDE_PROMPT_STATE, `${sessionId}.txt`);
    launchFiles = readLaunchFiles();
    if (!argv.includes("--resume")) writeFileSync(path, String(launchFiles.systemPrompt ?? ""));
    replyParts = [readFileSync(path, "utf8")];
  }
  const defaultToolId = `tu-${process.pid}-${++toolUseCount}`;
  if (process.env.FAKE_CLAUDE_TURN_STATE) {
    let n = 0;
    try { n = Number(readFileSync(process.env.FAKE_CLAUDE_TURN_STATE, "utf8")) || 0; } catch {}
    turnsPlayed = n;
    writeFileSync(process.env.FAKE_CLAUDE_TURN_STATE, String(n + 1));
  }
  turnsPlayed += 1;
  if (process.env.FAKE_CLAUDE_COMPACT === "1" && turnsPlayed >= 2) {
    runHooks("PreCompact", { trigger: "auto" });
    out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 1000 } });
    const context = runHooks("SessionStart", { source: "compact" });
    if (context.trim()) replyParts = [`${context.trim()}\n\n${replyParts[0] ?? ""}`, ...replyParts.slice(1)];
  }
  let sessionTokens = contextGrowth ? readContext(sessionId) : 0;
  const autocompactAt = Number(process.env.FAKE_CLAUDE_AUTOCOMPACT_AT);
  if (contextGrowth && autocompactAt > 0 && sessionTokens >= autocompactAt) {
    runHooks("PreCompact", { trigger: "auto" });
    compactionPause();
    out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: sessionTokens } });
    const context = runHooks("SessionStart", { source: "compact" });
    if (context.trim()) replyParts = [`${context.trim()}\n\n${replyParts[0] ?? ""}`, ...replyParts.slice(1)];
    sessionTokens = compactedTokens();
  }
  if (contextGrowth) writeContext(sessionId, sessionTokens += contextGrowth.perTurn);
  const cacheRead = Number(process.env.FAKE_CLAUDE_CACHE_READ_TOKENS);
  const usage = { input_tokens: 10, cache_read_input_tokens: contextGrowth ? Math.max(2, sessionTokens - 10) : Number.isSafeInteger(cacheRead) && cacheRead > 0 ? cacheRead : 2, output_tokens: 5 };
  const subagentModel = process.env.FAKE_CLAUDE_SUBAGENT_MODEL;
  const subagent = subagentModel ? { input: 100, cacheRead: 20, output: 20, cost: 0.02 } : null;
  const finish = () => {
    replaySteered();
    runHooks("Stop", { stop_hook_active: false });
    runningCost.total = Number((runningCost.total + 0.01 + (subagent?.cost ?? 0)).toFixed(2));
    const counted = (runningCost.modelUsage[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
    counted.inputTokens += 10;
    counted.cacheReadInputTokens += 2;
    counted.outputTokens += 5;
    counted.costUSD = Number((counted.costUSD + 0.01).toFixed(2));
    if (subagent && subagentModel) {
      const child = (runningCost.modelUsage[subagentModel] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
      child.inputTokens += subagent.input;
      child.cacheReadInputTokens += subagent.cacheRead;
      child.outputTokens += subagent.output;
      child.costUSD = Number((child.costUSD + subagent.cost).toFixed(2));
    }
    if (costStateFile) writeFileSync(costStateFile, JSON.stringify(runningCost));
    const queued = process.env.FAKE_CLAUDE_QUEUED_TURN_COUNT;
    out({
      type: "result",
      is_error: false,
      stop_reason: "end_turn",
      total_cost_usd: runningCost.total,
      usage: { input_tokens: 10 + (subagent?.input ?? 0), cache_read_input_tokens: 2 + (subagent?.cacheRead ?? 0), output_tokens: 5 + (subagent?.output ?? 0) },
      modelUsage: runningCost.modelUsage,
      ...(queued === "zero" ? { queued_turn_count: 0 } : queued === "count" ? { queued_turn_count: lateSteers.length } : {}),
    });
    turnRunning = false;
    extraFrames("after");
    finishIfDone();
  };

  if (mode === "subagents") {
    const secret = "sk-ant-abcdefghijklmnop";
    out({ type: "assistant", message: { content: [
      { type: "tool_use", id: "task-explore", name: "Agent", input: { description: "Inspect the code", prompt: `Find the credential ${secret}`, subagent_type: "Explore" } },
      { type: "tool_use", id: "task-plan", name: "Task", input: { description: "Plan the change", prompt: "Plan the work", subagent_type: "Plan" } },
    ] } });
    out({ type: "stream_event", parent_tool_use_id: "task-explore", event: { type: "content_block_delta", delta: { type: "text_delta", text: "CHILD_ONE_STREAM" } } });
    out({ type: "assistant", parent_tool_use_id: "task-plan", message: { model: "plan-model", content: [{ type: "text", text: "CHILD_TWO_TEXT" }], usage: { input_tokens: 20, cache_read_input_tokens: 4, output_tokens: 6 } } });
    out({ type: "assistant", parent_tool_use_id: "task-explore", message: { model: "haiku", content: [
      { type: "text", text: "CHILD_ONE_TEXT" },
      { type: "tool_use", id: "child-bash", name: "Bash", input: { command: `printf ${secret}` } },
    ], usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 } } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "child-bash", content: `secret output ${secret}` }] } });
    out({ type: "tool_progress", tool_use_id: "task-plan-heartbeat", tool_name: "Task", parent_tool_use_id: "task-plan", elapsed_time_seconds: 1, heartbeat: true });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "task-plan", is_error: true, content: "CHILD_TWO_FAILURE" }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "task-explore", content: "CHILD_ONE_REPORT" }] } });
    out({ type: "assistant", message: { content: [{ type: "text", text: "Parent answer." }], usage } });
    finish();
    return;
  }

  if (mode === "subagent-unfinished") {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "task-unfinished", name: "Agent", input: { description: "Never returned", prompt: "Keep working", subagent_type: "Explore" } }] } });
    out({ type: "stream_event", parent_tool_use_id: "task-unfinished", event: { type: "content_block_delta", delta: { type: "text_delta", text: "unfinished child" } } });
    out({ type: "assistant", message: { content: [{ type: "text", text: "Parent ended." }], usage } });
    finish();
    return;
  }

  if (mode === "interrupted-tool") {
    const interrupted = "fixture-interrupted-tool";
    if (promptText(prompt).includes("Follow up on the interrupted tool")) {
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: interrupted, content: "late result" }] } });
      out({ type: "assistant", message: { content: [
        { type: "tool_use", id: defaultToolId, name: "Read", input: { file_path: "second.txt" } },
        { type: "text", text: "The next tool finished." },
      ] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: defaultToolId, content: "second result" }] } });
      finish();
    } else {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: interrupted, name: "Read", input: { file_path: "first.txt" } }] } });
      out({ type: "result", is_error: true, stop_reason: "interrupted", result: "Tool was interrupted." });
      turnRunning = false;
      finishIfDone();
    }
    return;
  }

  const script = streamScript(promptText(prompt));
  if (script) {
    const streamEvent = (event: unknown) => out({ type: "stream_event", event, parent_tool_use_id: null, session_id: sessionId });
    playStreamScript(script, {
      cancelled: () => false,
      chunk: (step, piece) => streamEvent({ type: "content_block_delta", index: 0,
        delta: "think" in step ? { type: "thinking_delta", thinking: piece } : { type: "text_delta", text: piece } }),
      end: (step) => {
        if ("say" in step) out({ type: "assistant", message: { content: [{ type: "text", text: step.say }], usage } });
        if (!("tool" in step)) return;
        const id = `tu-${process.pid}-${++toolUseCount}`;
        out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: step.tool } }], usage } });
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: "ok" }] } });
      },
      done: (failure) => {
        if (failure) {
          out({ type: "assistant", message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: failure }] }, error: "unknown", is_api_error_message: true });
          out({ type: "result", subtype: "success", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error", result: failure });
          turnRunning = false;
          finishIfDone();
          return;
        }
        if (steered.length) out({ type: "assistant", message: { content: [{ type: "text", text: `Noted: ${steered.join(" | ")}` }], usage } });
        finish();
      },
    });
    return;
  }

  if (mode === "slow-write") {
    const total = Number(process.env.FAKE_CLAUDE_WRITE_BYTES) || 16_384;
    const stepMs = Number(process.env.FAKE_CLAUDE_WRITE_STEP_MS) || 100;
    const id = `toolu-write-${process.pid}-${++toolUseCount}`;
    const filePath = join(process.cwd(), "index.html");
    const content = `<!doctype html>\n<title>Dashboard</title>\n${"<div class=\"card\">sales</div>\n".repeat(Math.ceil(total / 32))}`.slice(0, total);
    const event = (e: unknown) => out({ type: "stream_event", event: e, parent_tool_use_id: null, session_id: "fake-session" });
    out({ type: "assistant", message: { id: "msg-intro", content: [{ type: "text", text: "I'll build the dashboard now." }], usage } });
    event({ type: "message_start", message: { id: "msg-write", usage } });
    event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "Write", input: {} } });
    const head = `{"file_path": ${JSON.stringify(filePath)}, "content": "`;
    const body = JSON.stringify(content).slice(1, -1);
    event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: head } });
    let at = 0;
    const closeCall = () => {
      event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "\"}" } });
      event({ type: "content_block_stop", index: 0 });
      out({ type: "assistant", message: { id: "msg-write", content: [{ type: "tool_use", id, name: "Write", input: { file_path: filePath, content } }], usage } });
      event({ type: "message_stop" });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: `File created successfully at: ${filePath}` }] } });
      out({ type: "assistant", message: { content: [{ type: "text", text: "Done: index.html is ready." }], usage } });
      finish();
    };
    const step = () => {
      if (at < body.length) {
        event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: body.slice(at, at + 512) } });
        at += 512;
        setTimeout(step, stepMs);
        return;
      }
      const hold = process.env.FAKE_CLAUDE_WRITE_HOLD;
      if (!hold) return closeCall();
      const poll = setInterval(() => {
        if (!existsSync(hold)) return;
        clearInterval(poll);
        closeCall();
      }, 50);
    };
    setTimeout(step, stepMs);
    return;
  }

  if (streamCadence && mode === "happy") {
    // Deterministic delta replay for the voice-latency harness: stream each
    // scripted reply part as fixed-size text_delta chunks at a fixed interval,
    // then the assistant message (the driver dedups the streamed text).
    const emitPart = (part: number) => {
      const text = replyParts[part] ?? "";
      let at = 0;
      const step = () => {
        const chunk = text.slice(at, at + streamCadence.chars);
        at += streamCadence.chars;
        if (chunk) out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: chunk } } });
        if (at < text.length) {
          setTimeout(step, streamCadence.ms);
        } else {
          out({ type: "assistant", message: { content: [{ type: "text", text }], usage } });
          if (part + 1 < replyParts.length) setTimeout(() => emitPart(part + 1), streamCadence.ms);
          else setTimeout(() => finish(), 0);
        }
      };
      step();
    };
    emitPart(0);
    return;
  }
  const scriptedToolCalls = turnToolCalls(markerText(steeredText(prompt)));
  if (scriptedToolCalls?.some((call) => call.hold)) {
    playHeldCalls(scriptedToolCalls, usage, () => {
      for (const text of replyParts) out({ type: "assistant", message: { content: [{ type: "text", text }], usage } });
      finish();
    });
    return;
  }
  const playScripted = async (scriptedCalls: ScriptedToolCall[]) => {
    const failureContext: string[] = [];
    for (const call of scriptedCalls) {
      const id = call.id ?? `tu-${process.pid}-${++toolUseCount}`;
      out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: call.name, input: call.input }], usage } });
      const reply = call.server ? await anyMcpToolCall(call.server, call.name, call.input)
        : call.name === "Bash" && call.output === undefined && process.env.FAKE_CLAUDE_RUN_BASH === "1" ? runBash(String((call.input as { command?: unknown } | undefined)?.command ?? ""))
        : { ok: call.ok, content: call.output };
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !reply.ok, content: reply.content }] } });
      if (!reply.ok) {
        // Claude Code 2.1.296 runs only PostToolUseFailure for a failed call, with the result text as `error`.
        const printed = runHooks("PostToolUseFailure", { tool_name: call.name, tool_input: call.input, error: reply.content, tool_use_id: id });
        try {
          const context = JSON.parse(printed)?.hookSpecificOutput?.additionalContext;
          if (typeof context === "string" && context) failureContext.push(context);
        } catch {}
      } else {
        runHooks("PostToolUse", { tool_name: call.name, tool_input: call.input, tool_response: reply.content, tool_use_id: id });
      }
    }
    if (failureContext.length) replyParts = [`${failureContext.join("\n")}\n\n${replyParts[0] ?? ""}`, ...replyParts.slice(1)];
    for (const text of replyParts) out({ type: "assistant", message: { content: [{ type: "text", text }], usage } });
  };
  const playUnscripted = () => {
    replyParts.forEach((text, index) => {
      const content: Array<
        { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
      > = [{ type: "text", text }];
      if (index === replyParts.length - 1) content.push({ type: "tool_use", id: defaultToolId, name: "Bash", input: { command: "echo hi" } });
      out({ type: "assistant", message: { content, usage } });
    });
    if (mode === "tool-heartbeat") {
      // Claude Code 2.1.306 sends this every 30 s while a tool runs.
      out({ type: "tool_progress", tool_use_id: `${defaultToolId}-heartbeat-0`, tool_name: "Bash",
        parent_tool_use_id: defaultToolId, elapsed_time_seconds: 30, heartbeat: true });
    }
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: defaultToolId, is_error: false, content: [{ type: "text", text: "hi" }] }] } });
    runHooks("PostToolUse", { tool_name: "Bash", tool_input: { command: "echo hi" }, tool_response: "hi", tool_use_id: defaultToolId });
    };
  const tail = () => {
    if (mode === "background-result") {
      // Claude emits a synthetic result when a background task finishes; it does not complete the turn.
      out({ type: "result", origin: { kind: "task-notification" }, is_error: false, total_cost_usd: 99 });
      out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "parent still working" } } });
      // FAKE_CLAUDE_LATE_ASKS: permissions asked after the background result, while the turn still runs.
      let lateAsks: Array<{ tool_name: string; input: Record<string, unknown> }> = [];
      try { lateAsks = JSON.parse(process.env.FAKE_CLAUDE_LATE_ASKS ?? "[]"); } catch {}
      void (async () => {
        for (const ask of lateAsks) {
          const answer = await askPermission(ask);
          if (process.env.FAKE_CLAUDE_PERMISSION_LOG) appendFileSync(process.env.FAKE_CLAUDE_PERMISSION_LOG, `${JSON.stringify({ tool: ask.tool_name, answer })}\n`);
        }
      })();
      const poll = setInterval(() => {
        if (!process.env.FAKE_CLAUDE_FINISH_GATE || !existsSync(process.env.FAKE_CLAUDE_FINISH_GATE)) return;
        clearInterval(poll);
        finish();
      }, 10);
      return;
    }
    if (mode === "slow") {
      const finishSlowTurn = () => {
        if (process.env.FAKE_CLAUDE_SLOW_TAIL_TOOL) {
          const id = `tu-${process.pid}-${++toolUseCount}`;
          out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "echo tail" } }] } });
          out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: [{ type: "text", text: "tail" }] }] } });
        }
        const tail = steered.length ? ` + steered: ${steered.join(" | ")}` : "";
        replaySteered();
        out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${steeredWords(promptText(prompt))}${tail}` }] } });
        if (!lateContinuation && finishGate && readFileSync(finishGate, "utf8").trim() === "fail") {
          out({ type: "result", is_error: true, stop_reason: "error", result: "fixture turn failed" });
          turnRunning = false;
          finishIfDone();
          return;
        }
        finish();
      };
      const finishGate = lateContinuation ? process.env.FAKE_CLAUDE_LATE_STEER_GATE : process.env.FAKE_CLAUDE_SLOW_FINISH_GATE;
      if (finishGate) {
        const poll = setInterval(() => {
          if (!existsSync(finishGate)) return;
          clearInterval(poll);
          // Timers run before the poll phase that reads the pipe, so finishing here could leave the
          // steer unread: hand off to the check phase.
          setImmediate(finishSlowTurn);
        }, 10);
      } else {
        setTimeout(finishSlowTurn, 800);
      }
    } else {
      finish();
    }
  };
  if (scriptedToolCalls) {
    void playScripted(scriptedToolCalls).then(() => tail());
    return;
  }
  playUnscripted();
  tail();
};


let oneShotStarted = false;
type TextSessionScript = { system: string; routes: Record<string, string> };
/** The script of a warm text conversation, when this launch is one: its system prompt holds the script's `system`. */
function textSession(): TextSessionScript | null {
  const path = process.env.FAKE_CLAUDE_TEXT_SESSION;
  if (!path || !sdkState.systemPrompt) return null;
  try {
    const script = JSON.parse(readFileSync(path, "utf8")) as TextSessionScript;
    return typeof script.system === "string" && sdkState.systemPrompt.includes(script.system) ? script : null;
  } catch { return null; }
}
let textSessionCost = 0;
function answerInTextSession(script: TextSessionScript, prompt: string): void {
  if (process.env.FAKE_CLAUDE_TEXT_LOG) appendFileSync(process.env.FAKE_CLAUDE_TEXT_LOG, `${JSON.stringify({ pid: process.pid, system: sdkState.systemPrompt, prompt, model, effort: argAfter("--effort") })}\n`);
  const reply = Object.entries(script.routes ?? {}).find(([marker]) => prompt.includes(marker))?.[1] ?? "fake generated text";
  for (const line of reply.split(/(?<=\n)/)) {
    out({ type: "stream_event", parent_tool_use_id: null, session_id: "fake-text-session", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: line } } });
  }
  textSessionCost += 0.01;
  out({ type: "result", is_error: false, result: reply, session_id: "fake-text-session", total_cost_usd: textSessionCost, usage: { input_tokens: 10, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 5 } });
}
/** The account `initialize` reports, as Claude Code 2.1.321 does for each FAKE_CLAUDE_AUTH. */
const initializeAccount = (): Record<string, unknown> | undefined => {
  const signedOut = { tokenSource: "none", apiKeySource: "none", apiProvider: "firstParty" };
  if (process.env.FAKE_CLAUDE_SIGNED_OUT_FILE && existsSync(process.env.FAKE_CLAUDE_SIGNED_OUT_FILE)) return signedOut;
  if (process.env.FAKE_CLAUDE_HOME_FILES === "1") return homeSignIn() === null ? signedOut : { tokenSource: "claude.ai", apiKeySource: "none", apiProvider: "firstParty", subscriptionType: "max" };
  const auth = process.env.FAKE_CLAUDE_AUTH ?? "in";
  if (auth === "file") {
    let email: string | undefined;
    try { email = (JSON.parse(readFileSync(fakeAuthFile(), "utf8")) as { email?: string }).email; } catch {}
    return email ? { email, tokenSource: "claude.ai", apiKeySource: "none", apiProvider: "firstParty", subscriptionType: "pro" } : signedOut;
  }
  if (auth === "unsupported" || auth === "malformed") return undefined;
  if (auth === "out") return signedOut;
  if (auth === "api-key") return { tokenSource: "none", apiKeySource: "/login managed key", apiProvider: "firstParty" };
  if (auth === "inherited-api-key") return process.env.ANTHROPIC_API_KEY ? { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" } : signedOut;
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", apiKeySource: "none", apiProvider: "firstParty" };
  return { tokenSource: "claude.ai", apiKeySource: "none", apiProvider: "firstParty" };
};
/** Answers the SDK's own control requests; false for one this fake leaves to the code below. */
function answerSdkControl(control: { request_id: unknown; request: Record<string, any> }): boolean {
  const ok = (response: Record<string, unknown> = {}) => out({ type: "control_response", response: { subtype: "success", request_id: control.request_id, response } });
  const request = control.request ?? {};
  switch (request.subtype) {
    case "initialize": {
      // Claude Code reads its --settings and --mcp-config files as it starts; the harness may remove them after the turn.
      try { readLaunchFiles(); } catch {}
      if (process.env.FAKE_CLAUDE_PROBE_LOG) appendFileSync(process.env.FAKE_CLAUDE_PROBE_LOG, `init ${process.pid}\n`);
      sdkState.appendSystemPrompt = typeof request.appendSystemPrompt === "string" ? request.appendSystemPrompt : null;
      sdkState.systemPrompt = Array.isArray(request.systemPrompt) ? request.systemPrompt.join("\n") : typeof request.systemPrompt === "string" ? request.systemPrompt : null;
      sdkState.snapshot = typeof request.systemPromptSnapshot === "boolean" ? request.systemPromptSnapshot : undefined;
      sdkState.sdkServers = Array.isArray(request.sdkMcpServers) ? request.sdkMcpServers : [];
      if (process.env.FAKE_CLAUDE_INIT_DUMP) writeDumpAtomic(process.env.FAKE_CLAUDE_INIT_DUMP, JSON.stringify({ pid: process.pid, argv, request }, null, 2));
      const account = initializeAccount();
      let models: unknown[] = [];
      try { models = JSON.parse(process.env.FAKE_CLAUDE_MODELS ?? "[]"); } catch {}
      ok({ commands: [], agents: [], models, output_style: "default", available_output_styles: ["default"], pid: process.pid, ...(account ? { account } : {}) });
      return true;
    }
    case "mcp_set_servers": {
      const servers = (request.servers ?? {}) as Record<string, any>;
      const previous = Object.keys(sdkState.servers ?? {});
      sdkState.servers = servers;
      ok({ added: Object.keys(servers).filter((name) => !previous.includes(name)), removed: previous.filter((name) => !(name in servers)), errors: {} });
      return true;
    }
    case "interrupt": {
      // FAKE_CLAUDE_IGNORE_INTERRUPT=1: a CLI that does not end its turn when told to.
      if (turnRunning && process.env.FAKE_CLAUDE_IGNORE_INTERRUPT !== "1") {
        for (const standIn of standIns) standIn.kill();
        for (const timer of turnTimers) { clearTimeout(timer); clearInterval(timer); }
        turnTimers.clear();
        if (process.env.FAKE_CLAUDE_INTERRUPT_LOG) appendFileSync(process.env.FAKE_CLAUDE_INTERRUPT_LOG, `${process.pid}\n`);
        interrupts++;
        out({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: null, terminal_reason: "aborted_streaming", session_id: sessionId, total_cost_usd: runningCost.total, result: "" });
        turnRunning = false;
      }
      ok();
      if (!turnRunning) finishIfDone();
      return true;
    }
    case "set_model":
    case "set_permission_mode":
    case "set_max_thinking_tokens":
    case "end_session":
      ok();
      return true;
    case "mcp_status":
      ok({ mcpServers: Object.keys(sdkState.servers ?? {}).map((name) => ({ name, status: "connected" })) });
      return true;
    default:
      return false;
  }
}

if (process.env.FAKE_CLAUDE_LAUNCHES) appendFileSync(process.env.FAKE_CLAUDE_LAUNCHES, `${JSON.stringify({ pid: process.pid, argv })}\n`);
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let prompt: JsonValue = null;
    try {
      prompt = JSON.parse(line);
    } catch {
      continue;
    }
    if ((prompt as { type?: unknown } | null)?.type === "control_response") {
      if (process.env.FAKE_CLAUDE_CONTROL_LOG) appendFileSync(process.env.FAKE_CLAUDE_CONTROL_LOG, `${line}\n`);
      const id = (prompt as { response?: { request_id?: unknown } }).response?.request_id;
      const waiting = typeof id === "string" ? pendingControl.get(id) : undefined;
      if (waiting) { pendingControl.delete(id as string); waiting(prompt); }
      continue;
    }
    const control = prompt as { type?: unknown; request_id?: unknown; request?: Record<string, any> & { subtype?: unknown } } | null;
    if (control?.type === "control_request" && answerSdkControl(control as { request_id: unknown; request: Record<string, any> })) continue;
    if (control?.type === "control_request" && control.request?.subtype === "mcp_reconnect" && process.env.FAKE_CLAUDE_MCP_RECONNECT) {
      const refused = process.env.FAKE_CLAUDE_MCP_RECONNECT === "refuse";
      if (!refused) appendFileSync(process.env.FAKE_CLAUDE_MCP_RECONNECT, `${line}\n`);
      out({ type: "control_response", response: refused ? { subtype: "error", request_id: control.request_id, error: "Server not connected" } : { subtype: "success", request_id: control.request_id } });
      continue;
    }
    if (control?.type === "control_request") {
      if (control.request?.subtype === "get_usage" && process.env.FAKE_CLAUDE_PLAN_USAGE === "exit") process.exit(1);
      if (control.request?.subtype === "get_usage" && process.env.FAKE_CLAUDE_PLAN_USAGE_LOG) appendFileSync(process.env.FAKE_CLAUDE_PLAN_USAGE_LOG, `${JSON.stringify({ request: control.request, apiKey: process.env.ANTHROPIC_API_KEY ?? null })}\n`);
      const usage = control.request?.subtype === "get_context_usage" ? process.env.FAKE_CLAUDE_CONTEXT_USAGE
        : control.request?.subtype === "get_usage" ? process.env.FAKE_CLAUDE_PLAN_USAGE : undefined;
      const answer = { type: "control_response", response: usage
        ? { subtype: "success", request_id: control.request_id, response: JSON.parse(usage) }
        : { subtype: "error", request_id: control.request_id, error: `Unsupported control request subtype: ${String(control.request?.subtype)}`, error_code: "unsupported_request" } };
      if (usage && process.env.FAKE_CLAUDE_CONTEXT_USAGE_LATE === "1" && !lateContextAnswer) { lateContextAnswer = answer; continue; }
      if (lateContextAnswer && lateContextAnswer !== true) { out(lateContextAnswer); lateContextAnswer = true; }
      out(answer);
      continue;
    }
    if (control?.type !== "user") continue;
    if (oneShotRun) {
      const talk = textSession();
      if (talk) answerInTextSession(talk, promptText(prompt));
      else if (!oneShotStarted) { oneShotStarted = true; void playOneShot(promptText(prompt)); }
      continue;
    }
    if (turnRunning || lateTurnWaiting) {
      if (process.env.FAKE_CLAUDE_LATE_STEER_GATE) lateSteers.push(prompt);
      else {
        steered.push(steeredWords(steeredText(prompt)));
        steeredMessages.push(prompt);
      }
      if (process.env.FAKE_CLAUDE_STEER_RECEIVED) writeFileSync(process.env.FAKE_CLAUDE_STEER_RECEIVED, "received");
      if (process.env.FAKE_CLAUDE_STEER_LOG) appendFileSync(process.env.FAKE_CLAUDE_STEER_LOG, `${JSON.stringify(steeredText(prompt))}\n`);
    } else {
      playTurn(prompt);
      armSteerGate();
    }
  }
});
/** Like the real CLI (2.1.337): every --mcp-config command server is started and asked initialize and tools/list, and
 * the first message waits for the slowest. */
function connectMcpServers(): Promise<unknown> {
  let servers: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> = {};
  try { servers = JSON.parse(readFileSync(argAfter("--mcp-config") ?? "", "utf8")).mcpServers ?? {}; } catch {}
  return Promise.all(Object.values(servers).filter((server) => server?.command).map((server) => new Promise<void>((resolve) => {
    const child = spawn(server.command!, server.args ?? [], { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "ignore"] });
    process.on("exit", () => child.kill());
    const timer = setTimeout(resolve, 30_000);
    const done = () => { clearTimeout(timer); resolve(); };
    child.on("exit", done);
    child.stdin.on("error", () => {});
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        let frame: { id?: unknown } = {};
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.id === "fake-init") { send({ method: "notifications/initialized" }); send({ id: "fake-list", method: "tools/list" }); }
        if (frame.id === "fake-list") done();
      }
    });
    send({ id: "fake-init", method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } } });
  })));
}
const startupMs = Number(process.env.FAKE_CLAUDE_STARTUP_MS);
const startingUp = [...(startupMs > 0 ? [new Promise((resolve) => setTimeout(resolve, startupMs))] : []),
  ...(process.env.FAKE_CLAUDE_CONNECTS_MCP === "1" && argAfter("--input-format") === "stream-json" ? [connectMcpServers()] : [])];
if (startingUp.length) {
  process.stdin.pause();
  void Promise.all(startingUp).finally(() => process.stdin.resume());
}
process.stdin.on("end", () => {
  stdinEnded = true;
  finishIfDone();
});
