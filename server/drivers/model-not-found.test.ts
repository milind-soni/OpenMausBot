import { afterEach, expect, it, vi } from "vitest";

import { failedTurnCause, failedTurnTool } from "../../shared/failed-turn.ts";
import { settingFix } from "../../shared/setting-fixes.ts";
import { chatNotice, type ChatNoticeKey } from "../chat-notices.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { runFailure } from "../platform/failure.ts";
import { refusesModel } from "../quick-model-fallback.ts";
import type { Message } from "../store.ts";
import { recordEvents } from "../testing/events.ts";
import { httpStatusOf } from "./engine-errors.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import { classifyError } from "./retry.ts";

const OPENAI = "https://api.openai.com/v1";
const UNKNOWN = "The model `gpt-5` does not exist or you do not have access to it.";
const DEPRECATED = "The model `gpt-5` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations";
const RETIRED = "OpenAI has shut down the model gpt-5, so this bot can't answer with it. OpenAI names gpt-6.2-sol as its replacement. Choose that or another model for this bot.";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ANSWER = () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream" } });

/** `listed` is null for a key that may not list models; `refusals` of the first requests are refused, the rest answered. */
async function turn({ model = "gpt-5", message = UNKNOWN, code = "model_not_found" as string | null, status = 404, url = OPENAI, listed = ["gpt-6.2-sol", "gpt-6.1-terra"] as string[] | null, refusals = Infinity } = {}) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("FAKE_OPENAI_COMPAT_RETRY_SCALE", "0.001");
  let left = refusals;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => String(input).endsWith("/models")
    ? listed ? Response.json({ data: listed.map((id, index) => ({ id, created: listed.length - index })) }) : new Response(null, { status: 403 })
    : left-- > 0 ? Response.json({ error: { message, type: "invalid_request_error", param: null, code } }, { status }) : ANSWER()));
  const own = url === OPENAI;
  const instance = await OpenAICompatDriver.create({
    instanceId: "fixture", displayName: own ? "OpenAI" : "Office gateway", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url, apiKeyEnv: "OMB_OPENAI_API_KEY", ...(own ? { catalog: "openai" } : {}) }),
    environment: { OMB_OPENAI_API_KEY: "sk-fixture" },
  });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.refreshModels?.();
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi", model });
    const completed = await recorder.until((event) => event.type === "turn.completed") as Extract<RuntimeEvent, { type: "turn.completed" }>;
    const error = recorder.events.find((event) => event.type === "runtime.error") as Extract<RuntimeEvent, { type: "runtime.error" }>;
    return { ok: completed.ok, error };
  } finally {
    recorder.stop();
    await instance.dispose();
  }
}

const failedTurn = async (at?: Parameters<typeof turn>[0]) => (await turn(at)).error;

const runFailureOf = (error: Awaited<ReturnType<typeof failedTurn>>) =>
  runFailure([{ id: "m", at: 1, role: "bot", kind: "activity", tool: failedTurnTool(error.message, error) } as Message]);

it.each([
  [UNKNOWN, `${RETIRED} (HTTP 404; OpenAI says: "The model \`gpt-5\` does not exist or you do not have access to it")`],
  [DEPRECATED, `${RETIRED} (HTTP 404; OpenAI says: "${DEPRECATED}")`],
])("tells the person OpenAI shut the model down and what replaces it: %s", async (message, words) => {
  const error = await failedTurn({ message });
  const row = failedTurnTool(error.message, error);
  expect(failedTurnCause(row.name)).toBe(words);
  expect(row).toMatchObject({ nameCode: "chat.notice.modelRetired", nameParams: { provider: "OpenAI", model: "gpt-5", replacement: "gpt-6.2-sol" } });
  expect(chatNotice(row.nameCode as ChatNoticeKey, row.nameParams)).toBe(words);
  expect(settingFix(row)).toBe("model");
});

it("stays a refused model for the SDK, the retry policy, the server log and a quick turn", async () => {
  const error = await failedTurn();
  expect(runFailureOf(error)).toBe("model_unknown");
  expect(classifyError({ text: error.message })).toEqual({ transient: false, reason: "unknown_model" });
  expect(httpStatusOf(error.message)).toBe(404);
  expect(refusesModel(error.message, "gpt-5")).toBe(true);
});

it("names the replacement for a key that may not list models too", async () => {
  expect((await failedTurn({ listed: null })).text).toMatchObject({ key: "chat.notice.modelRetired", params: { model: "gpt-5", replacement: "gpt-6.2-sol" } });
});

it.each([503, 429])("waits out a gateway that answers HTTP %i with the same code while its model is only busy", async (status) => {
  const busy = { url: "https://llm.example.test/v1", model: "gpt-5.6-sol", message: "No available channel for model gpt-5.6-sol", status };
  expect(await turn({ ...busy, refusals: 1 })).toEqual({ ok: true, error: undefined });
});

it.each([
  ["a name OpenAI never had", { model: "gpt-55" }],
  ["a replacement this key can't use", { listed: ["gpt-6-luna"] }],
  ["another provider's model with the same name", { url: "https://llm.example.test/v1" }],
])("keeps the provider's words, with the way to another model, for %s", async (_what, at) => {
  const error = await failedTurn(at);
  expect(error).toMatchObject({ message: `upstream HTTP 404: ${UNKNOWN} (model_not_found)` });
  expect(error.text).toBeUndefined();
  expect(settingFix(failedTurnTool(error.message, error))).toBe("model");
  expect(runFailureOf(error)).toBe("model_unknown");
  expect(classifyError({ text: error.message })).toEqual({ transient: false, reason: "unknown_model" });
});

it("names no replacement before the day of the shutdown", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-13T23:59:00Z") });
  expect((await failedTurn({ model: "gpt-4o", listed: ["gpt-6-luna"] })).text).toBeUndefined();
  vi.setSystemTime(new Date("2027-01-14T00:00:00Z"));
  expect((await failedTurn({ model: "gpt-4o", listed: ["gpt-6-luna"] })).text).toMatchObject({ key: "chat.notice.modelRetired", params: { replacement: "gpt-6-luna" } });
});

it.each([
  ["a 404 without that code", { message: "Not found", code: null }],
  ["a model the organization must be verified for", { message: "The model `gpt-5` needs a verified organization.", code: "organization_not_verified", status: 403 }],
])("offers no other model for %s", async (_what, at) => {
  const error = await failedTurn(at);
  expect(error.text).toBeUndefined();
  expect(settingFix(failedTurnTool(error.message, error))).toBeNull();
});
