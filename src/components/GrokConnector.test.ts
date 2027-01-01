// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: f.state, dispatch: f.dispatch }),
  api: f.api,
}));

import { setLocale } from "@/lib/i18n";
import { GrokConnectorPart } from "./GrokConnector";
import { SettingsLook } from "./SettingsPrimitives";

const LINK = "https://broker.test/mcp/move/abc";
const HANDOFFS = [
  { title: "From Claude Code: Book the dentist for Friday", state: "needs_you", botId: "chief", threadId: "t2", at: 2 },
  { title: "From Claude Code: Summarise the launch notes", state: "done", botId: "chief", threadId: "t1", at: 1 },
];

let root: Root;
let host: HTMLElement;
let on: boolean;
let reach: string;
let calls: string[];
const tick = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const shown = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
const render = async () => {
  await act(async () => root.render(createElement(SettingsLook.Provider, { value: true }, createElement(GrokConnectorPart))));
  await tick();
};

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("ogb", { remoteClient: { active: false } });
  on = false;
  reach = "connected";
  calls = [];
  f.dispatch.mockReset();
  f.state = { config: {}, bots: [{ id: "chief", name: "MausBot", threadId: "t0", tasks: [{ threadId: "t1" }, { threadId: "t2" }] }], groups: [] };
  f.api.mockReset();
  f.api.mockImplementation(async (path: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (init?.method === "POST") on = true;
    if (init?.method === "DELETE") on = false;
    return { available: true, ...(on ? { link: { url: LINK, reach } } : {}), arrived: [], handoffs: HANDOFFS };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Settings → Import & export: MausBot MCP", () => {
  it("is off until turned on, then shows the link, its Copy and where to paste it, and turns off", async () => {
    await render();
    expect(shown()).toContain("MausBot MCP");
    expect(shown()).toContain("Lets your agents, like Claude Code, Codex, Cursor or Grok Bot, hand tasks to MausBot.");
    expect(host.querySelector('input[aria-label="Your MCP link"]')).toBeNull();
    await act(async () => button("Get the link")!.click());
    await tick();
    expect(shown()).toContain("On. The link never changes, so you add it to your agent once.");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Your MCP link"]')!.value).toBe(LINK);
    expect(button("Copy the link")).toBeDefined();
    expect(shown()).toContain("claude mcp add --transport http mausbot <your link>");
    await act(async () => button("Turn off")!.click());
    await tick();
    expect(calls.at(-1)).toBe("DELETE /api/setup-import/grok/connector");
    expect(host.querySelector('input[aria-label="Your MCP link"]')).toBeNull();
    expect(button("Get the link")).toBeDefined();
  });

  it("asks for no arrivals: the move shows those", async () => {
    await render();
    expect(calls[0]).toBe(`GET /api/setup-import/grok/connector?after=${Number.MAX_SAFE_INTEGER}`);
  });

  it("asks once for the person, then keeps asking in the background", async () => {
    vi.useFakeTimers();
    try {
      await act(async () => root.render(createElement(SettingsLook.Provider, { value: true }, createElement(GrokConnectorPart))));
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(f.api.mock.calls.map(([, init]) => (init as { background?: boolean }).background ?? false)).toEqual([false, true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the last tasks handed off by title and state, and a click opens that chat", async () => {
    await render();
    const rows = [...host.querySelectorAll<HTMLButtonElement>("[data-grok-handoff]")];
    expect(rows.map((row) => row.textContent)).toEqual(["From Claude Code: Book the dentist for FridayNeeds you", "From Claude Code: Summarise the launch notesDone"]);
    expect(shown()).toContain("Tasks from your agents");
    await act(async () => rows[1]!.click());
    expect(f.dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "switchTask", botId: "chief", threadId: "t1" }, { type: "revealThread", threadId: "t1" }]);
  });

  it("says when agents can't reach the app, with the link still shown", async () => {
    on = true;
    reach = "connecting";
    await render();
    expect(shown()).toContain("On, but MausBot can't get online right now, so your agents can't reach it. It keeps trying, and the link stays the same.");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Your MCP link"]')!.value).toBe(LINK);
    expect(button("Use it here")).toBeUndefined();
  });

  it("offers to take the link back when another copy of the app took it", async () => {
    on = true;
    reach = "elsewhere";
    await render();
    expect(shown()).toContain("Another copy of MausBot is using this link, so what your agents send goes there.");
    reach = "connected";
    await act(async () => button("Use it here")!.click());
    await tick();
    expect(calls.at(-1)).toBe("POST /api/setup-import/grok/connector");
    expect(button("Use it here")).toBeUndefined();
    expect(button("Turn off")).toBeDefined();
  });

  it("says so when the link cannot be made", async () => {
    await render();
    f.api.mockImplementation(async (_path: string, init?: { method?: string }) => {
      if (init?.method === "POST") throw new Error("502");
      return { available: true, arrived: [], handoffs: [] };
    });
    await act(async () => button("Get the link")!.click());
    await tick();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't make the link. Check that you're online and try again.");
  });

  it("shows nothing when this app has no connected-apps service to make the link", async () => {
    f.api.mockImplementation(async () => ({ available: false, arrived: [], handoffs: [] }));
    await render();
    expect(host.innerHTML).toBe("");
  });

  it.each([
    ["inside the app", () => vi.stubGlobal("ogb", { remoteClient: { active: true } })],
    ["in a browser", () => vi.stubGlobal("ogb", undefined)],
  ])("on My Cloud's page %s, makes the link on My Cloud itself", async (_where, place) => {
    place();
    f.state = { ...f.state, config: { cloudHome: true } };
    await render();
    await act(async () => button("Get the link")!.click());
    await tick();
    expect(calls.at(-1)).toBe("POST /api/setup-import/grok/connector");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Your MCP link"]')!.value).toBe(LINK);
    expect(host.querySelector("[data-settings-inert]")).toBeNull();
  });

  it.each([
    ["inside the app", () => vi.stubGlobal("ogb", { remoteClient: { active: true } })],
    ["in a browser", () => vi.stubGlobal("ogb", undefined)],
  ])("on a self-hosted server %s when the server allows the web MCP link, creates and turns off the link", async (_where, place) => {
    place();
    f.state = { ...f.state, config: { mcpLink: true } };
    await render();
    await act(async () => button("Get the link")!.click());
    await tick();
    expect(calls.at(-1)).toBe("POST /api/setup-import/grok/connector");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Your MCP link"]')!.value).toBe(LINK);
    expect(host.querySelector("[data-settings-inert]")).toBeNull();
    await act(async () => button("Turn off")!.click());
    await tick();
    expect(calls.at(-1)).toBe("DELETE /api/setup-import/grok/connector");
    expect(host.querySelector('input[aria-label="Your MCP link"]')).toBeNull();
  });

  it.each([
    ["a browser", () => vi.stubGlobal("ogb", undefined)],
    ["a team's Cloud", () => { f.state = { ...f.state, config: { cloudHome: true, team: { name: "Acme" } } }; }],
    ["another computer it drives", () => vi.stubGlobal("ogb", { remoteClient: { active: true } })],
  ])("on %s, keeps the row and says where to get the link, without asking this server", async (_where, place) => {
    place();
    await render();
    expect(f.api).not.toHaveBeenCalled();
    expect(shown()).toContain("MausBot MCP");
    expect(shown()).toContain("Your link comes from the MausBot desktop app on your computer. Open Settings for This computer there, then Import & export.");
    expect(host.querySelector("[data-settings-inert]")).not.toBeNull();
  });
});
