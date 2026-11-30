import { expect, it, vi } from "vitest";
import type { Cdp, CdpListeners } from "../browser-sites.ts";
import { createBrowserSeats } from "../host/browser-seats.ts";
import { TurnResources } from "../turn-resources.ts";
import { createRecordings } from "./recording.ts";

const url = "ws://127.0.0.1:9222/devtools/browser/fixture";
const target = (session = "fixture") => ({ session, isCurrent: () => true });
function connection() {
  const close = vi.fn();
  const cdp: Cdp = { send: async () => ({}), close };
  return { cdp, close, connect: async () => cdp };
}

it("claims the browser before connecting, blocks bot calls, and releases on stop or discard", async () => {
  const browser = connection(), resources = new TurnResources();
  const bot = { threadId: "t1", generation: "bot-turn" };
  const recordings = createRecordings({ connect: browser.connect, resources });
  expect(await recordings.start("bot", "t1", url, "owner", target())).toHaveProperty("startedAt");
  expect(resources.claim("browser:fixture", bot)).toBe(false);
  expect(await recordings.start("other", "t2", url, "owner", target())).toMatchObject({ status: 409 });
  expect(await recordings.stop("bot", "t1")).toHaveProperty("events");
  expect(resources.free("browser:fixture")).toBe(true);
  expect(await recordings.start("bot", "t1", url, "owner", target())).toHaveProperty("startedAt");
  await recordings.cancel("bot", "t1");
  expect(resources.free("browser:fixture")).toBe(true);
});

it.each(["stop", "cancel", "revoke", "access"])("closes a pending connection cancelled by %s without auto-attaching", async (action) => {
  const browser = connection(), resources = new TurnResources();
  const send = vi.fn(async () => ({}));
  browser.cdp.send = send;
  let resolve: (cdp: Cdp) => void = () => {};
  const pending = new Promise<Cdp>((done) => { resolve = done; });
  let live = true;
  const recordings = createRecordings({ connect: () => pending, resources });
  const started = recordings.start("bot", "t1", url, "owner", { session: "fixture", isCurrent: () => live });
  expect(resources.free("browser:fixture")).toBe(false);
  if (action === "stop") expect(await recordings.stop("bot", "t1")).toMatchObject({ status: 409 });
  if (action === "cancel") expect(await recordings.cancel("bot", "t1")).toBe(true);
  if (action === "revoke") expect(await recordings.cancelSession("owner")).toBe(1);
  if (action === "access") { live = false; recordings.recheck(); }
  await vi.waitFor(() => expect(resources.free("browser:fixture")).toBe(true));
  resolve(browser.cdp);
  expect(await started).toMatchObject({ status: 409 });
  expect(browser.close).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it("closes all revoked live and attached pending watches before awaiting cleanup", async () => {
  const resources = new TurnResources();
  const connections: ReturnType<typeof connection>[] = [];
  let opening: CdpListeners | undefined;
  let release: () => void = () => {};
  const gate = new Promise<void>((done) => { release = done; });
  const recordings = createRecordings({ resources, connect: async (_url, _timeout, listeners) => {
    const browser = connection();
    if (connections.length === 2) {
      opening = listeners;
      browser.cdp.send = async () => { await gate; return {}; };
    }
    connections.push(browser);
    return browser.cdp;
  } });
  await recordings.start("bot", "t1", url, "owner", target("one"));
  await recordings.start("bot", "t2", url, "owner", target("two"));
  const pending = recordings.start("bot", "t3", url, "owner", target("three"));
  await Promise.resolve();
  const cancelled = recordings.cancelSession("owner");
  expect(connections.every((browser) => browser.close.mock.calls.length === 1)).toBe(true);
  opening?.event?.({ method: "Target.attachedToTarget", params: { sessionId: "late", targetInfo: { type: "page" } } });
  expect(await cancelled).toBe(3);
  release();
  expect(await pending).toMatchObject({ status: 409 });
  expect(["one", "two", "three"].every((session) => resources.free(`browser:${session}`))).toBe(true);
});

it("releases a failed claim connection and allows an immediate retry", async () => {
  const browser = connection(), resources = new TurnResources();
  let attempts = 0;
  const recordings = createRecordings({ resources, connect: async () => {
    if (attempts++ === 0) throw new Error("offline");
    return browser.cdp;
  } });
  expect(await recordings.start("bot", "t1", url, "owner", target())).toMatchObject({ status: 503 });
  expect(resources.free("browser:fixture")).toBe(true);
  expect(await recordings.start("bot", "t1", url, "owner", target())).toHaveProperty("startedAt");
  await recordings.cancelSession("owner");
});

it("does not hand an idle demonstration to a waiting bot", async () => {
  const resources = new TurnResources(), browser = connection();
  const recordings = createRecordings({ resources, connect: browser.connect });
  await recordings.start("bot", "t1", url, "owner", target());
  let active = true, clock = 0;
  const bot = { threadId: "t1", generation: "bot-turn" };
  const seats = createBrowserSeats({
    resources, claim: (owner, resource) => resources.claim(resource, owner), active: () => active,
    working: (session) => recordings.working(session), holderOf: () => ({}), language: () => undefined,
    row() {}, waitStarted() {}, waitEnded() {}, callWaitMs: 10, actWithinMs: 1, idleHandoverMs: 1, pollMs: 1,
    now: () => clock += 100_000,
  });
  expect(await seats.take(bot, "fixture")).toContain("NOT performed");
  expect(resources.owns("browser:fixture", bot)).toBe(false);
  active = false;
  await recordings.cancelSession("owner");
});
