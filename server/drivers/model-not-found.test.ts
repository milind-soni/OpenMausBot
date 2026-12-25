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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function failedTurn({ model = "gpt-5", message = UNKNOWN, code = "model_not_found" as string | null, status = 404, url = OPENAI, listed = ["gpt-6.2-sol", "gpt-6.1-terra"] } = {}) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => String(input).endsWith("/models")
    ? Response.json({ data: listed.map((id, index) => ({ id, created: listed.length - index })) })
    : Response.json({ error: { message, type: "invalid_request_error", param: null, code } }, { status })));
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
    await recorder.until((event) => event.type === "turn.completed");
    return recorder.events.find((event) => event.type === "runtime.error") as Extract<RuntimeEvent, { type: "runtime.error" }>;
  } finally {
    recorder.stop();
    await instance.dispose();
  }
}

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
