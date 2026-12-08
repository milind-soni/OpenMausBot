#!/usr/bin/env node
// Offline stand-in for Google's native Antigravity CLI (1.5.x), as measured against 1.5.14 to 1.5.16, started as `antigravity acp
// --gemini-dir <dir> --app-data-dir antigravity-acp [--login]`, or `--version`. Its sign-in is the file
// <gemini-dir>/antigravity-acp/antigravity-oauth-token, which stands for the OS keyring.
//   - ACP over stdio: `initialize` names "Antigravity ACP Server" and offers `logout` and `session/close`; `authenticate`
//     always fails; `session/new` answers -32000 "Authentication required" until signed in, then offers a mode and the
//     models (one is specific to the account); `session/new` and `session/resume` then advertise the slash commands;
//     `session/prompt` streams one reply, and one whose first block is `/compact` compacts as 1.5.14 does (no reply, one
//     `usage_update`, `end_turn` with the summary call's usage); `logout` forgets the sign-in.
//   - `acp --login`: prints the sign-in link and the paste prompt on stdout, reads one line from stdin, and exits 0 after
//     writing the sign-in when the line is (or its `code` is) the accepted code, 1 otherwise. It opens no browser.
// Env knobs (all optional):
//   FAKE_AGY_LOG            file each request and login event is appended to, as JSON lines
//   FAKE_AGY_VERSION        what `--version` and initialize say (default 1.5.14)
//   FAKE_AGY_ACCEPT         the authorization code `--login` accepts (default fixture-code)
//   FAKE_AGY_ACCOUNT_MODEL  the model id only a signed-in account is offered (default fixture-account-model)
//   FAKE_AGY_LOGIN          no-link | hold | stay | bad-domain | bad-redirect | state-less: how `--login` misbehaves
//   FAKE_AGY_LOGOUT         refuse | ignore: `logout` fails, or answers and forgets nothing
//   FAKE_AGY_HANG           initialize | session-new: never answers that request; crash: exits on session/new
//   FAKE_AGY_LOGOUT_MS      how long `logout` takes before it answers
//   FAKE_AGY_KEYRING_SHARED with FAKE_AGY_KEYRING: one entry for every --gemini-dir, as the macOS keyring holds in 1.5.14
//   FAKE_AGY_SESSION_ERROR  a message session/new fails with as -32000, signed in or not
//   FAKE_AGY_KEYRING        a folder that stands for the OS keyring: the sign-in is kept there, one entry per --gemini-dir,
//                           and only `logout` removes it; ignored while SSH_CONNECTION is set (before 1.5.16) or
//                           AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set (from 1.5.16), as the real CLI ignores the keyring then
//   FAKE_AGY_COMMANDS       the slash commands advertised, comma separated (default goal,compact,plan,learn)
//   FAKE_AGY_USAGE          1: an ordinary prompt reports `usage_update` and its usage, as 1.5.14 does
//   FAKE_AGY_AUTO_COMPACT   1: a turn the CLI compacts at its start, as 1.5.15 does near the model's limit: one usage_update
//                           at the pre-compaction size (the summary call itself), the reply, then one far below it, same window
//   FAKE_AGY_AUTO_COMPACT_AT  compact only a turn whose reading so far is at least this (default 0: every turn)
//   FAKE_AGY_AUTO_COMPACT_THEN  after the compaction's low reading: window (one more reading in a window twice as large) | model
//                           (a config_option_update that switches the session's model)
//   FAKE_AGY_FLOW           plain (default) | system-first (a <SYSTEM_MESSAGE> block, then "Done.") | system-only (a reply of only a <SYSTEM_MESSAGE> block) | tool-done (reply, one
//                           tool, reasoning, then "Done.") | tool-system (the same, ending in a <SYSTEM_MESSAGE> block)
//   FAKE_AGY_PROMPT_ERROR   1: answer the prompt with an RPC error after its reply
//   FAKE_AGY_ANSWER_GATE    hold the prompt's answer (after its readings and reply) until this file exists; a session/cancel
//                           that arrives while it is held answers the prompt cancelled
//   FAKE_AGY_COMPACT        how `/compact` is answered: reply (as an ordinary message, 777 output tokens) | bare (`end_turn` alone) |
//                           usage-only (no `usage_update`) | usage-after (the `usage_update` follows the answer) | error |
//                           exit | hang (answers `cancelled` on session/cancel) | hang-ignore-cancel
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const version = process.env.FAKE_AGY_VERSION ?? "1.5.14";
const log = (entry: Record<string, unknown>) => {
  if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

if (argv.includes("--version")) {
  console.log(`antigravity ${version}`);
  process.exit(0);
}
if (argv[0] !== "acp") {
  console.error("fake antigravity: only `acp` and `--version` exist");
  process.exit(2);
}

const flag = (name: string) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
const geminiDir = resolve(flag("--gemini-dir") ?? ".");
const stateDir = join(geminiDir, flag("--app-data-dir") ?? "antigravity-acp");
// 1.5.14 and 1.5.15 skip the keyring over SSH; 1.5.16 ignores SSH_CONNECTION and skips it only when told to.
const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
const fileStorage = major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 16)))
  ? Boolean(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE)
  : Boolean(process.env.SSH_CONNECTION);
const credentialFile = process.env.FAKE_AGY_KEYRING && !fileStorage
  ? join(process.env.FAKE_AGY_KEYRING, process.env.FAKE_AGY_KEYRING_SHARED ? "shared" : createHash("sha256").update(geminiDir).digest("hex"))
  : join(stateDir, "antigravity-oauth-token");
const accountModel = process.env.FAKE_AGY_ACCOUNT_MODEL ?? "fixture-account-model";
const signedIn = () => existsSync(credentialFile);

function signIn(): void {
  mkdirSync(join(credentialFile, ".."), { recursive: true });
  writeFileSync(credentialFile, `${JSON.stringify({ fixture: "offline, not a credential" })}\n`, { mode: 0o600 });
}

if (argv.includes("--login")) {
  const mode = process.env.FAKE_AGY_LOGIN ?? "";
  log({ event: "login-start" });
  if (mode === "no-link") {
    setInterval(() => {}, 1_000);
    await new Promise(() => {});
  }
  const host = mode === "bad-domain" ? "https://accounts.example.test" : "https://accounts.google.com";
  const redirect = encodeURIComponent(mode === "bad-redirect" ? "http://127.0.0.1:1/" : "https://antigravity.google/oauth-callback");
  const state = mode === "state-less" ? "" : "&state=fixture-state";
  process.stdout.write([
    "Open this link in a browser to log in with Google:",
    "",
    `  ${host}/o/oauth2/auth?client_id=fixture&redirect_uri=${redirect}&response_type=code&scope=openid${state}`,
    "Then paste the authorization code, or the full URL of the page you land on, and press Enter:",
    "",
  ].join("\n"));
  if (mode === "hold") {
    setInterval(() => {}, 1_000);
    await new Promise(() => {});
  }
  const line = await new Promise<string>((done) => {
    const reader = createInterface({ input: process.stdin });
    reader.once("line", (text) => { done(text.trim()); reader.close(); });
    process.stdin.once("end", () => done(""));
  });
  let code = line;
  if (/^https?:\/\//u.test(line)) code = new URL(line).searchParams.get("code") ?? "";
  const accepted = code === (process.env.FAKE_AGY_ACCEPT ?? "fixture-code");
  log({ event: "login-code", accepted, asAddress: /^https?:\/\//u.test(line) });
  if (!accepted) {
    process.stderr.write("fake antigravity: the authorization code was not accepted\n");
    process.exit(1);
  }
  signIn();
  if (mode === "stay") {
    process.stdout.write("Signed in.\n");
    setInterval(() => {}, 1_000);
    await new Promise(() => {});
  }
  process.exit(0);
}

const out = (message: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...(message as object) })}\n`);
const result = (id: unknown, value: unknown) => out({ id, result: value });
const failure = (id: unknown, code: number, message: string) => out({ id, error: { code, message } });
let mode = "default";
let model = "fixture-base-model";
let sessions = 0;
let used = 9_000;
let held: { id: unknown; sessionId?: string; gate?: boolean } | null = null;
const WINDOW = 1_048_576;
const commands = (process.env.FAKE_AGY_COMMANDS ?? "goal,compact,plan,learn").split(",").filter(Boolean);
const update = (sessionId: string | undefined, body: Record<string, unknown>) => out({ method: "session/update", params: { sessionId, update: body } });
const advertise = (sessionId: string) => update(sessionId, {
  sessionUpdate: "available_commands_update", availableCommands: commands.map((name) => ({ name, description: `fixture ${name}` })),
});
const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: input + output });

const configOptions = () => [
  { id: "mode", name: "Mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
  {
    id: "model", name: "Model", type: "select", currentValue: model,
    options: [{ value: "fixture-base-model", name: "Fixture base" }, { value: accountModel, name: "Fixture account model" }],
  },
];

createInterface({ input: process.stdin }).on("line", async (line) => {
  let message: { id?: unknown; method?: string; params?: { sessionId?: string; configId?: string; value?: string; prompt?: Array<{ type?: string; text?: string }> } };
  try { message = JSON.parse(line); } catch { return; }
  if (!message.method) return;
  const first = message.method === "session/prompt" ? message.params?.prompt?.[0]?.text : undefined;
  log({ method: message.method, signedIn: signedIn(), ...(first === undefined ? {} : { prompt: first }) });
  switch (message.method) {
    case "initialize":
      if (process.env.FAKE_AGY_HANG === "initialize") return;
      result(message.id, {
        protocolVersion: 1,
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        agentInfo: { name: "Antigravity ACP Server", version },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { resume: {}, close: {} },
          auth: { logout: {} },
        },
      });
      break;
    case "authenticate":
      failure(message.id, -32603, "fake antigravity does not sign in through authenticate; use acp --login");
      break;
    case "logout":
      log({ event: "logout-start" });
      if (process.env.FAKE_AGY_LOGOUT_MS) await new Promise((resolveWait) => setTimeout(resolveWait, Number(process.env.FAKE_AGY_LOGOUT_MS)));
      if (process.env.FAKE_AGY_LOGOUT === "refuse") failure(message.id, -32603, "logout refused");
      else {
        if (process.env.FAKE_AGY_LOGOUT !== "ignore") rmSync(credentialFile, { force: true });
        result(message.id, {});
      }
      break;
    case "session/new":
      if (process.env.FAKE_AGY_HANG === "session-new") return;
      if (process.env.FAKE_AGY_HANG === "crash") process.exit(3);
      if (process.env.FAKE_AGY_SESSION_ERROR) return failure(message.id, -32000, process.env.FAKE_AGY_SESSION_ERROR);
      if (!signedIn()) return failure(message.id, -32000, "Authentication required");
      sessions += 1;
      result(message.id, { sessionId: `fixture-session-${process.pid}-${sessions}`, configOptions: configOptions() });
      advertise(`fixture-session-${process.pid}-${sessions}`);
      break;
    case "session/resume":
      if (!signedIn()) return failure(message.id, -32000, "Authentication required");
      result(message.id, { sessionId: message.params?.sessionId, configOptions: configOptions() });
      advertise(String(message.params?.sessionId));
      break;
    case "session/cancel":
      if (held && (process.env.FAKE_AGY_COMPACT === "hang" || held.gate)) {
        result(held.id, { stopReason: "cancelled" });
        held = null;
      }
      break;
    case "session/set_config_option":
      if (message.params?.configId === "mode") mode = String(message.params.value);
      if (message.params?.configId === "model") model = String(message.params.value);
      result(message.id, { configOptions: configOptions() });
      break;
    case "session/prompt": {
      const sessionId = message.params?.sessionId;
      const answersCompact = first?.trim() === "/compact";
      if (answersCompact && process.env.FAKE_AGY_COMPACT !== "reply") {
        const how = process.env.FAKE_AGY_COMPACT ?? "";
        if (how === "exit") process.exit(4);
        if (how === "error") return failure(message.id, -32603, "compaction failed");
        if (how === "hang" || how === "hang-ignore-cancel") { held = { id: message.id, sessionId }; return; }
        if (how === "bare") return result(message.id, { stopReason: "end_turn" });
        const summary = usage(used, 500);
        if (how === "usage-after") {
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn", usage: summary } })}\n${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: used + 500, size: WINDOW } } })}\n`);
        } else {
          if (how !== "usage-only") update(sessionId, { sessionUpdate: "usage_update", used: used + 500, size: WINDOW });
          result(message.id, { stopReason: "end_turn", usage: summary });
        }
        used = 2_000;
        break;
      }
      const say = (text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      const readings = process.env.FAKE_AGY_USAGE === "1";
      const auto = process.env.FAKE_AGY_AUTO_COMPACT === "1" && used >= Number(process.env.FAKE_AGY_AUTO_COMPACT_AT ?? 0);
      const internal = "<SYSTEM_MESSAGE>a fixture internal notification</SYSTEM_MESSAGE>";
      const finish = () => result(message.id, { stopReason: "end_turn", ...(readings ? { usage: answersCompact ? usage(used - 777, 777) : usage(used - 20, 20) } : {}) });
      if (auto) update(sessionId, { sessionUpdate: "usage_update", used, size: WINDOW });
      const flow = process.env.FAKE_AGY_FLOW ?? "plain";
      if (flow === "system-only") {
        say(internal);
      } else if (flow === "system-first") {
        say(internal);
        say("Done.");
      } else {
        say("fixture reply");
        if (flow === "tool-done" || flow === "tool-system") {
          update(sessionId, { sessionUpdate: "tool_call", toolCallId: "fixture-tool", title: "fixture tool", rawInput: { command: "fixture" } });
          update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", status: "completed" });
          update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "fixture reasoning" } });
          say(flow === "tool-done" ? "Done." : internal);
        }
      }
      if (readings && !auto) {
        used += 1_000;
        update(sessionId, { sessionUpdate: "usage_update", used, size: WINDOW });
      }
      if (auto) {
        used = 2_000;
        update(sessionId, { sessionUpdate: "usage_update", used, size: WINDOW });
        if (process.env.FAKE_AGY_AUTO_COMPACT_THEN === "model") {
          model = model === accountModel ? "fixture-base-model" : accountModel;
          update(sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions() });
        }
        if (process.env.FAKE_AGY_AUTO_COMPACT_THEN === "window") update(sessionId, { sessionUpdate: "usage_update", used: used + 500, size: WINDOW * 2 });
      }
      if (process.env.FAKE_AGY_PROMPT_ERROR === "1") return failure(message.id, -32603, "fake antigravity: the upstream model call failed");
      const gate = process.env.FAKE_AGY_ANSWER_GATE;
      if (gate) {
        held = { id: message.id, sessionId, gate: true };
        const wait = setInterval(() => {
          if (held?.id !== message.id) { clearInterval(wait); return; }
          if (!existsSync(gate)) return;
          clearInterval(wait);
          held = null;
          finish();
        }, 20);
        wait.unref?.();
        break;
      }
      finish();
      break;
    }
    default:
      result(message.id, {});
  }
}).on("close", () => process.exit(0));
