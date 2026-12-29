// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { McpAccessRow, McpAccessView } from "@/lib/mcp-server-access";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeApiError extends Error {
  constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) { super(message); }
}
const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: fixture.api }));

import { McpServerBotAccess } from "./McpServerBotAccess";

const row = (id: string, extra: Partial<McpAccessRow> = {}): McpAccessRow => ({
  id, name: id.toUpperCase(), hidden: false, busy: false, inherits: true, selected: false, status: "not-selected", editable: true, ...extra,
});
const view = (extra: Partial<McpAccessView> = {}): McpAccessView => ({
  enabled: true, optIn: true, pending: false, newBots: false, templateDecides: false, state: { kind: "selected", bots: 3, selected: 1 }, fingerprint: "f1",
  bots: [row("ada", { selected: true, status: "on" }), row("ben"), row("cy")], ...extra,
});

let host: HTMLDivElement;
let root: Root;
let reads: McpAccessView[];
const settle = () => act(async () => { for (let turn = 0; turn < 8; turn += 1) await Promise.resolve(); });
const button = (label: string) => [...host.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
const click = async (label: string) => { await act(async () => button(label)!.click()); await settle(); };
const mode = async (label: string) => { await act(async () => ([...host.querySelectorAll("label")].find((element) => element.textContent?.startsWith(label))!.querySelector("input") as HTMLInputElement).click()); await settle(); };
const tick = async (selector: string) => { await act(async () => host.querySelector<HTMLInputElement>(selector)!.click()); await settle(); };
const mount = async (props: Record<string, unknown> = {}) => {
  await act(async () => root.render(createElement(McpServerBotAccess, { server: "vinted", enabled: true, summary: { state: { kind: "selected", bots: 3, selected: 1 }, newBots: false, templateDecides: false, pending: false }, ...props })));
  await settle();
};
const summary = () => host.querySelector("[data-mcp-access-summary]")!.textContent;
const posts = () => fixture.api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST").map(([path, init]) => [path, JSON.parse(String((init as RequestInit).body))]);

beforeEach(() => {
  setLocale("en");
  reads = [view()];
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (!init?.method) return reads[0];
    throw new Error(`unexpected ${init.method} ${path}`);
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe("the Bots section of a server", () => {
  it("says who has it in each of the four states, and while the server is off", async () => {
    const states: Array<[McpAccessView["state"], string]> = [
      [{ kind: "all", bots: 7 }, "All bots · new bots get it"],
      [{ kind: "most", bots: 7, selected: 5, withoutIt: ["bo", "cy"] }, "5 of 7 bots · fixed list without it: 2 · new bots get it"],
      [{ kind: "selected", bots: 7, selected: 1 }, "Selected bots · 1 of 7 · new bots don't get it"],
      [{ kind: "none", bots: 7 }, "No bots · new bots don't get it"],
    ];
    for (const [state, text] of states) {
      await mount({ summary: { state, newBots: state.kind === "all" || state.kind === "most", templateDecides: false, pending: false }, enabled: true });
      expect(summary(), state.kind).toBe(text);
    }
    await mount({ enabled: false });
    expect(summary()).toBe("Off. When on: Selected bots · 1 of 3 · new bots don't get it");
    await mount({ summary: { state: { kind: "all", bots: 2 }, newBots: true, templateDecides: true, pending: false } });
    expect(summary()).toContain("new bots follow the new-bot template");
  });

  it("reads the bots only when Change is pressed", async () => {
    await mount();
    expect(fixture.api).not.toHaveBeenCalled();
    await click("Change");
    expect(fixture.api).toHaveBeenCalledWith("/api/mcp/servers/vinted/bots");
    expect(host.querySelector("[data-mcp-access-sheet]")).not.toBeNull();
  });

  it("shows why a row cannot be edited, instead of a way to edit it", async () => {
    await mount({ summary: { state: { kind: "all", bots: 1 }, newBots: true, templateDecides: false, pending: false, locked: "owned" } });
    expect(host.querySelector("[data-mcp-access-locked]")!.textContent).toContain("belongs to one bot");
    expect(button("Change")).toBeUndefined();
    for (const lock of ["person", "elsewhere", "policy"] as const) {
      await mount({ summary: { state: { kind: "all", bots: 1 }, newBots: true, templateDecides: false, pending: false, locked: lock } });
      expect(host.querySelector("[data-mcp-access-locked]")).not.toBeNull();
    }
  });

  it("lists who gains and who loses access, and says no other server changes, before saving", async () => {
    reads = [view()];
    await mount();
    await click("Change");
    await tick('[data-mcp-bot-row="ada"] input');
    await tick('[data-mcp-bot-row="ben"] input');
    await click("Review this change");
    const review = host.querySelector("[data-mcp-access-review]")!.textContent!;
    expect(review).toContain("Gets access: BEN");
    expect(review).toContain("Loses access: ADA");
    expect(review).toContain("No bot's other servers change.");
    expect(posts()).toEqual([]);
  });

  it("notes a bot that is working, and a bot the caller may not change blocks the save", async () => {
    reads = [view({ bots: [row("ada", { selected: true, status: "on", busy: true }), row("ben", { editable: false }), row("cy")] })];
    await mount();
    await click("Change");
    expect(host.querySelector("[data-mcp-bot-busy]")!.textContent).toBe("Working now. Applies from its next turn.");
    expect(host.querySelector('[data-mcp-bot-row="ben"]')!.textContent).toContain("You can't change this bot's settings.");
    expect(host.querySelector<HTMLInputElement>('[data-mcp-bot-row="ben"] input')!.disabled).toBe(true);
    await mode("No bots");
    await click("Review this change");
    expect(host.querySelector("[data-mcp-access-review]")!.textContent).toContain("ADA: Working now");
  });

  it("saves the request with the fingerprint it read, then offers Undo and puts the state back", async () => {
    const after = view({ fingerprint: "f2", state: { kind: "none", bots: 3 }, bots: [row("ada"), row("ben"), row("cy")] });
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (!init?.method) return reads[0];
      if (path.endsWith("/bots/undo")) return reads[0];
      return { ...after, written: ["server", "bot:ada", "server"], undo: "token-1" };
    });
    const onChanged = vi.fn();
    await mount({ onChanged });
    await click("Change");
    await mode("No bots");
    await click("Review this change");
    await click("Save");
    expect(posts()).toEqual([["/api/mcp/servers/vinted/bots", { mode: "none", fingerprint: "f1" }]]);
    expect(host.textContent).toContain("Saved. Bots get the change from their next turn.");
    expect(onChanged).toHaveBeenCalled();
    reads = [after];
    await click("Change");
    await click("Cancel");
    expect(button("Undo")).toBeDefined();
    await click("Undo");
    expect(posts().at(-1)).toEqual(["/api/mcp/servers/vinted/bots/undo", { token: "token-1" }]);
    expect(host.textContent).toContain("Undone.");
    expect(button("Undo")).toBeUndefined();
  });

  it("shows the server's message and the current state when a save fails, and a stale save leaves the newer state", async () => {
    const newer = view({ fingerprint: "f9", state: { kind: "most", bots: 3, selected: 2, withoutIt: ["cy"] }, bots: [row("ada", { selected: true }), row("ben", { selected: true }), row("cy")] });
    fixture.api.mockImplementation(async (_path: string, init?: RequestInit) => {
      if (!init?.method) return reads[0];
      throw new FakeApiError("These bots changed since you opened this.", 409, { code: "stale", view: newer });
    });
    await mount();
    await click("Change");
    await mode("No bots");
    await click("Review this change");
    await click("Save");
    expect(host.textContent).toContain("These bots changed while you were choosing. Nothing was saved; the current selection is shown.");
    expect(host.querySelector("[data-mcp-access-sheet]")).toBeNull();
    expect(summary()).toContain("2 of 3 bots");
  });

  it("tells the person the server stays off when saving stopped part way", async () => {
    fixture.api.mockImplementation(async (_path: string, init?: RequestInit) => {
      if (!init?.method) return reads[0];
      throw new FakeApiError("Saving stopped part way (disk full).", 500, { code: "partial", view: view({ enabled: false }) });
    });
    await mount();
    await click("Change");
    await mode("No bots");
    await click("Review this change");
    await click("Save");
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("This server stays off until the selection is finished");
    expect(summary()).toContain("Off. When on:");
  });

  it("keeps Undo to press again after it stopped part way, and says the server stays off until then", async () => {
    let stopped = false;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (!init?.method) return reads[0];
      if (!path.endsWith("/bots/undo")) return { ...view({ fingerprint: "f2", state: { kind: "none", bots: 3 }, bots: [row("ada"), row("ben"), row("cy")] }), undo: "token-1" };
      if (stopped) return reads[0];
      stopped = true;
      throw new FakeApiError("Undo stopped part way (disk full).", 500, { code: "partial", undo: "token-1", view: view({ enabled: false, pending: true }) });
    });
    await mount();
    await click("Change");
    await mode("No bots");
    await click("Review this change");
    await click("Save");
    await click("Undo");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Undo stopped part way. This server stays off until you press Undo again or save a selection.");
    expect(host.querySelector("[data-mcp-access-pending]")).not.toBeNull();
    await click("Undo");
    expect(posts().slice(1)).toEqual([1, 2].map(() => ["/api/mcp/servers/vinted/bots/undo", { token: "token-1" }]));
    expect(host.textContent).toContain("Undone.");
    expect(host.querySelector("[data-mcp-access-pending]")).toBeNull();
    expect(button("Undo")).toBeUndefined();
  });

  it("refuses an empty Selected bots list before asking the server", async () => {
    reads = [view({ optIn: false, state: { kind: "all", bots: 3 }, bots: [row("ada", { selected: true, status: "on" }), row("ben", { selected: true }), row("cy", { selected: true })] })];
    await mount();
    await click("Change");
    await mode("Selected bots");
    expect(host.textContent).not.toContain("Tick at least one bot");
    for (const id of ["ada", "ben", "cy"]) if (host.querySelector<HTMLInputElement>(`[data-mcp-bot-row="${id}"] input`)!.checked) await tick(`[data-mcp-bot-row="${id}"] input`);
    expect(host.textContent).toContain("Tick at least one bot, or choose No bots.");
    expect(button("Review this change")!.disabled).toBe(true);
  });
});

describe("batch 5: the editor as a person uses it", () => {
  const legacy = () => view({ optIn: false, state: { kind: "most", bots: 3, selected: 2, withoutIt: ["ben"] },
    bots: [row("ada", { selected: true, status: "on" }), row("ben", { inherits: false }), row("cy", { selected: true, status: "on" })] });

  it("shows a legacy server's partial state as it is, and lets All bots be reviewed with the bots that would gain it", async () => {
    reads = [legacy()];
    await mount({ summary: { state: { kind: "most", bots: 3, selected: 2, withoutIt: ["ben"] }, newBots: true, templateDecides: false, pending: false } });
    await click("Change");
    expect([...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')].some((radio) => radio.checked), "no radio claims a state that is not true").toBe(false);
    expect(host.querySelector("[data-mcp-current]")!.textContent).toContain("BEN");
    expect(host.querySelector("[data-mcp-access-why]"), "nothing is chosen yet, so nothing is said of a choice").toBeNull();
    expect(button("Review this change")!.disabled).toBe(true);
    await mode("All bots");
    expect(button("Review this change")!.disabled).toBe(false);
    await click("Review this change");
    expect(host.querySelector("[data-mcp-access-review]")!.textContent).toContain("Gets access: BEN");
    await click("Save");
    expect(posts()).toEqual([["/api/mcp/servers/vinted/bots", { mode: "all", fingerprint: "f1" }]]);
  });

  it("still opens, with the draft from the same read, when the list was refreshed while the read was in flight", async () => {
    let resolve!: (value: McpAccessView) => void;
    fixture.api.mockImplementation((_path: string, init?: RequestInit) => (init?.method ? Promise.reject(new Error("unexpected")) : new Promise<McpAccessView>((done) => { resolve = done; })));
    await mount();
    await act(async () => button("Change")!.click());
    await mount({ summary: { state: { kind: "selected", bots: 3, selected: 2 }, newBots: false, templateDecides: false, pending: false } });
    await act(async () => resolve(view({ fingerprint: "f7" })));
    await settle();
    expect(host.querySelector("[data-mcp-access-sheet]"), "the sheet is not lost").not.toBeNull();
    await mode("No bots");
    expect(button("Review this change")!.disabled).toBe(false);
  });

  it("keeps Change to press again when the read that a refresh outdated then fails", async () => {
    let fail!: (error: Error) => void;
    fixture.api.mockImplementation(() => new Promise<McpAccessView>((_done, reject) => { fail = reject; }));
    await mount();
    await act(async () => button("Change")!.click());
    await mount({ summary: { state: { kind: "selected", bots: 3, selected: 2 }, newBots: false, templateDecides: false, pending: false } });
    await act(async () => fail(new Error("offline")));
    await settle();
    expect(button("Change"), "the way back in is still there").toBeDefined();
    expect(button("Change")!.disabled).toBe(false);
  });

  it("explains a blocked choice beside the disabled Review button, naming only bots the server listed", async () => {
    reads = [view({ bots: [row("ada", { selected: true, status: "on" }), row("ben", { editable: false }), row("cy")] })];
    await mount();
    await click("Change");
    await mode("All bots");
    const review = button("Review this change")!;
    expect(review.disabled).toBe(true);
    const why = host.querySelector("[data-mcp-access-why]")!;
    expect(why.textContent).toBe("You can't change BEN, so nothing can be saved.");
    expect(review.getAttribute("aria-describedby")).toBe(why.id);
    await mode("No bots");
    expect(host.querySelector("[data-mcp-access-why]"), "nothing to explain once the choice is allowed").toBeNull();
    expect(button("Review this change")!.disabled).toBe(false);
  });

  it("moves keyboard focus into the editor, onto the changes when they are reviewed, and back to Change when it closes", async () => {
    await mount();
    const change = button("Change")!;
    const controlled = document.getElementById(change.getAttribute("aria-controls")!)!;
    expect(change.getAttribute("aria-expanded")).toBe("false");
    expect(controlled.hidden).toBe(true);
    await click("Change");
    const sheet = host.querySelector("[data-mcp-access-sheet]")!;
    expect(button("Change")).toBe(change);
    expect(change.getAttribute("aria-expanded")).toBe("true");
    expect(controlled.hidden).toBe(false);
    expect(controlled.contains(sheet)).toBe(true);
    expect(sheet.contains(document.activeElement), "focus went into the editor").toBe(true);
    await mode("No bots");
    await click("Review this change");
    expect(document.activeElement).toBe(host.querySelector("[data-mcp-access-review]"));
    await click("Cancel");
    expect(host.querySelector("[data-mcp-access-sheet]")).toBeNull();
    expect(change.getAttribute("aria-expanded")).toBe("false");
    expect(controlled.hidden).toBe(true);
    expect(document.activeElement).toBe(button("Change"));
  });

  it("closes the editor with Escape and gives focus back", async () => {
    await mount();
    await click("Change");
    await act(async () => { host.querySelector("[data-mcp-access-sheet]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.querySelector("[data-mcp-access-sheet]")).toBeNull();
    expect(document.activeElement).toBe(button("Change"));
  });

  it("opens straight away for a server that was added with its choice of bots unfinished, and says it is off", async () => {
    reads = [view({ enabled: false, pending: true })];
    await mount({ enabled: false, autoOpen: true, summary: { state: { kind: "selected", bots: 3, selected: 1 }, newBots: false, templateDecides: false, pending: true } });
    expect(host.querySelector("[data-mcp-access-sheet]")).not.toBeNull();
    expect(host.querySelector("[data-mcp-access-pending]")!.textContent).toContain("stays off");
  });

  it("lets a pending save finish with the same selection", async () => {
    reads = [view({ enabled: false, pending: true })];
    fixture.api.mockImplementation(async (_path: string, init?: RequestInit) =>
      init?.method === "POST" ? view({ enabled: false }) : reads[0]);
    await mount({ enabled: false, autoOpen: true });
    expect(button("Review this change")!.disabled).toBe(false);
    expect(host.querySelector("[data-mcp-access-why]")).toBeNull();
    await click("Review this change");
    await click("Save");
    expect(posts()).toEqual([["/api/mcp/servers/vinted/bots", { mode: "selected", bots: ["ada"], fingerprint: "f1" }]]);
    expect(host.querySelector("[data-mcp-access-pending]")).toBeNull();
  });

  it("starts from All bots when that was being saved, and names the fixed lists still without the server", async () => {
    reads = [view({ enabled: false, optIn: false, pending: true, bots: [row("ada", { selected: true, status: "allowed" }), row("ben", { inherits: false })] })];
    fixture.api.mockImplementation(async (_path: string, init?: RequestInit) =>
      init?.method === "POST" ? view({ optIn: false, state: { kind: "all", bots: 2 } }) : reads[0]);
    await mount({ enabled: false, autoOpen: true });
    expect([...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map((radio) => radio.checked)).toEqual([true, false, false]);
    await click("Review this change");
    expect(host.querySelector("[data-mcp-access-review]")!.textContent).toContain("BEN");
    await click("Save");
    expect(posts()).toEqual([["/api/mcp/servers/vinted/bots", { mode: "all", fingerprint: "f1" }]]);
  });

  it("says from what was read back whether nothing was saved, and how the switch stands", async () => {
    for (const [enabled, word] of [[true, "on"], [false, "off"]] as const) {
      fixture.api.mockImplementation(async (_path: string, init?: RequestInit) => {
        if (!init?.method) return reads[0];
        throw new FakeApiError("Nothing was saved (disk full).", 500, { code: "not_saved", view: view({ enabled }) });
      });
      await mount();
      await click("Change");
      await mode("No bots");
      await click("Review this change");
      await click("Save");
      expect(host.textContent).toContain(`Nothing was saved. This server is still ${word}.`);
    }
  });
});
