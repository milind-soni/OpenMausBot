// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), reload: vi.fn() }));
vi.mock("@/state/store", () => ({ api: fixture.api }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => fixture.dispatch }));
vi.mock("./mcp-servers", () => ({ loadMcpServers: fixture.reload }));

import { useMcpSwitch } from "./use-mcp-switch";

let host: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useMcpSwitch>;
const Probe = () => { latest = useMcpSwitch("bot/1"); return null; };
const settle = () => act(async () => { for (let turn = 0; turn < 6; turn += 1) await Promise.resolve(); });

beforeEach(async () => {
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe("the bot's own picker, sent as what was ticked", () => {
  it("sends only the tick, never the lists the page last read, and takes the bot the server answers with", async () => {
    fixture.api.mockResolvedValue({ bot: { id: "bot/1", mcpOptIns: ["vinted"] } });
    await act(async () => { await latest.send({ name: "vinted", on: true }); });
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/bot%2F1", { method: "PATCH", body: JSON.stringify({ mcpSwitch: { name: "vinted", on: true } }) });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "botPatched", bot: { id: "bot/1", mcpOptIns: ["vinted"] } });
    expect(fixture.reload).toHaveBeenCalledWith(true);
    expect(latest.error).toBeNull();
  });

  it("sends one tick at a time, so none is lost to another that was in flight", async () => {
    let finish!: (value: unknown) => void;
    fixture.api.mockImplementation(() => new Promise((done) => { finish = done; }));
    await act(async () => { void latest.send({ all: true }); });
    expect(latest.busy).toBe(true);
    await act(async () => { await latest.send({ name: "notes", on: false }); });
    expect(fixture.api).toHaveBeenCalledTimes(1);
    await act(async () => finish({ bot: { id: "bot/1" } }));
    await settle();
    expect(latest.busy).toBe(false);
  });

  it("shows the server's refusal and reads the servers again", async () => {
    fixture.api.mockRejectedValue(new Error("A bot is working right now."));
    await act(async () => { await latest.send({ name: "vinted", on: true }); });
    expect(latest.error).toBe("A bot is working right now.");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.reload).toHaveBeenCalledWith(true);
  });
});
