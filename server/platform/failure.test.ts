import { expect, it } from "vitest";
import { STOPPED_TURN_NAME } from "../../shared/client-cancel.ts";
import { failedTurnTool } from "../../shared/failed-turn.ts";
import type { Message } from "../store.ts";
import { answered, runFailure } from "./failure.ts";

type Flags = Parameters<typeof failedTurnTool>[1];
const row = (cause: string, flags?: Flags) => ({ id: "m", at: 1, role: "bot", kind: "activity", tool: failedTurnTool(cause, flags) }) as Message;

// The words the engines that take platform calls (Claude, Codex and the API-key AIs) fail a turn with.
it.each<[string, string, Flags?]>([
  ["engine_auth", "OpenAI HTTP 401: Incorrect API key provided: sk-pro**wxyz. You can find your API key at https://platform.openai.com/account/api-keys."],
  ["engine_auth", "xAI HTTP 400: Incorrect API key provided: xa***zz."],
  ["engine_auth", "No Anthropic API key — open Settings → AI → Providers."],
  ["engine_auth", "Not logged in · Please run /login", { setup: true }],
  ["engine_auth", "Codex isn't signed in on this computer. Sign in to Codex in Settings → AI → Providers, on Codex.", { setup: true }],
  ["engine_missing", "`claude` isn't installed, or isn't on this app's PATH", { setup: true }],
  ["engine_missing", "`/opt/tools/codex` isn't executable — check its file permissions", { setup: true }],
  ["model_unknown", "OpenAI HTTP 404: The model `gpt-9` does not exist or you do not have access to it."],
  ["model_unknown", "There's an issue with the selected model (claude-nope-9.1). It may not exist or you may not have access to it. Run --model to pick a different model."],
  ["model_unknown", "This model isn't available on your ChatGPT plan, so it's now hidden from this account's model list. Pick another model."],
  ["model_unknown", "OpenRouter HTTP 400: vendor/nope is not a valid model ID"],
  ["provider_limit", "OpenAI HTTP 429: Rate limit reached for gpt-5"],
  ["provider_limit", "OpenAI HTTP 429: You exceeded your current quota, please check your plan and billing details."],
  ["provider_limit", "Your Claude account is out of credits. Add credits with Claude, then run it again.", { setup: true }],
  ["provider_limit", "Your Claude weekly limit is used up. For now, switch this bot to another AI or Claude account."],
  ["provider_limit", "Your $20 of Claude credit for this month is used up. It renews on 21 Jan.", { setup: true, trialCredit: "used_up" }],
  ["provider_limit", "The AI stopped.", { limitResetsAt: 1_900_000_000_000 }],
  ["timeout", "no activity for 10 minutes — the turn was stopped"],
  ["timeout", "the command `sleep 9999` ran for 30 minutes without finishing and looks stuck — the turn was stopped"],
  ["timeout", "OpenAI request timed out after 120 seconds"],
])("reads %s from: %s", (code, cause, flags) => {
  expect(runFailure([row(cause, flags)])).toBe(code);
});

it("gives any other cause the generic code, never its words", () => {
  for (const [cause, flags] of [
    ["OpenAI HTTP 500: secret upstream trace /srv/app/keys/sk-live-123"],
    ["OpenAI HTTP 400: max_tokens is too large for model gpt-5"],
    ["turn interrupted — OpenMausBot restarted"],
    ["Claude Code 2.1.100 is too old for this model.", { setup: true, claudeUpdate: true }],
    ["engine_auth_but_not_really: tenant west's key"],
    [""],
  ] as [string, Flags?][]) expect(runFailure([row(cause, flags)]), cause).toBe("internal");
  expect(runFailure([])).toBe("internal");
});

it("reads the last failed turn, and never a failed tool step", () => {
  const step = { id: "s", at: 3, role: "bot", kind: "activity", tool: { name: "Read", ok: false, output: "HTTP 401" } } as Message;
  expect(runFailure([row("OpenAI HTTP 429: slow down"), row("OpenAI HTTP 401: no"), step])).toBe("engine_auth");
  expect(runFailure([step])).toBe("internal");
});

const words = (turnSucceeded?: boolean) => ({ id: "w", at: 1, role: "bot", kind: "text", text: "Let me look.", turnSucceeded }) as Message;
const activity = (name: string) => ({ id: "a", at: 1, role: "bot", kind: "activity", tool: { name, ok: true } }) as Message;

it.each<[boolean, string, Message[], boolean?]>([
  [true, "the bot's words", [words(), activity("Read"), words(true)]],
  [false, "a turn without words", [activity("Read")]],
  [false, "its words before a turn that failed", [words(false), activity("Read"), row("OpenAI HTTP 400: no")]],
  [false, "its words before a turn that was stopped", [words(false), activity("Read"), activity(STOPPED_TURN_NAME)]],
  [false, "its words in a turn that failed, before any line says so", [words()], true],
  [true, "its words when only a step had failed", [words(false), row("the tool call failed", { partial: true })], true],
  [true, "its words when a step had failed, whatever fails later", [words(false), row("the tool call failed", { partial: true }), row("the notes were not saved")]],
  [true, "its words after a turn that failed", [words(false), row("OpenAI HTTP 503: busy"), words()]],
  [true, "its words in a turn that succeeded, whatever fails later", [words(true), row("the notes were not saved")]],
])("answers %s for %s", (whole, _what, lines, failed = false) => {
  expect(answered(lines, failed)).toBe(whole);
});
