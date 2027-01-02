// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { setLocale } from "./i18n";
import { isPlacedBot, otherPlaceDispatch, useOtherPlaceBots, placedBot, placedLine, placeMark, placeOfHome, resetPlaceRowsForTest, type Place } from "./place-rows";
import { resetPlacesTogetherForTest, type PlaceBotRow, type PlacesTogetherState } from "./places-together";

const row = (home: "computer" | "cloud", id: string, over: Partial<PlaceBotRow> = {}): PlaceBotRow => ({ home, id, threadId: `t-${id}`, name: id, color: "blue", ...over });
const own = (id: string, over: Partial<Bot> = {}): Bot => ({ id, name: id, threadId: `${id}-t`, title: "", description: "", color: "green", unread: false,
  notifications: true, messages: [], modelSelection: { instanceId: "here", model: "m" }, ...over });

beforeEach(() => setLocale("en"));
afterEach(() => { resetPlaceRowsForTest(); resetPlacesTogetherForTest(); vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; });

describe("a row of the other place as a bot of the one list", () => {
  it("is keyed by its place and its id, so the same id in two places is two bots", () => {
    const there = placedBot(row("cloud", "scout"), "ready"), here = own("scout");
    expect(there.id).toBe("cloud:scout");
    expect(there.threadId).toBe("cloud:t-scout");
    expect(placedBot(row("computer", "scout"), "ready").id).toBe("computer:scout");
    expect(new Set([here.id, there.id]).size).toBe(2);
    expect(isPlacedBot(there)).toBe(true);
    expect(isPlacedBot(here)).toBe(false);
  });

  it("carries a name, a look, a state and a time, and nothing of the other place's engine or settings", () => {
    const bot = placedBot(row("cloud", "nova", { name: "Nova", title: "Research", color: "pink", mascotBody: "classic", unread: true, working: true, chief: true, lastAt: 42 }), "ready");
    expect(bot).toMatchObject({ name: "Nova", title: "Research", color: "pink", unread: true, busy: true, activity: "working", lastAt: 42, messages: [] });
    expect(bot.placedFrom).toEqual({ place: { key: "cloud", kind: "my-cloud", label: "My Cloud" }, id: "nova", health: "ready", chief: true });
    expect(bot.modelSelection).toEqual({ instanceId: "", model: "" });
    // The Chief stays where it started: the other place's is an ordinary row here.
    expect(bot.chiefOfStaff).toBeUndefined();
    expect(placedBot(row("cloud", "w", { waiting: true }), "ready").activity).toBe("waiting-on-you");
    expect(placedBot(row("cloud", "x", { color: "url(javascript:1)" }), "ready").color).toBe("green");
  });

  it("carries its department there, so the other page draws a bot of the home place in it", () => {
    expect(placedBot(row("computer", "ledger", { section: "Finance" }), "ready").section).toBe("Finance");
    expect("section" in placedBot(row("computer", "git"), "ready")).toBe(false);
  });

  it("maps a bounded display avatar picture and framing in both directions and drops invalid or raw sources", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    for (const home of ["cloud", "computer"] as const) {
      const bot = placedBot(row(home, "pix", { avatarPicture: png, avatarCrop: "rounded", avatarZoom: 5, avatarFocusX: -0.5, avatarFocusY: 1.5, avatarUrl: "/api/attachments/secret.png" } as Partial<PlaceBotRow>), "ready");
      expect(bot).toMatchObject({ avatarPicture: png, avatarCrop: "rounded", avatarZoom: 3, avatarFocusX: 0, avatarFocusY: 1 });
      expect("avatarUrl" in bot).toBe(false);
    }
    for (const bad of [
      { avatarPicture: "data:image/svg+xml;base64,PHN2Zz4=", avatarCrop: "circle" },
      { avatarPicture: "https://tracker.example/x.png", avatarCrop: "circle" },
      { avatarPicture: png, avatarCrop: "mascot" },
      { avatarPicture: png },
    ]) {
      const bot = placedBot(row("cloud", "bad", bad), "ready");
      expect("avatarPicture" in bot).toBe(false);
      expect("avatarCrop" in bot).toBe(false);
    }
  });

  it("shows its title as its second line in Simple, and nothing in Advanced, whose row shows it as the role", () => {
    const bot = placedBot(row("cloud", "nova", { title: "Research" }), "ready");
    expect(placedLine(bot, false)).toBe("Research");
    expect(placedLine(bot, true)).toBe("");
  });

  it("is not working while its place is asleep, waking or can't be reached: a row kept from before is not working now", () => {
    for (const health of ["asleep", "waking", "offline", "loading"] as const) {
      const bot = placedBot(row("cloud", "scout", { working: true }), health);
      expect([bot.busy, bot.activity], health).toEqual([undefined, undefined]);
    }
    expect(placedBot(row("cloud", "scout", { working: true }), "ready")).toMatchObject({ busy: true, activity: "working" });
    expect(placedBot(row("cloud", "scout", { waiting: true }), "asleep").activity).toBe("waiting-on-you");
  });

  it("with no preview, its second line is the conversation it has open there, before its role", () => {
    const bot = placedBot(row("cloud", "nova", { title: "Research", chat: "Leeds trip" }), "ready");
    expect(placedLine(bot, false)).toBe("Leeds trip");
    expect(placedLine(bot, true)).toBe("Leeds trip");
  });

  it("shows the start of its newest line, in the same plain words as this place's own rows, when the other place sent one", () => {
    const bot = placedBot(row("cloud", "nova", { title: "Research", preview: "**Filed** the [March invoices](https://drive.example/x) in your Drive." }), "ready");
    expect(placedLine(bot, false)).toBe("Filed the March invoices in your Drive.");
    expect(placedLine(bot, true)).toBe("Filed the March invoices in your Drive.");
  });

  it("is keyed by a place, not by My Cloud: a third place of the person's own joins with its own key, kind and name", () => {
    const studio: Place = { key: "env-7f3a", kind: "home-computer", label: "Studio Mac" };
    const rack: Place = { key: "env-91bc", kind: "own-server", label: "Basement server" };
    expect(placedBot(row("computer", "render"), "ready", studio).id).toBe("env-7f3a:render");
    expect(placedBot(row("computer", "render"), "ready", rack).id).toBe("env-91bc:render");
    expect(placeMark(studio, "ready", false, "Render")).toMatchObject({ place: "env-7f3a", kind: "home-computer", icon: "computer", label: "Lives on Studio Mac", shows: "hover" });
    expect(placeMark(rack, "ready", true, "Render")).toMatchObject({ icon: "server", label: "Working on Basement server now", shows: "always" });
    expect(placeMark(rack, "offline", false, "Render")).toMatchObject({ icon: "server-off", label: "Basement server can't be reached right now. Render carries on when it's back.", shows: "always" });
    expect(placeMark(studio, "offline", false, "Render").icon).toBe("computer-off");
  });
});

describe("what a row of the other place does", () => {
  it("choosing it opens its bot where it lives, by its own id there, once per click; nothing else is sent anywhere", async () => {
    const open = vi.fn(async () => true);
    window.ogb = { placesTogether: { open } } as never;
    const bot = placedBot(row("cloud", "scout"), "ready");
    const send = otherPlaceDispatch(bot);
    expect(otherPlaceDispatch(bot)).toBe(send);
    send({ type: "select", id: bot.id });
    send({ type: "switchTask", botId: bot.id, threadId: bot.threadId });
    expect(open.mock.calls).toEqual([["scout"]]);
    await Promise.resolve();
    send({ type: "updateBot", botId: bot.id, patch: { name: "Renamed" } } as never);
    send({ type: "newTask", botId: bot.id } as never);
    expect(open).toHaveBeenCalledTimes(1);
    send({ type: "select", id: bot.id });
    expect(open.mock.calls).toEqual([["scout"], ["scout"]]);
  });

  it("a bot on a server of the person's own opens in this window by its server's key, and on the server's own page when it can't", async () => {
    const open = vi.fn(async () => true), openInPlace = vi.fn(async () => ({ ok: false }));
    window.ogb = { placesTogether: { open, openInPlace } } as never;
    const rack: Place = { key: "s0123abcd", kind: "own-server", label: "Basement server" };
    const bot = placedBot({ ...row("cloud", "render"), home: "s0123abcd" } as never, "ready", rack);
    const store = vi.fn();
    otherPlaceDispatch(bot, store)({ type: "select", id: bot.id });
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    expect(openInPlace.mock.calls).toEqual([["render", false, "s0123abcd"]]);
    // Main could not open it here: the server's own page opens at that bot, and nothing was put in this page's store.
    expect(open.mock.calls).toEqual([["render", "s0123abcd"]]);
    expect(store).not.toHaveBeenCalled();
    // Without this page's store (My Cloud's own page lists rows too) there is nothing to open it in: its own page.
    await Promise.resolve();
    otherPlaceDispatch(bot)({ type: "select", id: bot.id });
    expect(openInPlace).toHaveBeenCalledTimes(1);
    expect(open.mock.calls.at(-1)).toEqual(["render", "s0123abcd"]);
  });
  it("carries a linked bot's address onto placedFrom, and derives an own server's address from its key", () => {
    expect(placedBot(row("cloud", "scout", { address: "link-a1b2c3d4-scout" }), "ready").placedFrom.address).toBe("link-a1b2c3d4-scout");
    expect(placedBot(row("computer", "atlas", { address: "link-11223344-atlas" }), "ready").placedFrom.address).toBe("link-11223344-atlas");
    expect(placedBot(row("cloud", "scout"), "ready").placedFrom.address).toBeUndefined();
    const rack: Place = { key: "s0123abcd", kind: "own-server", label: "Basement server" };
    expect(placedBot({ ...row("cloud", "render"), home: "s0123abcd" } as never, "ready", rack).placedFrom.address).toBe("link-0123abcd-render");
  });
});

describe("the device mark", () => {
  it("names where the bot lives, on hover and keyboard focus only, while there is nothing more to say", () => {
    expect(placeMark(placeOfHome("computer"), "ready", false, "Git")).toEqual({ place: "computer", kind: "this-computer", icon: "computer", label: "Lives on this computer", shows: "hover" });
    expect(placeMark(placeOfHome("cloud"), "ready", false, "Scout")).toEqual({ place: "cloud", kind: "my-cloud", icon: "cloud", label: "Lives on My Cloud", shows: "hover" });
    expect(placeMark(placeOfHome("cloud"), "loading", false, "Scout").shows).toBe("hover");
  });

  it("stays while the bot works, and says where", () => {
    expect(placeMark(placeOfHome("cloud"), "ready", true, "Scout")).toEqual({ place: "cloud", kind: "my-cloud", icon: "cloud", label: "Working on My Cloud now", shows: "always" });
    expect(placeMark(placeOfHome("computer"), "ready", true, "Git")).toEqual({ place: "computer", kind: "this-computer", icon: "computer", label: "Working on this computer now", shows: "always" });
  });

  it("stays while My Cloud sleeps, wakes or can't be reached, in quiet words, never as an error", () => {
    expect(placeMark(placeOfHome("cloud"), "asleep", false, "Atlas")).toEqual({ place: "cloud", kind: "my-cloud", icon: "cloud-asleep", label: "My Cloud is asleep. Opening Atlas wakes it.", shows: "always" });
    expect(placeMark(placeOfHome("cloud"), "asleep", true, "Atlas").icon).toBe("cloud-asleep");
    expect(placeMark(placeOfHome("cloud"), "waking", false, "Atlas")).toEqual({ place: "cloud", kind: "my-cloud", icon: "cloud-waking", label: "My Cloud is waking up…", shows: "always" });
    expect(placeMark(placeOfHome("cloud"), "offline", false, "Scout")).toEqual({ place: "cloud", kind: "my-cloud", icon: "cloud-off", label: "My Cloud can't be reached right now. Scout carries on when it's back.", shows: "always" });
    expect(placeMark(placeOfHome("computer"), "offline", false, "Git")).toEqual({ place: "computer", kind: "this-computer", icon: "computer-off", label: "This computer's bots can't be read right now.", shows: "always" });
  });

  it("speaks the person's language", () => {
    setLocale("pt-br");
    expect(placeMark(placeOfHome("cloud"), "ready", false, "Scout").label).toBe("Fica no My Cloud");
    expect(placeMark(placeOfHome("cloud"), "asleep", false, "Atlas").label).toBe("O My Cloud está em repouso. Abrir Atlas o ativa.");
  });
});

describe("a steady list", () => {
  it("a later answer that brings no rows only because the place is asleep, waking, loading or unreachable keeps the rows it had", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let changed = () => {};
    let said: PlacesTogetherState = { v: 1, available: true, on: true, here: "computer", other: { home: "cloud", state: "ready", bots: [row("cloud", "scout"), row("cloud", "nova")] } };
    window.ogb = { placesTogether: { state: async () => said, onChanged: (callback: () => void) => { changed = callback; return () => {}; } } } as never;
    const seen: Array<readonly Bot[]> = [];
    const Probe = () => { seen.push(useOtherPlaceBots("")); return null; };
    const host = document.createElement("div"), root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await Promise.resolve(); });
    for (const state of ["loading", "asleep", "waking", "offline"] as const) {
      said = { ...said, other: { home: "cloud", state, bots: [] } };
      await act(async () => changed());
      await act(async () => { await Promise.resolve(); });
      expect(seen.at(-1)!.map((bot) => bot.id), state).toEqual(["cloud:scout", "cloud:nova"]);
    }
    said = { ...said, other: { home: "cloud", state: "signin", bots: [] } };
    await act(async () => changed());
    await act(async () => { await Promise.resolve(); });
    expect(seen.at(-1)).toEqual([]);
    await act(async () => root.unmount());
  });


  it("main answering again with the same rows keeps the same list and the same bots, so no row is drawn again; a changed row is new", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let changed = () => {};
    const answer = (bots: PlaceBotRow[]): PlacesTogetherState => ({ v: 1, available: true, on: true, here: "computer", other: { home: "cloud", state: "ready", bots } });
    let said = answer([row("cloud", "scout"), row("cloud", "nova")]);
    window.ogb = { placesTogether: { state: async () => ({ ...said, other: { ...said.other!, bots: said.other!.bots.map((bot) => ({ ...bot })) } }), onChanged: (callback: () => void) => { changed = callback; return () => {}; } } } as never;
    const seen: Array<readonly Bot[]> = [];
    const Probe = () => { seen.push(useOtherPlaceBots("")); return null; };
    const host = document.createElement("div"), root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await Promise.resolve(); });
    const first = seen.at(-1)!;
    expect(first.map((bot) => bot.id)).toEqual(["cloud:scout", "cloud:nova"]);
    await act(async () => changed());
    await act(async () => { await Promise.resolve(); });
    expect(seen.at(-1)).toBe(first);
    said = answer([row("cloud", "scout"), row("cloud", "nova", { unread: true })]);
    await act(async () => changed());
    await act(async () => { await Promise.resolve(); });
    const next = seen.at(-1)!;
    expect(next).not.toBe(first);
    expect(next[0]).toBe(first[0]);
    expect(next[1]).not.toBe(first[1]);
    await act(async () => root.unmount());
  });
});
