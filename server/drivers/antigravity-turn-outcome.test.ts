// Adapted from pingdotgg/t3code@b732621b51, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityTurnOutcome.test.ts (the error
//     payload fixtures and the cases of the two reader tests).
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { antigravityTokenPath } from "./antigravity-acp.ts";
import { antigravityAllowanceLabel, antigravityHarnessFailure, antigravityLimitFacts, antigravityQuotaFamily, antigravityTurnFailure, watchAntigravityPromptOutcome } from "./antigravity-turn-outcome.ts";
import { AntigravityDriver } from "./antigravity.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;
const NAME = "Google Gemini (Antigravity)";
const USAGE_LIMIT = `Your ${NAME} usage limit is used up. This is ${NAME}'s limit, not your MausBot plan. Wait for it to reset, or switch this bot to another AI.`;

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorText = (error: string) =>
  `\n$Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`;
// An unparsable reset timestamp must not hide the reset delay, nor a retry delay outrank it.
const QUOTA_ERROR = errorText(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorText(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const INVALID_ARGUMENT_ERROR = errorText("Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []");
const UNAVAILABLE_ERROR = errorText("Error 503, Message: The service is currently unavailable., Status: UNAVAILABLE, Details: []");
const TIMESTAMP_ERROR = errorText(
  "Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [map[metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-20T10:00:00Z] reason:QUOTA_EXHAUSTED]]",
);
// Adapted from pingdotgg/t3code@f9a3c38c505 and f68d36d8aa9 (AntigravityTurnOutcome.test.ts fixtures).
const MISSING_SIGNATURE_ERROR = errorText(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"}}, Status: INVALID_ARGUMENT, Details: []',
);
const MEDIA_BUDGET = "mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824";
const SUMMARY_MEDIA_ERROR = `pre-invocation hook: context summarization: resolving message[1110] media: ${MEDIA_BUDGET}`;
const CORRUPT_MEDIA_ERROR = errorText(
  "Error 400, Message: Unable to process input: the file or media data is empty, corrupted, or malformed., Status: INVALID_ARGUMENT, Details: []",
);
const INVALID_SIGNATURE_ERROR = errorText(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
const NOT_FOUND_ERROR = errorText("Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []");
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message", then the HTTP body.
const STATUS_NOT_FOUND_ERROR = '\u00127NOT_FOUND (code 404): Requested entity was not found.\u001a\u0080\u0001HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}';
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.";

const scratch: string[] = [];
const instances: ProviderInstance[] = [];

function profile(): { directory: string; conversations: string } {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-outcome-"));
  scratch.push(directory);
  const conversations = join(directory, "antigravity-acp", "conversations");
  mkdirSync(conversations, { recursive: true });
  return { directory, conversations };
}

function append(file: string, steps: ReadonlyArray<readonly [number, string]>): void {
  const database = new DatabaseSync(file);
  try {
    database.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
    const insert = database.prepare("INSERT INTO steps (step_type, step_payload) VALUES (?, ?)");
    for (const [type, payload] of steps) insert.run(type, Buffer.from(payload));
  } finally {
    database.close();
  }
}

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

describe("watchAntigravityPromptOutcome", () => {
  it("fails only turns whose own steps end in an upstream error", async () => {
    const { directory, conversations } = profile();
    const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
    const turn = async (steps: ReadonlyArray<readonly [number, string]>, result: object = { stopReason: "end_turn" }) => {
      const check = await watchAntigravityPromptOutcome(NAME, directory, sessionId, () => 0);
      if (steps.length) append(join(conversations, `${sessionId}.db`), steps);
      return check(result);
    };
    const input = "Run the fixture.";
    const reply = "FIXTURE_OK";

    // The first prompt creates the session log.
    expect(await turn([[USER_INPUT, input], [PLANNER_RESPONSE, reply]])).toBeUndefined();
    const quota = await turn([[USER_INPUT, input], [ERROR_MESSAGE, QUOTA_ERROR]]);
    expect(quota).toMatchObject({ acpUsageLimit: true, facts: { limitResetsAt: 3_600_000, text: { key: "chat.notice.usageLimitResets" } } });
    expect(quota!.message).toMatch(new RegExp(`^Your ${NAME.replace(/[()]/g, "\\$&")} usage limit is used up\\. It resets .+\\. This is ${NAME.replace(/[()]/g, "\\$&")}'s limit, not your MausBot plan\\. Until then, switch this bot to another AI\\.$`));
    // A turn that adds no step is not failed by the error step the turn before it left.
    expect(await turn([])).toBeUndefined();
    // The earlier error step is outside this turn.
    expect(await turn([[USER_INPUT, input], [PLANNER_RESPONSE, QUOTED_NOTICE]], { stopReason: "end_turn", usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 } }))
      .toBeUndefined();
    expect(await turn([[USER_INPUT, input], [ERROR_MESSAGE, RATE_LIMIT_ERROR]])).toMatchObject({ acpUsageLimit: false, message: `${NAME} hit a rate limit. Wait a minute, then run it again.`, facts: { limitResetsAt: 42_000 } });
    expect(await turn([[USER_INPUT, input], [ERROR_MESSAGE, errorText("Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:12m]]")]]))
      .toMatchObject({ acpUsageLimit: true, facts: { limitResetsAt: 720_000 } });
    const stamped = async (stamp: string, at: number) => {
      const check = await watchAntigravityPromptOutcome(NAME, directory, sessionId, () => at);
      append(join(conversations, `${sessionId}.db`), [[USER_INPUT, input], [ERROR_MESSAGE, TIMESTAMP_ERROR.replace("2026-11-20T10:00:00Z", stamp)]]);
      return (await check({ stopReason: "end_turn" }))!.facts.limitResetsAt;
    };
    const day = 24 * 3_600_000, noon = Date.parse("2026-11-18T12:00:00Z");
    expect(await stamped("2026-11-20T10:00:00Z", noon)).toBe(Date.parse("2026-11-20T10:00:00Z"));
    expect(await stamped("2026-11-26T12:00:00Z", noon)).toBe(noon + 8 * day);
    // A reset that is past, too far off, or no time at all falls back to the delay beside it (an hour).
    for (const stamp of ["2001-01-01T00:00:00Z", "2026-11-18T12:00:00Z", "2026-11-26T12:00:01Z", "+275760-09-13T00:00:00Z", "5", "soon"]) {
      expect(await stamped(stamp, noon)).toBe(noon + 3_600_000);
    }
    const delayed = async (delay: string) => {
      const check = await watchAntigravityPromptOutcome(NAME, directory, sessionId, () => noon);
      append(join(conversations, `${sessionId}.db`), [[USER_INPUT, input], [ERROR_MESSAGE, QUOTA_ERROR.replace("quotaResetDelay:3600s", `quotaResetDelay:${delay}`)]]);
      return (await check({ stopReason: "end_turn" }))!.facts.limitResetsAt;
    };
    expect(await delayed("192h")).toBe(noon + 8 * day);
    for (const delay of ["99999999h", "193h", "0s"]) expect(await delayed(delay)).toBeUndefined();
    const invalid = await turn([[USER_INPUT, input], [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR]]);
    expect(invalid).toMatchObject({ acpUsageLimit: false, message: `${NAME} stopped with an error (HTTP 400; ${NAME} says: "Request contains an invalid argument").` });
    expect(invalid!.facts.limitResetsAt).toBeUndefined();
    expect((await turn([[USER_INPUT, input], [ERROR_MESSAGE, UNAVAILABLE_ERROR]]))!.message)
      .toBe(`${NAME} had a temporary server problem (HTTP 503; ${NAME} says: "The service is currently unavailable"). Try again in a few minutes.`);
    expect(await turn([[USER_INPUT, input], [ERROR_MESSAGE, "no api error here"]])).toMatchObject({ acpUsageLimit: false, message: `${NAME} stopped with an error.` });
    // A completed tool keeps its usage, and the turn still fails.
    expect(await turn([[USER_INPUT, input], [PLANNER_RESPONSE, reply], [TOOL, reply], [ERROR_MESSAGE, QUOTA_ERROR]], { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 5 } }))
      .toMatchObject({ acpUsageLimit: true });
    expect(await turn([[USER_INPUT, input], [PLANNER_RESPONSE, reply]])).toBeUndefined();
    // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
    const refusal = await turn([], { stopReason: "refusal" });
    expect(refusal).toMatchObject({ acpUsageLimit: true, message: USAGE_LIMIT });
    expect(refusal!.facts.limitResetsAt).toBeUndefined();
  }, hostTimeout(60_000));

  it("reads a lost thinking signature or an undecodable media part as a broken session, a 404 by when it came, and restarts the runtime after any of them", async () => {
    const { directory, conversations } = profile();
    const sessionId = "4c2b7d1e-5472-4277-b6ee-27b2e05570a7";
    const turn = async (steps: ReadonlyArray<readonly [number, string]>) => {
      const check = await watchAntigravityPromptOutcome(NAME, directory, sessionId, () => 0);
      append(join(conversations, `${sessionId}.db`), steps);
      return check({ stopReason: "end_turn" });
    };
    expect(await turn([[USER_INPUT, "hello"], [PLANNER_RESPONSE, "fine"]])).toBeUndefined();
    for (const error of [MISSING_SIGNATURE_ERROR, INVALID_SIGNATURE_ERROR, CORRUPT_MEDIA_ERROR]) {
      expect(await turn([[USER_INPUT, "again"], [ERROR_MESSAGE, error]])).toMatchObject({
        acpSessionBroken: true, acpSessionFailure: true, acpUsageLimit: false,
        message: `${NAME}'s saved conversation can no longer be sent to the model. The next message starts a fresh ${NAME} session with this conversation's context.`,
      });
    }
    // After the model answered in this turn, a 404 in either form is a temporary edge error.
    for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
      const failure = await turn([[USER_INPUT, "go"], [PLANNER_RESPONSE, "working"], [TOOL, "ran"], [ERROR_MESSAGE, error]]);
      expect(failure).toMatchObject({ acpSessionFailure: true, message: expect.stringContaining("temporary server problem (HTTP 404") });
      expect(failure).not.toHaveProperty("acpSessionBroken");
    }
    // Before the model answered, it is an unknown or unentitled model.
    expect((await turn([[USER_INPUT, "go"], [ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR]]))!.message).toContain("stopped with an error (HTTP 404");
    expect(await turn([[USER_INPUT, "go"], [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR]])).toMatchObject({ acpSessionFailure: true });
    expect(await turn([[USER_INPUT, "go"], [ERROR_MESSAGE, QUOTA_ERROR]])).toMatchObject({ acpSessionFailure: true, acpUsageLimit: true });
  });

  it.skipIf(process.platform === "win32")("reads only this session's own unlinked log, and keeps a typed refusal", async () => {
    const { directory, conversations } = profile();
    const own = "e6aba774-5472-4277-b6ee-27b2e05570a7";
    const peer = "0d9c2b4e-1111-4222-8333-944455556666";

    // own.db links to a peer session; the peer's new error step is not this turn's.
    append(join(conversations, `${peer}.db`), [[USER_INPUT, "peer"]]);
    symlinkSync(join(conversations, `${peer}.db`), join(conversations, `${own}.db`));
    const linked = await watchAntigravityPromptOutcome(NAME, directory, own);
    append(join(conversations, `${peer}.db`), [[ERROR_MESSAGE, QUOTA_ERROR]]);
    expect(await linked({ stopReason: "end_turn" })).toBeUndefined();
    expect(await linked({ stopReason: "refusal" })).toMatchObject({ acpUsageLimit: true });

    // An unreadable log gives no evidence, but the agent's typed refusal still fails the turn.
    rmSync(join(conversations, `${own}.db`));
    writeFileSync(join(conversations, `${own}.db`), "not a database");
    const corrupt = await watchAntigravityPromptOutcome(NAME, directory, own);
    expect(await corrupt({ stopReason: "end_turn" })).toBeUndefined();
    expect(await corrupt({ stopReason: "refusal" })).toMatchObject({ acpUsageLimit: true, message: USAGE_LIMIT });
  });

  it("does not load a step that is no error, or an error step too large to read quickly", async () => {
    const { directory, conversations } = profile();
    const file = join(conversations, "big.db");
    const huge = "x".repeat(2 * 1024 * 1024);
    const turn = async (steps: ReadonlyArray<readonly [number, string]>) => {
      const check = await watchAntigravityPromptOutcome(NAME, directory, "big", () => 0);
      append(file, steps);
      return check({ stopReason: "end_turn" });
    };
    expect(await turn([[USER_INPUT, "hello"], [PLANNER_RESPONSE, huge]])).toBeUndefined();
    // The error step is the evidence; its text is not read, so the failure names no reason and no reset.
    const failure = await turn([[USER_INPUT, "hello"], [ERROR_MESSAGE, QUOTA_ERROR + huge]]);
    expect(failure).toMatchObject({ acpUsageLimit: false, message: `${NAME} stopped with an error.` });
  });

  it("holds only the models that share the quota that ran out", () => {
    expect(["gemini-3.8-flash", "gemini-4-argon", "gemini-4-argon-high", "gemini-carbon-2", "claude-sonnet-5", "gpt-6", "agy-model"].map(antigravityQuotaFamily))
      .toEqual(["gemini", "gemini-argon", "gemini-argon", "gemini-carbon", "shared", "shared", "shared"]);
    const known = ["gemini-3.8-flash", "gemini-3.8-pro", "gemini-4-argon", "claude-sonnet-5", "gpt-6"];
    expect(antigravityLimitFacts("claude-sonnet-5", known)).toEqual({ limit: "model", limitModels: ["claude-sonnet-5", "gpt-6"] });
    expect(antigravityLimitFacts("gemini-3.8-flash-high", known)).toEqual({ limit: "model", limitModels: ["gemini-3.8-flash-high", "gemini-3.8-flash", "gemini-3.8-pro"] });
    expect(antigravityLimitFacts("gemini-4-argon", known)).toEqual({ limit: "model", limitModels: ["gemini-4-argon"] });
    expect(antigravityQuotaFamily("gemini-4-neon")).toBe("gemini");
    expect(antigravityLimitFacts("gemini-4-neon", known)).toEqual({ limit: "model", limitModels: ["gemini-4-neon", "gemini-3.8-flash", "gemini-3.8-pro"] });
    expect(antigravityLimitFacts(undefined, known)).toEqual({ limit: "model" });
  });

  it("only treats an inline media overflow during history summarization as a broken session", () => {
    expect(antigravityHarnessFailure(NAME, SUMMARY_MEDIA_ERROR)).toMatchObject({ acpSessionBroken: true, acpUsageLimit: false });
    expect(antigravityHarnessFailure(NAME, MEDIA_BUDGET)).toBeUndefined();
  });

  it("reads a harness failure line on stderr that reports an exhausted quota as a usage limit, an undecodable media part as a broken session, and no other one", () => {
    const harness = (error: string) => `E1124 14:52:01.000001 4242 local_connection.py:551] harness stderr: Agent run failed: ${error}`;
    expect(antigravityHarnessFailure(NAME, harness(QUOTA_ERROR.split("\n")[1]!), 0))
      .toMatchObject({ acpUsageLimit: true, message: expect.stringContaining("usage limit is used up"), facts: { limitResetsAt: 3_600_000 } });
    expect(antigravityHarnessFailure(NAME, harness("RESOURCE_EXHAUSTED (code 429): Quota exceeded. reason:QUOTA_EXHAUSTED quotaResetDelay:38m0s]"), 0))
      .toMatchObject({ acpUsageLimit: true, facts: { limitResetsAt: 38 * 60_000 } });
    expect(antigravityHarnessFailure(NAME, harness("failed to handle call hook response: no pending hook for ID hook_request_2"), 0)).toBeUndefined();
    expect(antigravityHarnessFailure(NAME, harness(UNAVAILABLE_ERROR.split("\n")[1]!), 0)).toBeUndefined();
    expect(antigravityHarnessFailure(NAME, harness(CORRUPT_MEDIA_ERROR.split("\n")[1]!), 0))
      .toMatchObject({ acpSessionBroken: true, acpSessionFailure: true, acpUsageLimit: false, message: expect.stringContaining("starts a fresh") });
  });

  // Adapted from pingdotgg/t3code@167c6ee632 (AntigravityTurnOutcome.ts:24-28, 54-67): newer builds attach the HTTP JSON
  // body, state a reset only in the message, or name an HTTP status line where a gRPC status stood.
  it("reads a quota and its reset from the HTTP JSON body, a reset stated only as \"Resets in\", and an HTTP status line", () => {
    const step = (text: string) => ({ type: ERROR_MESSAGE, payload: new TextEncoder().encode(text), reachedModel: false });
    const jsonBody = errorText('HTTP 429 Too Many Requests\n\n{"error":{"code":429,"message":"Quota exhausted.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason": "QUOTA_EXHAUSTED","metadata":{"quotaResetDelay": "3600s","quotaResetTimeStamp": "soon"}}]}}');
    expect(antigravityTurnFailure(NAME, "end_turn", step(jsonBody), 0)).toMatchObject({ acpUsageLimit: true, facts: { limitResetsAt: 3_600_000 } });
    expect(antigravityHarnessFailure(NAME, `harness stderr: ${jsonBody.split("\n")[1]}`, 0)).toBeUndefined();
    expect(antigravityHarnessFailure(NAME, 'harness stderr: {"error":{"code":429,"details":[{"reason":"QUOTA_EXHAUSTED","metadata":{"quotaResetTimeStamp":"1970-01-01T02:00:00Z"}}]}}', 0))
      .toMatchObject({ acpUsageLimit: true, facts: { limitResetsAt: 7_200_000 } });
    expect(antigravityTurnFailure(NAME, "end_turn", step("\u00127RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Resets in 4m42s."), 0))
      .toMatchObject({ acpUsageLimit: true, facts: { limitResetsAt: 282_000 } });
    expect(antigravityTurnFailure(NAME, "end_turn", step(errorText("Error 502, Message: Bad gateway., Status: 502 Bad Gateway, Details: []")), 0))
      .toMatchObject({ acpUsageLimit: false, acpSessionFailure: true, message: expect.stringContaining("temporary server problem (HTTP 502") });
    // A typed refusal is the SDK's exhausted quota: a short retry delay beside it does not make it a rate limit.
    expect(antigravityTurnFailure(NAME, "refusal", step(RATE_LIMIT_ERROR), 0)).toMatchObject({ acpUsageLimit: true, facts: { limitResetsAt: 42_000 } });
  });

  it("names the allowance that ran out, not the whole Antigravity account", () => {
    const step = (text: string) => ({ type: ERROR_MESSAGE, payload: new TextEncoder().encode(text), reachedModel: false });
    const shared = antigravityTurnFailure(NAME, "end_turn", step(QUOTA_ERROR), 0, "UTC", "claude-sonnet-5-5")!;
    expect(shared).toMatchObject({ acpUsageLimit: true, facts: { limitResetsAt: 3_600_000, text: { key: "chat.notice.usageLimitAllowanceResets",
      params: expect.objectContaining({ provider: NAME, allowance: "Claude and GPT models" }) } } });
    expect(shared.message).toMatch(/^Your Claude and GPT models usage limit is used up on Google Gemini \(Antigravity\)\. It resets .+ \(UTC\)\. This limit belongs to Claude and GPT models, not your MausBot plan\. Until then, switch this bot to another AI\.$/);
    expect(antigravityTurnFailure(NAME, "end_turn", step(QUOTA_ERROR), 0, "UTC", "gemini-4-neon")).toMatchObject({ facts: { text: { key: "chat.notice.usageLimitAllowanceResets",
      params: expect.objectContaining({ allowance: "Gemini Models" }) } } });
    expect(antigravityAllowanceLabel("gemini-4-argon")).toBe("Gemini Argon models");
    expect(antigravityAllowanceLabel("gemini-4-carbon")).toBe("Gemini Carbon models");
    expect(antigravityAllowanceLabel(undefined)).toBeUndefined();
    expect(antigravityHarnessFailure(NAME, "RESOURCE_EXHAUSTED (code 429): Quota exceeded. reason:QUOTA_EXHAUSTED quotaResetDelay:38m0s]", 0, "gpt-6"))
      .toMatchObject({ facts: { text: { key: "chat.notice.usageLimitAllowanceResets", params: expect.objectContaining({ allowance: "Claude and GPT models" }) } } });
  });

  it("gives no failure for a session id that is no file name, a missing profile, or a log replaced during the prompt", async () => {
    const { directory, conversations } = profile();
    expect(await (await watchAntigravityPromptOutcome(NAME, directory, "../escape"))({ stopReason: "end_turn" })).toBeUndefined();
    expect(await (await watchAntigravityPromptOutcome(NAME, join(directory, "absent"), "session"))({ stopReason: "end_turn" })).toBeUndefined();
    const file = join(conversations, "session.db");
    append(file, [[USER_INPUT, "first"]]);
    const check = await watchAntigravityPromptOutcome(NAME, directory, "session");
    // Moved aside, not deleted: the first log stays on disk, so the file system cannot hand its inode to the new one.
    renameSync(file, join(conversations, "replaced.db"));
    append(file, [[USER_INPUT, "second"], [USER_INPUT, "third"], [ERROR_MESSAGE, QUOTA_ERROR]]);
    expect(await check({ stopReason: "end_turn" })).toBeUndefined();
  });
});

describe("an Antigravity turn whose reply was an upstream failure", () => {
  const TESTING = join(dirname(fileURLToPath(import.meta.url)), "..", "testing");

  async function instance(instanceId: string, steps: Array<[number, string]> | null) {
    ensureDirs();
    const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-outcome-"));
    scratch.push(directory);
    const executable = join(directory, "fake-antigravity.ts");
    const harness = join(directory, process.platform === "win32" ? "localharness_external.exe" : "localharness_external");
    copyFileSync(join(TESTING, "fake-acp-cli.ts"), executable);
    copyFileSync(join(TESTING, "fake-acp-cli.ts"), harness);
    if (process.platform !== "win32") for (const file of [executable, harness]) chmodSync(file, 0o755);
    const token = antigravityTokenPath(instanceId);
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "{}", { mode: 0o600 });
    const stepsFile = join(directory, "steps.json");
    if (steps) writeFileSync(stepsFile, JSON.stringify(steps));
    const created = await AntigravityDriver.create({
      instanceId, displayName: "Antigravity", enabled: true,
      config: { cli: executable, fullAuto: false },
      environment: { FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "gemini-3.8-flash", FAKE_ACP_AGENT_NAME: "Google Antigravity", FAKE_ACP_AGENT_VERSION: "1.5.7", FAKE_ACP_AGY_STEPS_FILE: stepsFile },
    });
    instances.push(created);
    return { created, directory, stepsFile };
  }

  it("shows the usage limit with its reset, and the next turn answers once the limit is gone", async () => {
    const { created, directory, stepsFile } = await instance("antigravity-outcome-quota", [[USER_INPUT, "hello"], [ERROR_MESSAGE, QUOTA_ERROR]]);
    const recorder = recordEvents(created.adapter);
    const before = Date.now();
    const { turnId } = await created.adapter.sendTurn({ threadId: "quota", text: "hello", model: "gemini-3.8-flash", approvalMode: "full", cwd: directory });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const events = recorder.events.filter((event) => event.turnId === turnId);
    const error = events.find((event) => event.type === "runtime.error") as { message: string; limit?: string; limitModels?: string[]; limitResetsAt?: number; text?: { key: string; params?: Record<string, unknown> } };
    expect(error.message).toMatch(/^Your Gemini Models usage limit is used up on Google Gemini \(Antigravity\)\. It resets .+\. This limit belongs to Gemini Models, not your MausBot plan\. Until then, switch this bot to another AI\.$/);
    // The quota is that model family's, not the account's: the account's other models are not held.
    expect(error).toMatchObject({ limit: "model", limitModels: expect.arrayContaining(["gemini-3.8-flash"]), text: { key: "chat.notice.usageLimitAllowanceResets",
      params: expect.objectContaining({ provider: NAME, allowance: "Gemini Models" }) } });
    expect(error.limitModels!.every((model) => model.startsWith("gemini-"))).toBe(true);
    expect(error.limitResetsAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(error.limitResetsAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "quota" });

    writeFileSync(stepsFile, JSON.stringify([[USER_INPUT, "again"], [PLANNER_RESPONSE, "fine"]]));
    const next = await created.adapter.sendTurn({ threadId: "quota", text: "again", approvalMode: "full", cwd: directory });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === next.turnId);
    const later = recorder.events.filter((event) => event.turnId === next.turnId);
    expect(later.some((event) => event.type === "runtime.error")).toBe(false);
    expect(later.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 90_000);

  it.each([
    ["signature", INVALID_SIGNATURE_ERROR],
    ["summary-media", errorText(SUMMARY_MEDIA_ERROR)],
  ])("starts the turn after a %s failure in a fresh session in a new process", async (kind, error) => {
    const { created, directory, stepsFile } = await instance(`antigravity-outcome-${kind}`, [[USER_INPUT, "hello"], [ERROR_MESSAGE, error]]);
    const rpc = join(directory, "rpc.jsonl");
    process.env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    try {
      const recorder = recordEvents(created.adapter);
      const { turnId } = await created.adapter.sendTurn({ threadId: "signature", text: "hello", model: "gemini-3.8-flash", approvalMode: "full", cwd: directory });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false });
      const started = recorder.events.find((event) => event.type === "session.started" && event.turnId === turnId) as { sessionId: string };
      writeFileSync(stepsFile, JSON.stringify([[USER_INPUT, "again"], [PLANNER_RESPONSE, "fine"]]));
      const next = await created.adapter.sendTurn({
        threadId: "signature", text: "again", approvalMode: "full", cwd: directory,
        resumeCursor: started.sessionId, recoveryText: "Person: hello\nBot: (failed)",
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === next.turnId)).toMatchObject({ ok: true });
      const calls = readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; method: string });
      const second = calls.filter((call) => call.pid !== calls[0]!.pid);
      expect(second.map((call) => call.method)).toContain("session/new");
      expect(second.map((call) => call.method)).not.toContain("session/resume");
    } finally {
      delete process.env.FAKE_ACP_RPC_APPEND_FILE;
    }
  }, 90_000);

  it("leaves a normal reply, and a runtime that keeps no log, alone", async () => {
    for (const [instanceId, steps] of [["antigravity-outcome-fine", [[USER_INPUT, "hello"], [PLANNER_RESPONSE, "fine"]]], ["antigravity-outcome-no-log", null]] as const) {
      const { created, directory } = await instance(instanceId, steps as Array<[number, string]> | null);
      const recorder = recordEvents(created.adapter);
      const { turnId } = await created.adapter.sendTurn({ threadId: instanceId, text: "hello", approvalMode: "full", cwd: directory });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      const events = recorder.events.filter((event) => event.turnId === turnId);
      expect(events.some((event) => event.type === "runtime.error")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    }
  }, 90_000);
});
