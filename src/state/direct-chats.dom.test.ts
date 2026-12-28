// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import type { DirectChat } from "../../shared/direct-messages";
import type { AppState } from "./store";

const wire = vi.hoisted(() => ({ api: vi.fn(), frame: null as null | ((frame: { kind: string }) => void) }));
vi.mock("./api", () => ({ api: wire.api }));
vi.mock("@/lib/live-events", () => ({ listenLiveFrames: ({ onFrame }: { onFrame: (frame: { kind: string }) => void }) => { wire.frame = onFrame; return () => { wire.frame = null; }; } }));

const { DIRECT_PATH, useDirectChats, useDirectChatsLoader } = await import("./direct-chats");
const { StoreRefContext } = await import("./store-ref-context");
const { setTeamPeople } = await import("./team-people");

let host: HTMLDivElement, root: Root;
function Probe({ on }: { on: boolean }) {
  useDirectChatsLoader(on);
  return useDirectChats().map((chat) => chat.email).join();
}
const store = { state: () => state as AppState, dispatch: vi.fn() };
let state: Partial<AppState> = {};
const draw = (on: boolean) => act(async () => root.render(createElement(StoreRefContext.Provider, { value: store }, createElement(Probe, { on }))));
const answer = (...emails: string[]) => ({ chats: emails.map((email) => ({ email, at: 1, unread: false })) });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  wire.api.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await draw(false);
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("asks nothing until it is on, and forgets what it held when it is off again", async () => {
  await draw(false);
  expect(wire.api).not.toHaveBeenCalled();
  wire.api.mockResolvedValue(answer("bob"));
  await draw(true);
  expect(wire.api).toHaveBeenCalledWith(DIRECT_PATH, { background: true });
  expect(host.textContent).toBe("bob");
  await draw(false);
  expect(host.textContent).toBe("");
});

it("reads again on a new message, keeps the list when that fails, and takes only the newest answer", async () => {
  wire.api.mockResolvedValue(answer("bob"));
  await draw(true);
  wire.api.mockRejectedValueOnce(new Error("offline"));
  await act(async () => wire.frame!({ kind: "team.direct" }));
  expect(host.textContent).toBe("bob");
  let late!: (value: unknown) => void;
  wire.api.mockReturnValueOnce(new Promise((resolve) => { late = resolve; })).mockResolvedValueOnce(answer("cara", "bob"));
  await act(async () => { wire.frame!({ kind: "team.direct" }); wire.frame!({ kind: "team.direct" }); });
  await act(async () => late(answer("stale")));
  expect(host.textContent).toBe("cara,bob");
  const reads = wire.api.mock.calls.length;
  await act(async () => wire.frame!({ kind: "bot.patched" }));
  expect(wire.api).toHaveBeenCalledTimes(reads);
});

it("says a colleague's new words, whatever is on screen but their own chat", async () => {
  const said: Array<{ title: string; onclick: (() => void) | null }> = [];
  vi.stubGlobal("Notification", class { static permission = "granted"; onclick = null; constructor(public title: string, public options: { body: string }) { said.push(this); } });
  vi.stubGlobal("focus", vi.fn());
  setTeamPeople({ people: [{ email: "bob@acme.test", name: "Bob Chen", role: "member" }], me: null, admin: false, needsYou: [] });
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true), hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  onTestFinished(() => { setTeamPeople(null); focused.mockRestore(); hidden.mockRestore(); state = {}; });
  const read = (...chats: DirectChat[]) => { wire.api.mockResolvedValue({ chats }); return act(async () => wire.frame!({ kind: "team.direct" })); };
  const from = (email: string, at: number, extra: Partial<DirectChat> = {}): DirectChat => ({ email, at, unread: true, last: { text: `words at ${at}`, mine: false }, ...extra });
  const titles = () => said.splice(0).map((one) => one.title);

  wire.api.mockResolvedValue({ chats: [from("bob@acme.test", 1)] });
  await draw(true);
  expect(titles(), "what was there already").toEqual([]);
  await read(from("bob@acme.test", 1), from("cara@acme.test", 2));
  expect(titles()).toEqual(["Cara"]);
  hidden.mockReturnValue(true);
  await read(from("bob@acme.test", 3), from("cara@acme.test", 2));
  expect(said[0]).toMatchObject({ title: "Bob Chen", options: { body: "words at 3" } });
  said[0]!.onclick!();
  expect(store.dispatch).toHaveBeenCalledWith({ type: "showDirect", peer: "bob@acme.test" });
  expect(titles()).toHaveLength(1);
  await read(from("bob@acme.test", 3), from("cara@acme.test", 4, { last: { text: "mine", mine: true } }), from("dan@acme.test", 5, { unread: false }));
  expect(titles(), "one's own words, and what was read elsewhere").toEqual([]);
  state = { activeView: "direct", directPeer: "bob@acme.test" };
  await read(from("bob@acme.test", 6));
  expect(titles(), "the chat in view").toEqual([]);
  focused.mockReturnValue(false);
  await read(from("bob@acme.test", 7));
  expect(titles(), "the same chat behind another window").toEqual(["Bob Chen"]);
  focused.mockReturnValue(true);
  for (const [at, cover] of [{ pluginsOpen: true }, { skillsFinder: {} }].entries()) {
    state = { activeView: "direct", directPeer: "bob@acme.test", ...cover };
    await read(from("bob@acme.test", 8 + at));
    expect(titles(), JSON.stringify(cover)).toEqual(["Bob Chen"]);
  }
});
