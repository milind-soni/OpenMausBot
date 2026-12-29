// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Bot, InstanceInfo } from "@/state/store";
import { failedTurnTool } from "../../shared/failed-turn";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), admin: true, instances: [] as InstanceInfo[], bots: [] as Bot[] }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: {}, instances: fixture.instances, bots: fixture.bots },
    dispatch: fixture.dispatch, refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}),
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "darwin" }, localComputer: { available: true } }, ready: true }),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { FailedTurnRow } = await import("./FailedTurnRow");

const RETIRED = failedTurnTool("OpenAI has shut down the model gpt-5, so this bot can't answer with it.",
  { text: { key: "chat.notice.modelRetired", params: { provider: "OpenAI", model: "gpt-5", replacement: "gpt-6.2-sol", detail: "" } } });
const noRoute = (model: string) => failedTurnTool(`OpenCode can't use the model ${model} here, so choose another model for this bot.`,
  { text: { key: "chat.notice.modelNoRoute", params: { provider: "OpenCode", model } } });
const NO_SUCH_MODEL = failedTurnTool("upstream HTTP 404: The model `gpt-5` does not exist or you do not have access to it. (model_not_found)");
const RATE_LIMIT = failedTurnTool("OpenAI hit a rate limit (HTTP 429). Wait a minute, then run it again.");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  fixture.dispatch.mockReset();
  fixture.admin = true;
  fixture.instances = [{
    instanceId: "openai", driverKind: "openai-compat", displayName: "OpenAI", access: "api-key",
    snapshot: { state: "available", authenticated: true },
    models: { default: "gpt-6.2-sol", options: [{ id: "gpt-6.2-sol", label: "gpt-6.2-sol" }, { id: "gpt-6.1-terra", label: "gpt-6.1-terra" }] },
    capabilities: {},
  } as unknown as InstanceInfo];
  fixture.bots = [{
    id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", notifications: true, color: "green", unread: false,
    messages: [], modelSelection: { instanceId: "openai", model: "gpt-5" },
  }];
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function pickFromRow(tool: ReturnType<typeof failedTurnTool>, threadId = "thread-scout") {
  flushSync(() => root.render(createElement(FailedTurnRow, { tool, engine: fixture.instances[0], botId: "scout", threadId })));
  flushSync(() => host.querySelector<HTMLButtonElement>('[data-failed-turn-fix="model"] button')!.click());
  await settle();
  const option = [...document.querySelectorAll<HTMLElement>("button, [role=option], [role=menuitemradio]")]
    .find((element) => element.textContent?.trim().startsWith("gpt-6.2-sol"))!;
  flushSync(() => option.click());
  return fixture.dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "setModel");
}

it.each([["shut down", RETIRED], ["unknown to the provider", NO_SUCH_MODEL], ["refused by its engine", noRoute("gpt-5")]])("gives the bot itself another model when its own is %s", async (_what, tool) => {
  expect(await pickFromRow(tool)).toMatchObject({ botId: "scout", threadId: "thread-scout", updateBotDefault: true, selection: { instanceId: "openai", model: "gpt-6.2-sol" } });
});

it("gives the bot itself another model when OpenCode refuses the one typed by hand", async () => {
  fixture.bots = [{ ...fixture.bots[0]!, modelSelection: onModel("typed::chutes/gpt-5") }];
  expect(await pickFromRow(noRoute("chutes/gpt-5"))).toMatchObject({ updateBotDefault: true, selection: onModel("gpt-6.2-sol") });
});

const onModel = (model: string) => ({ instanceId: "openai", model });
const task = (threadId: string, model: string, followsBotModel: boolean) => ({ threadId, title: threadId, createdAt: 1, modelSelection: onModel(model), followsBotModel });

it.each([
  ["a conversation on a model of its own, beside a bot whose model works", RETIRED, "gpt-6.1-terra", task("side", "gpt-5", false)],
  ["the same, in the provider's words", NO_SUCH_MODEL, "gpt-6.1-terra", task("side", "gpt-5", false)],
  ["a conversation that chose the bot's own dead model for itself", RETIRED, "gpt-5", task("side", "gpt-5", false)],
  ["an old row, after the bot moved to a model that works", RETIRED, "gpt-6.1-terra", task("side", "gpt-6.1-terra", true)],
  ["the same, in the provider's words", NO_SUCH_MODEL, "gpt-6.1-terra", task("side", "gpt-6.1-terra", true)],
  ["the same, refused by its engine", noRoute("gpt-5"), "gpt-6.1-terra", task("side", "gpt-6.1-terra", true)],
])("changes only the conversation for %s", async (_what, tool, botModel, side) => {
  fixture.bots = [{ ...fixture.bots[0]!, modelSelection: onModel(botModel), tasks: [side] }];
  expect(await pickFromRow(tool, "side")).toMatchObject({ threadId: "side", updateBotDefault: false, selection: onModel("gpt-6.2-sol") });
});

it("changes only the conversation for a limit that passes, and for someone who may not change the bot", async () => {
  expect(await pickFromRow(RATE_LIMIT)).toMatchObject({ updateBotDefault: false, selection: { model: "gpt-6.2-sol" } });
  flushSync(() => root.render(null));
  fixture.dispatch.mockReset();
  fixture.admin = false;
  expect(await pickFromRow(RETIRED)).toMatchObject({ updateBotDefault: false, selection: { model: "gpt-6.2-sol" } });
});
