// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { noCloudYet } from "../../electron/one-home-main.mjs";
import { movePlaces } from "@/lib/move-ask";
import { resetPlaceMovesForTest, type PlaceMoveFacts, type PlaceMoveState } from "@/lib/place-move";
import { initialState, StoreContext, type AppState, type Bot, type Message } from "@/state/store";
import type { MoveAskCard } from "../../shared/move-ask";
import { ApprovalCard } from "./ApprovalCard";
import { MoveAskPanel } from "./MoveAsk";
import { pendingApprovals } from "./PendingApproval";

let promotions = true;
let container: HTMLDivElement, root: Root, dispatch: ReturnType<typeof vi.fn>;
const VPS = { key: "s0a1b2c3d", name: "Hetzner", kind: "own-server" as const, state: "ready" as const };
const MINI = { key: "s1b2c3d4e", name: "Mac mini", kind: "home-computer" as const, state: "ready" as const };
const ROVER = { id: "rover", name: "Rover", threadId: "t1", messages: [], tasks: [] } as unknown as Bot;
const FAR = { ...ROVER, id: "cloud:rover", threadId: "cloud:t1" } as Bot;
const LINE = { ...ROVER, hidden: true, movedTo: { state: "moved", at: 1, team: { id: "my-cloud", name: "My Cloud" } } } as Bot;
const now: { state: PlaceMoveState; facts: PlaceMoveFacts | null } = { state: { on: true, places: [], moves: [] }, facts: null };
const page = {
  state: vi.fn(async () => now.state), facts: vi.fn(async (_id: string, _key: string) => now.facts), ask: vi.fn(async (_card: unknown, _key: string) => ({ accepted: true })),
  cancel: vi.fn(async (_id: string) => ({ cancelled: true, moves: [] })), retry: vi.fn(async (_id?: string) => ({ moves: [] })), seen: vi.fn(async () => ({ moves: [] })), onChanged: vi.fn(() => () => {}),
};
const cloudPage = { moveChanges: vi.fn(async () => ({ facts: { teammates: [], folder: "~/work", folders: 1, engine: null, tools: [], skills: [], hidden: [] }, lending: { folderLent: false, terminal: false, paused: false } })), moveCode: vi.fn(async (_ids: string[]): Promise<{ goes: number; lines: string[] } | null> => null), botMoveRetry: vi.fn(async (_id?: string) => null) };

const q = (selector: string) => container.querySelector<HTMLElement>(selector);
const texts = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)].map((element) => element.textContent);
const click = async (selector: string) => { expect(q(selector), selector).toBeTruthy(); await act(async () => q(selector)!.click()); await act(async () => {}); };
const card = (ask: Partial<MoveAskCard> = {}): Message => ({
  id: "m1", role: "bot", kind: "options", at: 1,
  card: { title: "Where should Rover move?", subtitle: "", options: ["Cancel"], requestId: "ask-1", tool: "move_bot", ...(ask.state && ask.state !== "asking" ? { dismissed: true } : {}), moveAsk: { state: "asking", note: "Finish chapter four.", ...ask } },
} as Message);
async function draw(node: ReactNode, bots: Bot[] = [ROVER]) {
  const state = { ...initialState, config: { features: { promotions }, onboarding: { hintsSeen: [] } }, bots, selectedId: bots[0]!.id } as unknown as AppState;
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => root.render(createElement(StoreContext.Provider, { value } as never, node)));
  await act(async () => {});
  await act(async () => {});
}
const panel = (ask: Partial<MoveAskCard> = {}, bot = ROVER, bots?: Bot[]) => draw(createElement(MoveAskPanel, { message: card(ask), bot, threadId: bot.threadId }), bots ?? [bot]);
const row = (ask: Partial<MoveAskCard>, bot = ROVER, bots?: Bot[]) => draw(createElement(ApprovalCard, { bot, message: card(ask), threadId: bot.threadId }), bots ?? [bot]);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.ogb = { placeMove: page, cloudSendPage: cloudPage } as never;
  now.state = { on: true, places: [VPS, MINI], moves: [], sources: [VPS, MINI, { key: "cloud", kind: "my-cloud", name: "My Cloud", state: "ready" }], here: { id: "env-laptop", name: "Work laptop" }, more: { cloud: "ready", asks: [] } };
  now.facts = { bot: { id: "rover", name: "Rover" }, to: VPS, ai: null, folder: "~/work" };
  for (const fn of [...Object.values(page), ...Object.values(cloudPage)]) fn.mockClear();
  resetPlaceMovesForTest();
  dispatch = vi.fn();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; });

it("with no place named, My Cloud is suggested, with what changes most, and only Move moves", async () => {
  await panel();
  expect(q("[data-approval-title]")!.textContent).toBe("Move Rover to My Cloud?");
  expect(q("[data-move-ask-note]")!.textContent).toBe("Goes on there with: Finish chapter four.");
  expect(texts("[data-move-ask-line]")).toEqual(["~/work stays on this computer; My Cloud reaches it while this computer is on.", "My Cloud can't run commands on this computer.",
    "It starts once Rover is done answering. Keep your computer awake until the move is done."]);
  expect(page.ask).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  await click("[data-move-ask-action=move]");
  expect(page.ask).toHaveBeenCalledExactlyOnceWith({ id: "ask-1", botId: "rover", bot: "Rover", code: null }, "cloud");
});

const GOES = "The code in ~/work goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.", HISTORY = "Older commits in ~/work contain .env, and those go along.";
it("the bot's project goes along only with every line of it on the card, and Move waits until that is read", async () => {
  let changes: (value: unknown) => void = () => {}, read: (value: { goes: number; lines: string[]; said: string[] }) => void = () => {};
  const held = () => (q("[data-move-ask-action=move]") as HTMLButtonElement).disabled;
  cloudPage.moveChanges.mockImplementationOnce((() => new Promise((resolve) => { changes = resolve; })) as never);
  cloudPage.moveCode.mockImplementationOnce(() => new Promise((resolve) => { read = resolve; }));
  await panel();
  expect(held(), "nothing read yet").toBe(true);
  await act(async () => changes({ facts: { teammates: ["Ada"], folder: "~/work", folders: 1, engine: null, tools: ["Bash"], skills: [], hidden: [] }, lending: { folderLent: false, terminal: false, paused: false } }));
  expect(cloudPage.moveCode).toHaveBeenCalledExactlyOnceWith(["rover"]);
  expect([held(), texts("[data-move-ask-line]")[1]], "a large project takes a while").toEqual([true, "Reading the code to see if it can go along…"]);
  await act(async () => read({ goes: 1, lines: [GOES, HISTORY], said: ["goes, as main keeps it", "history"] }));
  expect(held()).toBe(false);
  expect(texts("[data-move-ask-line]").slice(1, 3)).toEqual([GOES, HISTORY]);
  expect(texts("[data-move-ask-line]").join(" "), "the folder isn't lent as well").not.toContain("My Cloud reaches it");
  await click("[data-move-ask-action=move]");
  expect(page.ask).toHaveBeenLastCalledWith({ id: "ask-1", botId: "rover", bot: "Rover", code: ["goes, as main keeps it", "history"] }, "cloud");
  now.facts = { ...now.facts!, ai: { name: "Codex", kind: "codex" }, code: { goes: true, lines: [GOES, HISTORY], said: ["goes", "history"] } };
  await panel({ to: "Hetzner" });
  expect(texts("[data-move-ask-line]").slice(1, 3)).toEqual([GOES, HISTORY]);
  await click("[data-move-ask-action=move]");
  expect(page.ask).toHaveBeenLastCalledWith({ id: "ask-1", botId: "rover", bot: "Rover", code: ["goes", "history"] }, VPS.key);
  const stays = "~/work stays where it is: code doesn't go along to or from another computer of yours.";
  now.facts = { bot: { id: "rover", name: "Rover" }, to: MINI, ai: null, folder: "~/work", code: { goes: false, lines: [stays] } };
  await panel({ to: "the Mac mini" });
  expect(texts("[data-move-ask-line]")).toContain(stays);
  await click("[data-move-ask-action=move]");
  expect(page.ask).toHaveBeenLastCalledWith({ id: "ask-1", botId: "rover", bot: "Rover", code: null }, MINI.key);
});

it("asked again because of what is new in the project: it says that once, above Move, for the place they chose", async () => {
  now.facts = { ...now.facts!, code: { goes: true, lines: [GOES, HISTORY], said: ["goes", "history"] } };
  await panel({ error: HISTORY, place: { key: VPS.key, kind: VPS.kind, name: VPS.name } });
  expect(q("[data-approval-title]")!.textContent).toBe("Move Rover to Hetzner?");
  expect(texts("[data-move-ask-line]")).toContain(GOES);
  expect(container.textContent!.split(HISTORY)).toHaveLength(2);
  await click("[data-move-ask-action=move]");
  expect(page.ask).toHaveBeenLastCalledWith({ id: "ask-1", botId: "rover", bot: "Rover", code: ["goes", "history"] }, VPS.key);
});

it("the place they named opens, a home computer with when the bot works there, and Change lists every place, dimmed with why", async () => {
  now.state = { ...now.state, places: [VPS, MINI, { ...VPS, key: "s2c3d4e5f", name: "Old box", state: "update" }, { ...VPS, key: "s3d4e5f6a", name: "Team box", state: "shared" }, { ...MINI, key: "s4e5f6a7b", name: "Attic", state: "offline" }] };
  await panel({ to: "the Mac mini" });
  expect(q("[data-approval-title]")!.textContent).toBe("Move Rover to Mac mini?");
  expect(texts("[data-move-ask-line]")).toContain("Rover works there only while that computer is on.");
  await click("[data-move-ask-change]");
  expect([...container.querySelectorAll<HTMLButtonElement>("[data-move-ask-place]")].map((one) => [one.textContent, one.disabled])).toEqual([
    ["My CloudWorks when this computer is off", false], ["HetznerYour own server", false], ["Mac miniWorks only while that computer is on", false],
    ["Old boxUpdate Old box to move bots here", true], ["Team boxTeam box has other people on it", true], ["AtticCan't be reached right now", true],
  ]);
  await click("[data-move-ask-place=s0a1b2c3d]");
  expect(q("[data-approval-title]")!.textContent).toBe("Move Rover to Hetzner?");
  await click("[data-move-ask-action=move]");
  expect(page.ask).toHaveBeenCalledExactlyOnceWith(expect.anything(), "s0a1b2c3d");
});

it("words that fit no place, or one that can't take it, open the list and leave Move off", async () => {
  await panel({ to: "the moon" });
  expect(q("[data-approval-title]")!.textContent).toBe("Where should Rover move?");
  expect(container.querySelectorAll("[data-move-ask-place]")).toHaveLength(3);
  expect(q("[data-move-ask-action=move]")).toHaveProperty("disabled", true);
  await click("[data-move-ask-action=move]");
  expect(page.ask).not.toHaveBeenCalled();
});

/** This desktop sells MausBot Cloud to someone with this sign-in, and says what main says of it; `offer`: what the Admin
 * sells, when it answers. */
function selling({ offer, organization = null, cloud = true, account = { status: "signed-out" } }: { offer?: unknown; organization?: unknown; cloud?: boolean; account?: unknown } = {}) {
  Object.assign(window.ogb!, {
    remoteClient: { active: false },
    cloudAccount: { state: async () => account, onState: () => () => {}, offer: async () => offer ?? null },
    desktopNotices: { state: async () => ({ cloud, seen: [] }) },
    organization: { state: async () => ({ status: organization ? "ready" : "signed-out", organization }), onState: () => () => {} },
  });
  now.state = { ...now.state, places: [], more: { cloud: noCloudYet(account) ? "setup" : null } };
}
/** What every card says of a My Cloud that is not there yet: a copy goes there, and no move is promised. */
const COPY = "Bots on My Cloud work while this computer is off. Rover stays here; once My Cloud is ready, you can copy it there with its chats and memory.";
const OFFER = { recommended: "pro", plans: [{ tier: "pro", amount: 2900 }, { tier: "starter", amount: 1500 }] };

it("with no My Cloud, the card offers one with the live starting price, and leads to its setup", async () => {
  selling({ offer: OFFER });
  await panel();
  expect(q("[data-approval-title]")!.textContent).toBe("Keep your bots working with MausBot Cloud");
  expect(texts("[data-move-ask-line]")).toEqual([COPY, "Plans from $15 a month"]);
  expect(q("[data-move-ask-note]"), "nothing goes there yet").toBeNull();
  expect(q("[data-move-ask-action=move]")).toBeNull();
  expect(q("[data-move-ask-action=setup]")!.textContent).toBe("Get MausBot Cloud");
  await click("[data-move-ask-action=setup]");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "toggleAppSettings", open: true, section: "cloudAccount" });
});

const STAYS = { offer: true, stays: true, note: "" } as const;
const FREE = { status: "connected", account: { id: "a1", email: "x@example.test" }, entitlement: { plan: "free", status: "inactive" } };
it("signed in with no plan, and while they pay for one, it is the same offer", async () => {
  selling({ offer: OFFER, account: FREE });
  await panel();
  expect(q("[data-approval-title]")!.textContent).toBe("Keep your bots working with MausBot Cloud");
  expect(texts("[data-move-ask-line]")).toEqual([COPY, "Plans from $15 a month"]);
  expect(q("[data-move-ask-action=setup]")!.textContent).toBe("Get MausBot Cloud");
  selling({ offer: OFFER, account: { ...FREE, checkout: { plan: "pro" }, clouds: [{ id: "c1", teamId: null, managed: true, status: "checkout" }] } });
  await panel({ offer: true });
  expect(q("[data-approval-title]")!.textContent).toBe("Keep your bots working with MausBot Cloud");
  expect(q("[data-move-ask-action=setup]")!.textContent).toBe("Get MausBot Cloud");
});

it("bought, and still being set up: nothing is sold, and the card waits for My Cloud", async () => {
  const paid = { ...FREE, entitlement: { plan: "pro", status: "active", tier: "pro" } };
  const failed = { ...paid, entitlement: { ...paid.entitlement, status: "past_due" }, machine: { status: "provisioning" } };
  for (const account of [{ ...FREE, purchase: { state: "confirming" } }, paid, { ...paid, machine: { status: "provisioning" } }, failed]) for (const ask of [{ offer: true }, STAYS] as const) {
    selling({ offer: OFFER, account });
    await panel(ask);
    expect(q("[data-approval-title]")!.textContent).toBe("Setting up My Cloud…");
    expect(texts("[data-move-ask-line]")).toEqual([COPY]);
    expect(q("[data-move-ask-note]"), "nothing goes there yet").toBeNull();
    expect(texts("[data-move-ask-action]")).toEqual(["Not now", "MausBot Cloud settings"]);
  }
});

it("no price is shown when it can't be read, and Not now lets the Cloud popup rest too", async () => {
  localStorage.clear();
  selling();
  await panel();
  expect(texts("[data-move-ask-line]")).toEqual([COPY]);
  await click("[data-move-ask-action=deny]");
  expect(localStorage.getItem("openmausbot.cloudPopup.v1")).toContain('"shown"');
});

it("a card raised as an offer never ends up with nothing to press: no price where the account isn't one to sell to, and none with promotional messages off", async () => {
  selling({ offer: OFFER, account: { ...FREE, checkout: { plan: "pro" } } });
  await panel({ offer: true });
  expect(texts("[data-move-ask-line]")).toEqual([COPY]);
  expect(q("[data-move-ask-action=setup]")).toBeTruthy();
  promotions = false;
  await panel({ offer: true });
  promotions = true;
  expect(q("[data-move-ask-action=setup]")).toBeNull();
});

it("MausBot's own card is the same offer, and never a move: not once bought, and not once My Cloud is there", async () => {
  selling({ offer: OFFER });
  await panel(STAYS);
  expect(q("[data-approval-title]")!.textContent).toBe("Keep your bots working with MausBot Cloud");
  expect(texts("[data-move-ask-line]")).toEqual([COPY, "Plans from $15 a month"]);
  expect(texts("[data-move-ask-action]")).toEqual(["Not now", "Get MausBot Cloud"]);
  selling({ offer: OFFER, account: { ...FREE, entitlement: { plan: "pro", status: "active", tier: "pro" }, machine: { status: "provisioning" } } });
  await panel(STAYS);
  expect(q("[data-approval-title]")!.textContent).toBe("Setting up My Cloud…");
  expect(texts("[data-move-ask-action]")).toEqual(["Not now", "MausBot Cloud settings"]);
  for (const state of [{ places: [], more: { cloud: "ready" as const } }, { places: [VPS, MINI], more: { cloud: null } }]) {
    now.state = { ...now.state, ...state };
    resetPlaceMovesForTest();
    await panel(STAYS);
    expect(q("[data-approval-title]")!.textContent).toBe("Rover works only while your computer is on");
    expect(texts("[data-move-ask-action]")).toEqual(["Not now"]);
    expect(q("[data-move-ask-places]")).toBeNull();
    expect(q("[data-move-ask-note]")).toBeNull();
  }
});

it("MausBot's card sells nothing with promotional messages off, in a browser, or opened from another place", async () => {
  selling({ offer: OFFER });
  promotions = false;
  await panel(STAYS);
  promotions = true;
  expect(texts("[data-move-ask-action]")).toEqual(["Not now"]);
  expect(texts("[data-move-ask-line]")).toEqual([]);
  const elsewhere = async (bot: Bot, title: string, lines: string[]) => {
    await panel(STAYS, bot);
    expect(q("[data-approval-title]")!.textContent).toBe(title);
    expect(texts("[data-move-ask-line]")).toEqual(lines);
    expect(texts("[data-move-ask-action]")).toEqual(["Not now"]);
  };
  const only = "Rover works only while your computer is on", open = ["To answer, open this chat in the app on your computer."];
  await elsewhere({ ...ROVER, id: `${MINI.key}:rover` }, only, open);
  // On My Cloud there is nothing left to offer, and it works with every computer off.
  await elsewhere(FAR, "No longer needed", []);
  delete (window as { ogb?: unknown }).ogb;
  await elsewhere(ROVER, only, open);
});

it("the same card becomes Move once My Cloud is there", async () => {
  selling({ offer: OFFER });
  await panel();
  expect(q("[data-move-ask-action=setup]")).toBeTruthy();
  now.state = { ...now.state, more: { cloud: "ready" } };
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => {});
  expect(q("[data-move-ask-action=setup]")).toBeNull();
  expect(q("[data-approval-title]")!.textContent).toBe("Move Rover to My Cloud?");
  expect(q("[data-move-ask-note]")!.textContent).toContain("Goes on there with:");
  await click("[data-move-ask-action=move]");
  expect(page.ask).toHaveBeenCalledExactlyOnceWith(expect.anything(), "cloud");
});

it("an offer seen in a browser is no move to confirm, and one named by itself opens on the offer", async () => {
  selling({ offer: OFFER });
  await panel({ offer: true, to: "somewhere else" });
  expect(q("[data-approval-title]")!.textContent).toBe("Keep your bots working with MausBot Cloud");
  delete (window as { ogb?: unknown }).ogb;
  await panel({ offer: true });
  expect(q("[data-approval-title]")!.textContent).toBe("Rover works only while your computer is on");
  expect(texts("[data-move-ask-line]")).toEqual(["To answer, open this chat in the app on your computer."]);
  expect(q("[data-move-ask-note]")).toBeNull();
});

it("no My Cloud is offered on an organization's desktop, one that doesn't sell it, or with promotional messages off", async () => {
  for (const facts of [{ organization: { name: "Acme" } }, { cloud: false }]) {
    selling({ offer: OFFER, ...facts });
    await panel();
    expect(q("[data-move-ask-action=setup]")).toBeNull();
    expect(container.textContent).not.toContain("MausBot Cloud");
  }
  selling({ offer: OFFER });
  promotions = false;
  await panel();
  promotions = true;
  expect(q("[data-move-ask-action=setup]")).toBeNull();
});

it("My Cloud is a place for a bot on a server only while a move there may begin", () => {
  const keys = (from: string) => movePlaces(now.state, from).map((place) => place.key);
  expect(keys(VPS.key)).toEqual(["computer", "cloud", MINI.key]);
  now.state = { ...now.state, sources: [VPS, MINI, { key: "cloud", kind: "my-cloud", name: "My Cloud", state: "ready", onward: false }] };
  expect(keys(VPS.key)).toEqual(["computer", MINI.key]);
  expect(keys("cloud")).toEqual(["computer", VPS.key, MINI.key]);
});

it("a bot opened from My Cloud comes back here, or goes on elsewhere; one this computer never moved can't be moved from it", async () => {
  now.facts = { ...now.facts!, from: { key: "cloud", name: "My Cloud" }, folder: null };
  await panel({ to: "back to this computer" }, FAR, [FAR, LINE]);
  expect(q("[data-approval-title]")!.textContent).toBe("Move Rover to this computer?");
  expect(page.facts).toHaveBeenCalledWith("rover", "computer");
  await click("[data-move-ask-change]");
  expect(texts("[data-move-ask-place]")).toEqual(["This computerWhere you are", "HetznerYour own server", "Mac miniWorks only while that computer is on"]);
  await click("[data-move-ask-place=computer]");
  await click("[data-move-ask-action=move]");
  expect(page.ask).toHaveBeenCalledExactlyOnceWith({ id: "ask-1", botId: "rover", bot: "Rover", code: null }, "computer");
  await panel({}, FAR, [FAR]);
  expect(texts("[data-move-ask-line]")).toEqual(["Rover didn't move from this computer, so this computer can't move it."]);
  expect(q("[data-move-ask-action=move]")).toBeNull();
});

it("Not now answers the card; in a browser it says to open the chat in the app", async () => {
  await panel();
  await click("[data-move-ask-action=deny]");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "decideRequest", threadId: "t1", requestId: "ask-1", behavior: "deny" }));
  delete (window as { ogb?: unknown }).ogb;
  resetPlaceMovesForTest();
  await panel();
  expect(texts("[data-move-ask-line]")).toEqual(["To move Rover, open this chat in the app on your computer."]);
  expect(texts("[data-move-ask-action]")).toEqual(["Not now"]);
});

it("what refused the last try is on the card, and so is what main says to Move", async () => {
  await panel({ error: "Hetzner has 1 GB free and Rover needs 3 GB.", to: "hetzner" });
  expect(container.textContent).toContain("Hetzner has 1 GB free and Rover needs 3 GB.");
  page.ask.mockRejectedValueOnce(new Error("Error invoking remote method 'place-move:ask': Error: This card is no longer open."));
  await click("[data-move-ask-action=move]");
  expect(container.textContent).toContain("This card is no longer open.");
});

it("while it waits and moves, the chat says how far, to keep this computer awake, and never that it can be closed", async () => {
  const CLOUD = { key: "cloud", kind: "my-cloud", name: "My Cloud" } as const;
  await row({ state: "waiting", place: CLOUD });
  expect(q("[data-move-ask-text]")!.textContent).toBe("Moves to My Cloud once it's done answering");
  expect(q("[data-move-ask-awake]")!.textContent).toBe("This computer carries it, so keep it awake until the move is done.");
  await click("[data-move-ask-cancel]");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "decideRequest", behavior: "deny" }));
  const move = { bot: { id: "rover", name: "" }, to: VPS, state: "moving" as const, step: "copy", cancel: true, progress: { done: 1, total: 4 } };
  now.state = { ...now.state, more: { cloud: "ready", asks: [{ id: "ask-1", botId: "rover", phase: "move", to: VPS, move }] } };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await row({ state: "moving", place: { key: VPS.key, kind: "own-server", name: "Hetzner" } });
  expect(q("[data-move-ask-text]")!.textContent).toBe("Moving Rover to Hetzner… 25%");
  expect(q("[data-move-ask-closable]")).toBeNull();
  await click("[data-move-ask-cancel]");
  expect(page.cancel).toHaveBeenCalledExactlyOnceWith("rover");
  now.state = { ...now.state, more: { cloud: "ready", asks: [{ id: "ask-1", botId: "rover", phase: "move", to: VPS, move: { ...move, state: "failed", error: "Rover couldn't move yet." } }] } };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => {});
  expect(q("[data-move-ask-text]")!.textContent).toBe("Rover couldn't move yet.");
  expect(q("[data-move-ask-closable]")).toBeNull();
  await click("[data-move-ask-retry]");
  expect(page.retry).toHaveBeenCalledExactlyOnceWith("rover");
  // My Cloud's moves are another engine's, which may have a later one for other bots: the card names its own.
  now.state = { ...now.state, more: { cloud: "ready", asks: [{ id: "ask-1", botId: "rover", phase: "move", to: { key: "cloud", name: "My Cloud" }, move: { ...move, to: { key: "cloud", name: "My Cloud" }, cancel: false, state: "failed", error: "Rover couldn't move yet." } }] } };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => {});
  await click("[data-move-ask-retry]");
  expect(cloudPage.botMoveRetry).toHaveBeenCalledExactlyOnceWith("rover");
  expect(page.retry).toHaveBeenCalledOnce();
});

const ON_CLOUD = { state: "moved", wentOn: true, place: { key: "cloud", kind: "my-cloud", name: "My Cloud" }, by: "env-laptop" } as const;
const livesOn = (id: string, name: string) => ({ ...LINE, movedTo: { ...LINE.movedTo!, team: { id, name } } }) as Bot;

it("a card says where the bot lives only while it lives there: once it went on, or came back, it says what happened", async () => {
  await row(ON_CLOUD, ROVER);
  expect(q("[data-move-ask-row]")!.textContent, "it is back here").toBe("Rover moved to My Cloud.");
  await row({ ...ON_CLOUD, wentOn: false }, livesOn(`place-${VPS.key}`, "Hetzner"));
  expect(q("[data-move-ask-row]")!.textContent, "it went on from there").toBe("Rover moved to My Cloud.");
  await row({ state: "moved", wentOn: true, by: "env-laptop", place: { key: "computer", kind: "this-computer", name: "Work laptop" } }, LINE);
  expect(q("[data-move-ask-row]")!.textContent, "it left here again").toBe("Rover moved to Work laptop.");
});

it("this computer can't be closed while My Cloud reaches the bot's folder on it, or while that isn't known", async () => {
  const changes = (folder: string | null, folderLent: boolean) => ({ facts: { teammates: [], folder, folders: 1, engine: null, tools: [], skills: [], hidden: [] }, lending: { folderLent, terminal: false, paused: false } });
  for (const [answer, closable] of [[changes("~/work", true), false], [null, false], [changes("~/work", false), true], [changes(null, false), true]] as const) {
    cloudPage.moveChanges.mockResolvedValueOnce(answer as never);
    await act(async () => root.unmount());
    root = createRoot(container);
    await row(ON_CLOUD, LINE);
    expect(q("[data-move-ask-text]")!.textContent).toBe("Rover lives on My Cloud now.");
    expect(Boolean(q("[data-move-ask-closable]")), JSON.stringify(answer)).toBe(closable);
  }
});

it("a card another computer runs: its own word for itself is that computer, and this one neither carries it nor can be closed for it", async () => {
  const theirs = { by: "env-mini", place: { key: "computer", kind: "home-computer", name: "Mac mini" } } as const;
  await row({ state: "moving", ...theirs });
  expect(q("[data-move-ask-row]")!.textContent).toBe("Moving to Mac mini…");
  await row({ state: "moved", wentOn: true, ...theirs });
  expect(q("[data-move-ask-row]")!.textContent).toBe("Rover moved to Mac mini.");
});

it("only once it lives there does the card say this computer can be closed", async () => {
  await row({ state: "moved", wentOn: true, place: { key: "cloud", kind: "my-cloud", name: "My Cloud" } }, LINE);
  expect(q("[data-move-ask-row]")!.textContent).toBe("Rover lives on My Cloud now.You can close this computer now.Open");
  await row({ state: "moved", wentOn: false, place: { key: MINI.key, kind: "home-computer", name: "Mac mini" } }, livesOn(`place-${MINI.key}`, "Mac mini"));
  expect(q("[data-move-ask-row]")!.textContent).toBe("Rover lives on Mac mini now.Rover works there only while that computer is on.Write to Rover to carry on there.You can close this computer now.Open");
  await row({ state: "moved", wentOn: true, place: { key: "computer", kind: "this-computer", name: "Work laptop" } });
  expect(q("[data-move-ask-row]")!.textContent).toBe("Rover is back on this computer.");
  // The chat as My Cloud's copy shows it here: it is where it says it is.
  await row({ state: "moved", wentOn: true, place: { key: "cloud", kind: "my-cloud", name: "My Cloud" } }, FAR, [FAR, LINE]);
  expect(q("[data-move-ask-open]")).toBeNull();
  // In a browser, "this computer" is not the one that carried it, and nothing says where it lives by now.
  delete (window as { ogb?: unknown }).ogb;
  await row({ state: "moved", wentOn: true, place: { key: "cloud", kind: "my-cloud", name: "My Cloud" } });
  expect(q("[data-move-ask-row]")!.textContent).toBe("Rover moved to My Cloud.");
});

it("says how it ended otherwise, and holds no composer once answered", async () => {
  await row({ state: "overtaken" });
  expect(q("[data-move-ask-row]")!.textContent).toBe("Not moved, because you wrote a new message.");
  await row({ state: "cancelled" });
  expect(q("[data-move-ask-row]")!.textContent).toBe("Move cancelled.");
  await row({ state: "declined", place: { key: "cloud", kind: "my-cloud", name: "My Cloud" } });
  expect(q("[data-move-ask-row]")!.textContent).toBe("Move Rover to My Cloud? Not now");
  await row({ state: "declined", offer: true });
  expect(q("[data-move-ask-row]")!.textContent).toBe("Keep your bots working with MausBot Cloud · Not now");
  expect(pendingApprovals([card({ state: "waiting" })])).toEqual([]);
  expect(pendingApprovals([card()])).toHaveLength(1);
});
