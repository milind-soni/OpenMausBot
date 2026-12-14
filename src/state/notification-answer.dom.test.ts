// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { notificationAnswerAction } from "@/lib/notification-answer";
import type { Action, BotAnnouncement } from "./store";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const bot: BotAnnouncement = {
  id: "bot", threadId: "thread", name: "Fixture", title: "", description: "",
  notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" },
  tasks: [{ threadId: "thread", title: "Thread", createdAt: 1 }],
  messages: [],
};

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const answered: Array<{ path: string; body: unknown }> = [];
let respond: () => Promise<Response>;

const { StoreProvider, useStore } = await import("./store");

let dispatch!: Dispatch<Action>;
function Probe() {
  ({ dispatch } = useStore());
  return null;
}
let root: Root;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeAll(async () => {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string, options?: RequestInit) => {
    if (path.startsWith("/api/bots?")) return json({ bots: [bot], groups: [] });
    if (path.endsWith("/respond")) {
      answered.push({ path, body: JSON.parse(String(options?.body)) });
      return respond();
    }
    return json({});
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await settle();
  FixtureEventSource.opened[0].send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
});
beforeEach(() => { answered.length = 0; });
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

const tap = (behavior: "allow" | "deny", openCard: () => void) => {
  const action = notificationAnswerAction({ botId: "bot", threadId: "thread", requestId: "request-1", behavior }, openCard);
  flushSync(() => dispatch(action!));
};

describe("Allow or Deny on a desktop notification", () => {
  it("answers through the card's own route, with the card's words for a Deny", async () => {
    respond = () => json({ ok: true, outcome: "allowed-once" });
    const openCard = vi.fn();
    tap("allow", openCard);
    await settle();
    tap("deny", openCard);
    await settle();
    expect(answered).toEqual([
      { path: "/api/threads/thread/respond", body: { requestId: "request-1", behavior: "allow" } },
      { path: "/api/threads/thread/respond", body: { requestId: "request-1", behavior: "deny", message: "Denied by the user." } },
    ]);
    expect(openCard).not.toHaveBeenCalled();
  });

  it("opens the card when the request had already been answered or went stale", async () => {
    respond = () => json({ ok: true, outcome: "unavailable" });
    const openCard = vi.fn();
    tap("allow", openCard);
    await settle();
    expect(openCard).toHaveBeenCalledOnce();
  });

  it("opens the card when the route refused the answer", async () => {
    respond = () => json({ error: "Only the owner can answer this." }, 403);
    const openCard = vi.fn();
    tap("allow", openCard);
    await settle();
    expect(openCard).toHaveBeenCalledOnce();
  });
});

describe("notificationAnswerAction", () => {
  it("maps nothing that is not a well-formed Allow or Deny", () => {
    const openCard = vi.fn();
    expect(notificationAnswerAction(null, openCard)).toBeNull();
    expect(notificationAnswerAction({ botId: "bot", threadId: "thread", requestId: "r", behavior: "answer" as "allow" }, openCard)).toBeNull();
    expect(notificationAnswerAction({ botId: "bot", threadId: 1 as unknown as string, requestId: "r", behavior: "allow" }, openCard)).toBeNull();
  });
});
