// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mcpSelectionAllows, type McpBotSelection } from "../../shared/mcp-bot-access";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), reload: vi.fn() }));
vi.mock("@/state/store", () => ({ api: fixture.api }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => fixture.dispatch }));
vi.mock("./mcp-servers", () => ({ loadMcpServers: fixture.reload }));

import { useMcpSwitch } from "./use-mcp-switch";

type Selection = McpBotSelection & { id: string };
const SERVERS = [{ name: "notes", enabled: true }, { name: "docs", enabled: true }, { name: "vinted", enabled: true, optIn: true }];
const EVERY_BOT: Selection = { id: "bot/1" };

/** The requests as they were asked, each open until the test answers it. */
let asked: Array<{ path: string; method?: string; timeoutMs?: number; body: unknown; resolve: (value: unknown) => void; reject: (cause: Error) => void }>;
let host: HTMLDivElement;
let root: Root;
let page: ReturnType<typeof useMcpSwitch>;
let other: ReturnType<typeof useMcpSwitch>;
const Page = () => { page = useMcpSwitch(); return null; };
const Other = () => { other = useMcpSwitch(); return null; };
const show = (...pages: Array<() => null>) => act(async () => root.render(pages.map((each, at) => createElement(each, { key: at }))));
const settle = async (change: () => void) => { await act(async () => { change(); for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); }); };
const answer = (at: number, bot: object) => settle(() => asked[at]!.resolve({ bot }));
const refuse = (at: number, message: string) => settle(() => asked[at]!.reject(new Error(message)));
const bodies = () => asked.map(({ body }) => body);
const on = (bot: Selection) => SERVERS.filter((server) => mcpSelectionAllows(page.shown(bot, SERVERS), server)).map(({ name }) => name);

beforeEach(async () => {
  vi.clearAllMocks();
  asked = [];
  fixture.api.mockImplementation((path: string, init: RequestInit & { timeoutMs?: number }) => new Promise((resolve, reject) => {
    asked.push({ path, method: init.method, timeoutMs: init.timeoutMs, body: JSON.parse(String(init.body)), resolve, reject });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await show(Page);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe("a bot's server switch", () => {
  it("sends only the click, never the lists the page last read, and takes the bot the server answers with", async () => {
    await settle(() => page.send("bot/1", { name: "vinted", on: true }));
    expect(asked).toMatchObject([{ path: "/api/bots/bot%2F1", method: "PATCH", body: { mcpSwitch: { name: "vinted", on: true } } }]);
    await answer(0, { id: "bot/1", mcpOptIns: ["vinted"] });
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "botPatched", bot: { id: "bot/1", mcpOptIns: ["vinted"] } });
    expect(fixture.reload).toHaveBeenCalledWith(true);
    expect(page.error).toBeNull();
  });

  it("keeps a click made while another is being saved, sends it next, and shows both until they are saved", async () => {
    expect(on(EVERY_BOT)).toEqual(["notes", "docs"]);
    await settle(() => { page.send("bot/1", { name: "docs", on: false }); page.send("bot/1", { name: "vinted", on: true }); });
    expect(bodies()).toEqual([{ mcpSwitch: { name: "docs", on: false } }]);
    expect(on(EVERY_BOT)).toEqual(["notes", "vinted"]);

    const first: Selection = { id: "bot/1", mcpServers: ["notes"] };
    await answer(0, first);
    expect(bodies()).toEqual([{ mcpSwitch: { name: "docs", on: false } }, { mcpSwitch: { name: "vinted", on: true } }]);
    expect(on(first)).toEqual(["notes", "vinted"]);

    const both: Selection = { id: "bot/1", mcpServers: ["notes", "vinted"] };
    await answer(1, both);
    expect(page.shown(both, SERVERS), "nothing waits: the bot as it is").toBe(both);
  });

  it("shows Use all at once, with the selected-only servers the bot had, and leaves other bots as they are", async () => {
    await settle(() => page.send("bot/1", { all: true }));
    expect(on({ id: "bot/1", mcpServers: ["vinted"] })).toEqual(["notes", "docs", "vinted"]);
    const another: Selection = { id: "bot/2", mcpServers: ["vinted"] };
    expect(page.shown(another, SERVERS)).toBe(another);
    await answer(0, { id: "bot/1", mcpOptIns: ["vinted"] });
  });

  it("puts a refused switch back, says why, reads the servers again, and sends the next click", async () => {
    await settle(() => page.send("bot/1", { name: "vinted", on: true }));
    await refuse(0, "A bot is working right now.");
    expect(page.error).toBe("A bot is working right now.");
    expect(on(EVERY_BOT)).toEqual(["notes", "docs"]);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.reload).toHaveBeenCalledWith(true);

    await settle(() => page.send("bot/1", { name: "docs", on: false }));
    expect(page.error).toBeNull();
    expect(bodies().at(-1)).toEqual({ mcpSwitch: { name: "docs", on: false } });
    await answer(1, { id: "bot/1", mcpServers: ["notes"] });
  });

  it("gives up on a click that gets no answer, says so in plain words, and sends the next one", async () => {
    await settle(() => { page.send("bot/1", { name: "docs", on: false }); page.send("bot/1", { name: "vinted", on: true }); });
    expect(asked).toMatchObject([{ timeoutMs: 30_000 }]);
    await refuse(0, "signal timed out");
    expect(page.error).not.toContain("signal");
    expect(on(EVERY_BOT)).toEqual(["notes", "docs", "vinted"]);
    expect(bodies()).toHaveLength(2);
    await answer(1, { id: "bot/1", mcpOptIns: ["vinted"] });
  });

  it("sends the clicks of two pages one after another, and says a refusal only where it was clicked", async () => {
    await show(Page, Other);
    await settle(() => { page.send("bot/1", { name: "docs", on: false }); other.send("bot/2", { name: "docs", on: false }); });
    expect(asked.map(({ path }) => path)).toEqual(["/api/bots/bot%2F1"]);
    await answer(0, { id: "bot/1", mcpServers: ["notes"] });
    expect(asked.map(({ path }) => path)).toEqual(["/api/bots/bot%2F1", "/api/bots/bot%2F2"]);
    await refuse(1, "A bot is working right now.");
    expect([page.error, other.error]).toEqual([null, "A bot is working right now."]);
  });

  it("still saves a click whose page was left, and says a refusal for the whole app", async () => {
    await settle(() => { page.send("bot/1", { name: "docs", on: false }); page.send("bot/1", { name: "vinted", on: true }); });
    await show();
    await answer(0, { id: "bot/1", mcpServers: ["notes"] });
    expect(bodies()).toHaveLength(2);
    await refuse(1, "A bot is working right now.");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "error", message: "A bot is working right now." });
  });
});
