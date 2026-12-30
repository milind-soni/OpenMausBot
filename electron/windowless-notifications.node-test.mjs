import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createWindowlessNotifications, LOOK_MS, STALE_MS } from "./windowless-notifications.mjs";

const HOME = "http://127.0.0.1:8799";
const notice = (threadId) => ({ kind: "done", botId: "scout", threadId, title: "Scout finished", body: "Done" });

/** A server that speaks /api/events, and the app's side of it, with the window closed unless a test opens it. */
async function world(t) {
  const asked = [], open = new Set(), shown = [], slept = [];
  let answer = 200;
  const server = createServer((req, res) => {
    asked.push(new URL(req.url, HOME).searchParams.get("since"));
    if (answer !== 200) return void res.writeHead(answer).end();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ kind: "hello", cursor: `s:${asked.length}0`, resumed: asked.at(-1) !== null })}\n\n`);
    open.add(res);
    res.once("close", () => open.delete(res));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const at = { now: 0, window: false, stopping: false, saved: null, cloud: null }, remote = [];
  const here = (route) => `http://127.0.0.1:${server.address().port}${route}`;
  const heard = createWindowlessNotifications({
    window: () => (at.window ? { isDestroyed: () => false } : null), stopping: () => at.stopping, environment: () => at.saved, homeOrigin: () => at.cloud, localOrigin: () => HOME,
    localRequest: (route, init) => fetch(here(route), init),
    fetch: (url, init) => { const { origin, pathname, search } = new URL(url); remote.push(origin); return fetch(here(pathname + search), init); },
    now: () => at.now, setTimer: () => ({}),
    show: (origin, frame) => shown.push([origin, frame.threadId]), sleeping: (origin) => slept.push(origin),
  });
  const until = async (done) => { for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5)); assert.ok(done(), done.toString()); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  const send = (frame, id) => { for (const res of open) res.write(`${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(frame)}\n\n`); };
  const look = (ms = 0) => { at.now += ms; heard.look(); };
  return { at, asked, remote, open, shown, slept, until, settle, send, look, heard, refuse: (status) => { answer = status; } };
}

test("a window that closes hands its notifications to main, each shown once", async (t) => {
  const w = await world(t);
  w.at.window = true;
  w.heard.start();
  await w.settle();
  assert.deepEqual(w.asked, [], "a page is there to hear them");
  w.at.window = false;
  w.look();
  w.look();
  await w.until(() => w.open.size === 1);
  w.send({ kind: "message", threadId: "t1" });
  w.send({ kind: "notify", notification: notice("t1") }, "s:11");
  await w.until(() => w.shown.length > 0);
  await w.settle();
  assert.deepEqual(w.shown, [[HOME, "t1"]]);
});

test("a window that opens takes over at once, before the next look closes main's stream", async (t) => {
  const w = await world(t);
  w.heard.start();
  await w.until(() => w.open.size === 1);
  w.at.window = true;
  w.send({ kind: "notify", notification: notice("t1") }, "s:11");
  await w.settle();
  assert.deepEqual(w.shown, []);
  w.look(LOOK_MS);
  await w.until(() => w.open.size === 0);
  w.at.window = false;
  w.look();
  await w.until(() => w.asked.length === 2);
  assert.equal(w.asked[1], null, "what the page already heard is not asked for again");
});

test("a dropped or silent stream goes on from the last event heard", async (t) => {
  const w = await world(t);
  w.heard.start();
  await w.until(() => w.open.size === 1);
  w.send({ kind: "notify", notification: notice("t1") }, "s:11");
  await w.until(() => w.shown.length === 1);
  for (const res of w.open) res.end();
  await w.until(() => w.open.size === 0);
  await w.settle();
  w.look(LOOK_MS);
  await w.until(() => w.open.size === 1);
  assert.equal(w.asked[1], "s:11");
  w.look(STALE_MS);
  await w.until(() => w.asked.length === 3 && w.open.size === 1);
  assert.equal(w.asked[2], "s:11");
});

test("a new place connects immediately during another place's retry delay", async (t) => {
  const w = await world(t);
  w.refuse(401);
  w.heard.start();
  await w.until(() => w.asked.length === 1);
  w.refuse(200);
  w.at.cloud = "https://cloud.test";
  w.look();
  await w.until(() => w.open.size === 1);
  assert.deepEqual(w.asked, [null, null]);
  assert.deepEqual(w.remote, [w.at.cloud]);
});

test("a place that refuses is asked less and less often, and a changed place is followed", async (t) => {
  const w = await world(t);
  w.refuse(401);
  w.heard.start();
  await w.until(() => w.asked.length === 1);
  for (let i = 0; i < 60; i++) { await new Promise((resolve) => setTimeout(resolve, 5)); w.look(LOOK_MS); }
  assert.ok(w.asked.length <= 9, `asked ${w.asked.length} times in five minutes`);
  w.refuse(200);
  await w.settle();
  w.look(60_000);
  await w.until(() => w.open.size === 1);
  const before = w.asked.length;
  w.at.cloud = "https://cloud.test";
  w.look(LOOK_MS);
  await w.until(() => w.asked.length === before + 1 && w.open.size === 1);
  w.send({ kind: "notify", notification: notice("t2") }, "s:99");
  await w.until(() => w.shown.length === 1);
  assert.deepEqual(w.shown, [["https://cloud.test", "t2"]]);
  assert.deepEqual(w.remote, ["https://cloud.test"], "only the Cloud is asked over the network");
});

test("a Cloud going to sleep is let go", async (t) => {
  const w = await world(t);
  w.heard.start();
  await w.until(() => w.open.size === 1);
  w.send({ kind: "power", state: "sleeping" });
  await w.until(() => w.open.size === 0);
  assert.deepEqual(w.slept, [HOME]);
});

test("a Team Cloud is not followed, nor any place once the app is quitting", async (t) => {
  const w = await world(t);
  w.at.saved = { origin: "https://team.test", team: { id: "acme" } };
  w.heard.start();
  w.at.saved = { origin: "https://server.test" };
  w.at.stopping = true;
  w.look(LOOK_MS);
  await w.settle();
  assert.deepEqual(w.asked, []);
  w.at.stopping = false;
  w.look(LOOK_MS);
  await w.until(() => w.open.size === 1);
  assert.deepEqual(w.remote, ["https://server.test"]);
});
