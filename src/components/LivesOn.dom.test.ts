// @vitest-environment happy-dom
import { resetPlaceMovesForTest } from "@/lib/place-move";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { NewBotChoice, PlacesTogetherState } from "@/lib/places-together";
import type { ServerStatus } from "../../electron/server-status.mjs";

const store = vi.hoisted(() => ({ instances: [] as Array<{ displayName: string; driverKind: string; snapshot: { state: string; freeFallback?: boolean } }>, dispatch: (() => {}) as (action: unknown) => void }));
vi.mock("@/state/store-select", () => ({ useStoreSelector: (select: (state: unknown) => unknown) => select(store), useStoreDispatch: () => store.dispatch }));

import { resetPlacesTogetherForTest } from "@/lib/places-together";
import { resetPlaceChatForTest } from "@/lib/place-chat";
import type { Bot } from "@/state/store";
import { LivesOnLine, NewBotItems } from "./LivesOn";

let container: HTMLDivElement, root: Root, said: PlacesTogetherState | null, choice: NewBotChoice | null, saved: Array<Record<string, unknown>>, status: ServerStatus[], offers: string[];
const LOCAL = { id: "local", kind: "local", name: "This computer" }, CLOUD = { id: "my-cloud", kind: "remote", name: "My Cloud", origin: "https://sam.cloud.example", home: true };
const MINI = { id: "mini", kind: "remote", name: "Mac mini", origin: "https://mini.example" };
const online = (over: Partial<ServerStatus> = {}): ServerStatus => ({ id: "mini", state: "connected", since: 0, version: "0.1.193", behind: false, install: null, ...over });
const joined = (here: "computer" | "cloud", over: Partial<NonNullable<PlacesTogetherState["other"]>> = {}): PlacesTogetherState =>
  ({ v: 1, available: true, on: true, here, other: { home: here === "cloud" ? "computer" : "cloud", state: "ready", bots: [], ...over } });
const together = {
  state: vi.fn(async () => said), set: vi.fn(), open: vi.fn(), onChanged: vi.fn(() => () => {}),
  newBotChoice: vi.fn(async () => choice), newBot: vi.fn(async () => true), onNewBot: vi.fn(() => () => {}),
};
const environments = {
  state: vi.fn(async () => ({ localOrigin: "", remote: false, packaged: true, activeId: "local", environments: saved })),
  status: vi.fn(async () => status), onStatus: vi.fn(() => () => {}), newBotThere: vi.fn(async () => true),
};
const workspaces = { places: vi.fn(async () => ({ places: [], add: { cloud: false, link: false, address: false } })), state: vi.fn(async () => ({ local: true, name: "This computer" })), onChanged: vi.fn(() => () => {}), homeOffers: vi.fn(async () => offers), makeHome: vi.fn(async () => ({ started: true })) };
const cloudSendPage = { botMoveState: vi.fn(async () => ({ available: true, moving: [] as string[] })), moveChanges: vi.fn(async () => null), moveBots: vi.fn() };
const onNewBot = vi.fn(), onClose = vi.fn(), onChoosing = vi.fn();
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => {}); };
const q = <T extends Element = HTMLElement>(selector: string) => document.body.querySelector<T & HTMLElement>(selector);
const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
const fresh = async () => { await act(async () => root.unmount()); root = createRoot(container); };
const renderMenu = async () => { await fresh(); await act(async () => root.render(createElement("div", { role: "menu" }, createElement(NewBotItems, { itemClass: "item", advanced: false, onClose, onNewBot, onChoosing })))); await settle(); };
const SCOUT = { id: "scout", name: "Scout", title: "", description: "", messages: [] } as unknown as Bot;
const renderLine = async (bot: Bot = SCOUT) => { await act(async () => root.render(createElement(LivesOnLine, { bot }))); await settle(); };
const choose = async () => { await act(async () => q("[data-new-bot-on]")!.click()); await settle(); };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  said = joined("computer");
  choice = { home: "cloud", state: "ready", ais: [{ name: "Claude", kind: "claudeAgent" }, { name: "Included AI", kind: "included" }] };
  saved = [LOCAL, CLOUD, MINI];
  status = [online()];
  offers = ["mini"];
  store.instances = [{ displayName: "Claude", driverKind: "claude", snapshot: { state: "available" } }, { displayName: "Codex", driverKind: "codex", snapshot: { state: "available" } }];
  window.ogb = { placesTogether: together, environments, workspaces, cloudSendPage } as never;
  for (const fn of [...Object.values(together), ...Object.values(environments), ...Object.values(workspaces), ...Object.values(cloudSendPage), onNewBot, onClose, onChoosing]) fn.mockClear();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); resetPlacesTogetherForTest(); vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; });

it("with one place it is today's one New bot item, and the bot says nothing about where it lives", async () => {
  said = null; saved = [LOCAL];
  await renderMenu();
  expect(all("[role=menuitem]").map((item) => item.textContent)).toEqual(["New bot"]);
  expect(q("[data-new-bot-on]")).toBeNull();
  await act(async () => q("[data-new-bot]")!.click());
  expect(onNewBot).toHaveBeenCalledTimes(1);
  expect(environments.status).not.toHaveBeenCalled();
  await renderLine();
  expect(q("[data-lives-on]")).toBeNull();
});

it("New bot says where it makes the bot; New bot on… lists every place, this one first and checked", async () => {
  await renderMenu();
  expect(q("[data-new-bot]")!.textContent).toBe("New botOn this computer");
  expect(environments.status).not.toHaveBeenCalled();
  await choose();
  expect(onChoosing).toHaveBeenLastCalledWith(true);
  expect(environments.status).toHaveBeenCalled();
  const rows = all("[data-new-bot-place]");
  expect(rows.map((row) => row.getAttribute("data-new-bot-place"))).toEqual(["computer", "cloud", "mini"]);
  expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
  expect(rows[0]!.textContent).toBe("This computerWhere you are");
  expect(rows[2]!.textContent).toBe("Mac miniYour own server");
  expect(document.activeElement).toBe(rows[0]);
});

it("makes the bot where it was asked: here, in My Cloud through the two places together, or by opening a server", async () => {
  await renderMenu();
  await choose();
  await act(async () => q("[data-new-bot-place=cloud]")!.click());
  expect(together.newBot).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
  await renderMenu();
  await choose();
  await act(async () => q("[data-new-bot-place=mini]")!.click());
  await settle();
  expect(environments.newBotThere).toHaveBeenCalledWith("mini");
  expect(onClose).toHaveBeenCalledTimes(2);
  await renderMenu();
  await choose();
  await act(async () => q("[data-new-bot-place=computer]")!.click());
  expect(onNewBot).toHaveBeenCalledTimes(1);
});

it("a server of the one list makes the bot there with its own defaults and opens it here, the window staying put", async () => {
  const KEY = "s2813ad03", made: Array<[string, RequestInit | undefined]> = [];
  const dispatched: unknown[] = [];
  store.dispatch = (action) => { dispatched.push(action); };
  const openInPlace = vi.fn(async () => ({ ok: true }));
  (window.ogb as { placesTogether: unknown }).placesTogether = { ...together, openInPlace };
  vi.stubGlobal("EventSource", class { onopen = null; onerror = null; onmessage = null; close() {} });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    made.push([String(url), init]);
    const nova = { id: `${KEY}:nova`, name: "Nova", threadId: `${KEY}:t`, messages: [], tasks: [] };
    return new Response(JSON.stringify({ bot: nova }), { status: 201, headers: { "content-type": "application/json" } });
  });
  environments.newBotThere.mockResolvedValueOnce({ place: KEY } as never);
  await renderMenu();
  await choose();
  await act(async () => q("[data-new-bot-place=mini]")!.click());
  await settle();
  expect(environments.newBotThere).toHaveBeenCalledWith("mini");
  expect(made[0]?.[0]).toBe(`/api/places/${KEY}/bots`);
  expect([made[0]?.[1]?.method, made[0]?.[1]?.body]).toEqual(["POST", "{}"]);
  expect(openInPlace).toHaveBeenCalledWith("nova", false, KEY);
  expect(dispatched).toContainEqual({ type: "select", id: `${KEY}:nova` });
  expect(together.open).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);

  // The server refuses: the list stays open and says what it answered.
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "Mac mini can't be reached right now.", code: "place_offline" }), { status: 502, headers: { "content-type": "application/json" } }));
  environments.newBotThere.mockResolvedValueOnce({ place: KEY } as never);
  await renderMenu();
  await choose();
  await act(async () => q("[data-new-bot-place=mini]")!.click());
  await settle();
  expect(q("[role=alert]")!.textContent).toBe("Mac mini can't be reached right now.");
  expect(onClose).toHaveBeenCalledTimes(1);
  resetPlaceChatForTest();
});

it("opens My Cloud to make the bot while the two places aren't listed together", async () => {
  said = { v: 1, available: true, on: false, here: "computer", other: null };
  await renderMenu();
  await choose();
  expect(q("[data-new-bot-place=cloud]")!.textContent).toBe("My CloudWorks when this computer is off");
  await act(async () => q("[data-new-bot-place=cloud]")!.click());
  await settle();
  expect(environments.newBotThere).toHaveBeenCalledWith("my-cloud");
  expect(together.newBot).not.toHaveBeenCalled();
});

it("dims a server it can't reach, with its state, and a click does nothing", async () => {
  status = [online({ state: "cantReach", since: new Date(2026, 11, 4, 9, 5).getTime() })];
  await renderMenu();
  await choose();
  const row = q<HTMLButtonElement>("[data-new-bot-place=mini]")!;
  expect(row.disabled).toBe(true);
  expect(row.textContent).toMatch(/^Mac miniCan't reach · since 0?9:05/);
  await act(async () => row.click());
  expect(environments.newBotThere).not.toHaveBeenCalled();
  status = [online({ version: "0.1.150" })];
  await renderMenu();
  await choose();
  expect(q<HTMLButtonElement>("[data-new-bot-place=mini]")!.disabled).toBe(true);
  expect(q("[data-new-bot-place=mini]")!.textContent).toBe("Mac miniNeeds its next update for this");
});

it("says why a server didn't open, and stays open", async () => {
  environments.newBotThere.mockRejectedValueOnce(new Error("Error invoking remote method 'environments:new-bot-there': Error: That place is no longer here."));
  await renderMenu();
  await choose();
  await act(async () => q("[data-new-bot-place=mini]")!.click());
  await settle();
  expect(q("[role=alert]")!.textContent).toBe("That place is no longer here.");
  expect(onClose).not.toHaveBeenCalled();
});

it("Escape goes back one level, not out of the menu", async () => {
  await renderMenu();
  await choose();
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => { q("[data-new-bot-place=computer]")!.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
  expect(q("[data-new-bot-places]")).toBeNull();
  expect(q("[data-new-bot-on]")).not.toBeNull();
  expect(onChoosing).toHaveBeenLastCalledWith(false);
});

it("says what differs about My Cloud, and never an account's address", async () => {
  await renderMenu();
  await choose();
  expect(q("[data-new-bot-place=cloud]")!.textContent).toBe("My CloudSigned in only there: Included AI. Signed in only here: Codex.");
  choice = { home: "cloud", state: "ready", ais: [{ name: "Claude", kind: "claudeAgent" }, { name: "alice@example.com", kind: "codex" }] };
  store.instances = [{ displayName: "Claude", driverKind: "claude", snapshot: { state: "available" } }, { displayName: "OpenCode", driverKind: "opencode", snapshot: { state: "available", freeFallback: true } }];
  await renderMenu();
  await choose();
  expect(q("[data-new-bot-place=cloud]")!.textContent).toBe("My CloudSigned in only there: OpenAI.");
  choice = { home: "cloud", state: "asleep", ais: null };
  await renderMenu();
  await choose();
  expect(q("[data-new-bot-place=cloud]")!.textContent).toBe("My CloudMy Cloud is asleep. This wakes it.");
});

it("a My Cloud page that wouldn't hear the request is dimmed with one plain line", async () => {
  said = joined("computer", { newBot: false });
  await renderMenu();
  await choose();
  const row = q<HTMLButtonElement>("[data-new-bot-place=cloud]")!;
  expect(row.disabled).toBe(true);
  expect(row.textContent).toBe("My CloudNeeds its next update for this");
});

it("on My Cloud's page the Cloud is here and This computer is the other place", async () => {
  said = joined("cloud");
  choice = { home: "computer", state: "ready", ais: [] };
  window.ogb = { placesTogether: together, workspaces: { ...workspaces, state: vi.fn(async () => ({ local: false, name: "My Cloud" })) } } as never;
  await renderMenu();
  expect(q("[data-new-bot]")!.textContent).toBe("New botOn My Cloud");
  await choose();
  expect(all("[data-new-bot-place]").map((row) => row.textContent)).toEqual(["My CloudWhere you are", "This computerNo AI is signed in there yet."]);
  await renderLine();
  expect(q("[data-lives-on]")!.textContent).toBe("Lives on My Cloud");
  expect(q("[data-lives-on-change]")).toBeNull();
});

it("the bot says where it lives, and Change holds only the moves that exist; Make … my home asks first", async () => {
  await renderLine();
  expect(q("[data-lives-on]")!.textContent).toBe("Lives on this computer·Change");
  await act(async () => q("[data-lives-on-change]")!.click());
  await settle();
  expect(all("[data-lives-on-row]").map((row) => row.getAttribute("data-lives-on-row"))).toEqual(["here", "to-cloud", "home:mini"]);
  expect(q("[data-lives-on-row=to-cloud]")!.textContent).toBe("Move to My CloudMoves Scout with its chats and memory.");
  expect(q("[data-lives-on-row='home:mini']")!.textContent).toMatch(/^Make Mac mini my homeMoves every bot on this computer there, not only Scout\./);
  await act(async () => q("[data-lives-on-row='home:mini']")!.click());
  await settle();
  expect(q("[data-lives-on-menu]"), "the menu gives way to the question").toBeNull();
  expect(workspaces.makeHome).not.toHaveBeenCalled();
  const dialog = document.body.querySelector("[role=alertdialog]");
  expect(dialog?.querySelector("h2")?.textContent).toBe("Make Mac mini my home");
  expect(dialog?.textContent).toContain("To go back, remove Mac mini from that list");
  const button = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find((one) => one.textContent === label)!;
  await act(async () => button("Cancel").click());
  await settle();
  expect(document.body.querySelector("[role=alertdialog]")).toBeNull();
  expect(workspaces.makeHome).not.toHaveBeenCalled();
  await act(async () => q("[data-lives-on-change]")!.click());
  await settle();
  await act(async () => q("[data-lives-on-row='home:mini']")!.click());
  await settle();
  await act(async () => button("Move my bots").click());
  await settle();
  expect(workspaces.makeHome).toHaveBeenCalledWith("mini");
  expect(document.body.querySelector("[role=alertdialog]")).toBeNull();
});

it("Move to My Cloud asks first, in the same confirm as the bot's own menu", async () => {
  await renderLine();
  await act(async () => q("[data-lives-on-change]")!.click());
  await settle();
  await act(async () => q("[data-lives-on-row=to-cloud]")!.click());
  await settle();
  expect(q("[data-bot-move-confirm]")).not.toBeNull();
  expect(cloudSendPage.moveBots).not.toHaveBeenCalled();
});

it("no Change without a move: the default bot, a server not offered, and nothing to move to", async () => {
  offers = [];
  await renderLine({ ...SCOUT, defaultBot: true } as unknown as Bot);
  expect(q("[data-lives-on]")!.textContent).toBe("Lives on this computer");
  expect(q("[data-lives-on-change]")).toBeNull();
});

it("a server out of reach stays in Change, dimmed with its state", async () => {
  status = [online({ state: "signedOut" })];
  cloudSendPage.botMoveState.mockResolvedValue({ available: false, moving: [] });
  await renderLine();
  await act(async () => q("[data-lives-on-change]")!.click());
  await settle();
  const row = q<HTMLButtonElement>("[data-lives-on-row='home:mini']")!;
  expect(row.disabled).toBe(true);
  expect(row.textContent).toBe("Make Mac mini my homeNeeds a new code");
  cloudSendPage.botMoveState.mockResolvedValue({ available: true, moving: [] });
});

it("a bot that moved to My Cloud lives there, with nothing to change here", async () => {
  await renderLine({ ...SCOUT, movedTo: { state: "moved", team: { id: "my-cloud", name: "My Cloud" } } } as unknown as Bot);
  expect(q("[data-lives-on]")!.textContent).toBe("Lives on My Cloud");
  expect(q("[data-lives-on-change]")).toBeNull();
});

it("arrow keys stay in the place list, never on the rows it hides", async () => {
  // The ＋ menu walks its rows from its own onKeyDown, as Sidebar's does.
  const outer = vi.fn();
  await fresh();
  await act(async () => root.render(createElement("div", { role: "menu", onKeyDown: outer }, createElement(NewBotItems, { itemClass: "item", advanced: false, onClose, onNewBot, onChoosing }))));
  await settle();
  await choose();
  const event = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
  await act(async () => { document.activeElement!.dispatchEvent(event); });
  expect(document.activeElement?.getAttribute("data-new-bot-place")).toBe("cloud");
  expect(outer).not.toHaveBeenCalled();
});

it("Escape closes Change and leaves the panel open", async () => {
  await renderLine();
  await act(async () => q("[data-lives-on-change]")!.click());
  await settle();
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => { q("[data-lives-on-change]")!.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
  expect(q("[data-lives-on-menu]")).toBeNull();
});

it("Change lists each server of the person's own this bot can move to; one that can't take it is dimmed with why, and the Chief's rows say it stays", async () => {
  const placeMove = {
    state: vi.fn(async () => ({ on: true, moves: [], places: [{ key: "s0a1b2c3d", name: "Mac mini", state: "ready" }, { key: "s11111111", name: "Old box", state: "update" }, { key: "s22222222", name: "Shared box", state: "shared" }] })),
    facts: vi.fn(async () => ({ bot: { id: "scout", name: "Scout" }, to: { key: "s0a1b2c3d", name: "Mac mini" }, ai: null, folder: null })), start: vi.fn(async () => ({ started: true })), onChanged: vi.fn(() => () => {}),
  };
  window.ogb = { placesTogether: together, environments, workspaces, cloudSendPage, placeMove } as never;
  resetPlaceMovesForTest();
  offers = [];
  cloudSendPage.botMoveState.mockResolvedValue({ available: false, moving: [] });
  await renderLine();
  await act(async () => q("[data-lives-on-change]")!.click());
  await settle();
  const rows = all("[data-lives-on-row^='move:']");
  expect(rows.map((row) => row.textContent)).toEqual(["Move to Mac miniMoves Scout with its chats, memory and files.", "Move to Old boxUpdate Old box to move bots here", "Move to Shared boxShared box has other people on it"]);
  expect(rows.map((row) => (row as HTMLButtonElement).disabled)).toEqual([false, true, true]);
  await act(async () => rows[0]!.click());
  await settle();
  expect(placeMove.facts).toHaveBeenCalledWith("scout", "s0a1b2c3d");
  expect(q("[data-place-move-confirm]")!.textContent).toContain("Scout moves with its chats, memory, files and routines, and works on Mac mini from then on.");
  expect(q("[data-lives-on-menu]"), "the menu closed for the confirm").toBeNull();
  await fresh();
  await renderLine({ ...SCOUT, chiefOfStaff: true } as unknown as Bot);
  await act(async () => q("[data-lives-on-change]")!.click());
  await settle();
  expect(all("[data-lives-on-row^='move:']").map((row) => [row.textContent, (row as HTMLButtonElement).disabled])).toEqual([["Move to Mac miniYour Chief of Staff stays with its team", true],
    ["Move to Old boxYour Chief of Staff stays with its team", true], ["Move to Shared boxYour Chief of Staff stays with its team", true]]);
  cloudSendPage.botMoveState.mockResolvedValue({ available: true, moving: [] });
  resetPlaceMovesForTest();
});
