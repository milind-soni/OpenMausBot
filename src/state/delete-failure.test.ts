// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Action, AppState, BotAnnouncement, Group } from "./store";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
}
const { StoreProvider, useStore } = await import("./store");

const bot = (id: string): BotAnnouncement => ({
  id, threadId: `${id}-t`, name: id, title: "", description: "", notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" }, tasks: [{ threadId: `${id}-t`, title: "Thread", createdAt: 1 }], messages: [],
});
const room = { id: "room", threadId: "room-t", name: "Launch week", memberIds: ["scout"], createdAt: 1, messages: [], tasks: [], unread: false, bulletin: "", defaultResponder: { kind: "mentions" } } as unknown as Group;
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

let seen: AppState, dispatch: Dispatch<Action>, root: Root, refused: boolean;
const Probe = () => { ({ state: seen, dispatch } = useStore()); return null; };
const said = () => ({ bots: seen.bots.map((one) => one.id), groups: seen.groups.map((one) => one.id), error: seen.error ?? null });

beforeEach(async () => {
  refused = true;
  FixtureEventSource.opened = [];
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return refused ? json({ error: "Only an admin can delete it." }, 403) : json({ ok: true });
    if (path.startsWith("/api/bots?")) return json({ bots: [bot("maus"), bot("scout")], groups: [room] });
    if (path === "/api/instances") return json({ instances: [] });
    if (path.startsWith("/api/routines")) return json({ routines: [], runs: [] });
    if (path.startsWith("/api/webhooks")) return json({ webhooks: [], attempts: [] });
    return json({});
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await settle();
  FixtureEventSource.opened[0]!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "run:0" }) });
  await settle();
});
afterEach(() => { flushSync(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

it.each([
  ["a bot", { type: "deleteBot", botId: "scout" }, { bots: ["maus"], groups: ["room"] }],
  ["a group chat", { type: "deleteGroup", groupId: "room" }, { bots: ["maus", "scout"], groups: [] }],
] as const)("tells whoever asked why %s could not be deleted, else the page, and drops it once it is", async (_what, action, left) => {
  const before = said(), onError = vi.fn();
  dispatch({ ...action, onError });
  await settle();
  expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 403, message: "Only an admin can delete it." }));
  expect(said()).toEqual({ ...before, error: null });
  dispatch(action);
  await settle();
  expect(said()).toEqual({ ...before, error: "Only an admin can delete it." });
  refused = false;
  dispatch({ ...action, onError });
  await settle();
  expect(said()).toMatchObject(left);
  expect(onError).toHaveBeenCalledOnce();
});
