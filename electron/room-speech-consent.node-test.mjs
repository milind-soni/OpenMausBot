import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRoomSpeechConsent } from "./room-speech-consent.mjs";

function fixture() {
  const page = Object.assign(new EventEmitter(), {
    getURL: () => "https://team.example.invalid/chat",
    isDestroyed: () => false,
  });
  const room = {
    id: "room", threadId: "active", name: "Team", mentionsOnly: false, audience: "a".repeat(64),
    members: [{ id: "bot", name: "Ana" }, { id: "link-b", name: "Bee", place: "Lab" }],
    people: [{ name: "Pat", email: "pat@example.invalid" }],
  };
  const prompts = [], stopped = [], requests = [];
  const consent = createRoomSpeechConsent({
    fetch: async (url, init) => {
      requests.push({ url, init });
      return Response.json(room);
    },
    confirm: detail => { prompts.push(detail); return true; },
    stop: () => stopped.push(true),
  });
  return { page, room, prompts, stopped, requests, consent };
}

test("shows the full server audience once and checks it before each use", async () => {
  const f = fixture();
  const call = await f.consent.begin(f.page, "room", "active");
  assert.ok(call);
  assert.deepEqual(f.prompts, [{
    server: "https://team.example.invalid", room: "Team", threadId: "active",
    members: ["Ana", "Bee (Lab)"], people: ["Pat (pat@example.invalid)"],
  }]);
  assert.equal(await call.check(), true);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.requests.length, 3);
  assert.ok(f.requests.every(({ init }) => init.redirect === "error" && init.cache === "no-store"));
  f.room.people = [];
  assert.equal(await call.check(), false);
  assert.equal(f.stopped.length, 1);
  assert.equal(f.page.listenerCount("did-start-navigation"), 0);
});

for (const event of ["did-start-navigation", "destroyed", "render-process-gone"]) {
  test("invalidates pending consent on " + event, async () => {
    const { page, room } = fixture();
    const pending = Promise.withResolvers();
    const shown = Promise.withResolvers();
    const gate = createRoomSpeechConsent({
      fetch: async () => Response.json(room),
      confirm: () => { shown.resolve(); return pending.promise; },
      stop: () => {},
    });
    const first = gate.begin(page, "room", "active");
    await shown.promise;
    page.emit(event);
    pending.resolve(true);
    assert.equal(await first, null);
  });
}

test("a stale approval cannot grant or stop a new call to the same room", async () => {
  const { page, room } = fixture();
  const pending = Promise.withResolvers();
  const shown = Promise.withResolvers();
  let count = 0;
  const gate = createRoomSpeechConsent({
    fetch: async () => Response.json(room),
    confirm: () => { shown.resolve(); return count++ === 0 ? pending.promise : true; },
    stop: () => {},
  });
  const first = gate.begin(page, "room", "active");
  await shown.promise;
  const second = await gate.begin(page, "room", "active");
  pending.resolve(true);
  assert.equal(await first, null);
  assert.equal(await second.check(), true);
  second.stop();
  assert.equal(await second.check(), false);
});

test("rejects unavailable, ambiguous and mismatched audience details before prompting", async () => {
  for (const change of [{ people: null }, { threadId: "other" }, { name: "Team\nOther" }, { audience: "" }, { members: [] }]) {
    const f = fixture();
    Object.assign(f.room, change);
    assert.equal(await f.consent.begin(f.page, "room", "active"), null);
    assert.equal(f.prompts.length, 0);
  }
});

test("the native prompt defaults to cancel and includes every participant", async () => {
  const { confirmRoomSpeech } = await import("./room-speech-consent.mjs");
  const parent = {};
  const controller = new AbortController();
  const dialog = { showMessageBox: async (owner, options) => {
    assert.equal(owner, parent);
    assert.equal(options.defaultId, options.cancelId);
    assert.equal(options.signal, controller.signal);
    for (const word of ["Team", "thread-1", "Ana", "Bee (Lab)", "pat@example.invalid", "https://team.example.invalid"]) {
      assert.ok(options.detail.includes(word));
    }
    return { response: options.cancelId };
  } };
  const t = (key, values) => key + JSON.stringify(values);
  const detail = { server: "https://team.example.invalid", room: "Team", threadId: "thread-1",
    members: ["Ana", "Bee (Lab)"], people: ["Pat (pat@example.invalid)"] };
  assert.equal(await confirmRoomSpeech(dialog, parent, t, detail, controller.signal), false);
});

test("rejects a membership change while the native prompt is open", async () => {
  const { page, room } = fixture();
  const gate = createRoomSpeechConsent({
    fetch: async () => Response.json(room),
    confirm: () => { room.members.pop(); return true; },
    stop: () => {},
  });
  assert.equal(await gate.begin(page, "room", "active"), null);
});

test("confirms pairing explicitly and stops if the connection changes to a session", async () => {
  const f = fixture();
  f.room.paired = true;
  const call = await f.consent.begin(f.page, "room", "active");
  assert.ok(call);
  assert.equal(f.prompts[0].paired, true);
  delete f.room.paired;
  assert.equal(await call.check(), false);
  assert.equal(f.stopped.length, 1);
});

test("Show and tell confirms a paired capture separately and rechecks readers before use", async () => {
  const { createPointConsent } = await import("./room-speech-consent.mjs");
  const { page, room } = fixture();
  const controller = new AbortController();
  const origin = "http://127.0.0.1:8123";
  page.getURL = () => origin + "/";
  const captureId = "capture_123456789";
  const paired = { signal: controller.signal, origin, server: "paired.invalid", fetch: async (url, init) => {
    assert.equal(url, origin + "/api/bots/ada/point-destination");
    assert.deepEqual(JSON.parse(init.body), { threadId: "active", captureId });
    return Response.json({ ...room, paired: true, botId: "ada" });
  } };
  const prompts = [];
  let stops = 0;
  const gate = createPointConsent({ paired, parent: {}, t: (key, args) => key + JSON.stringify(args),
    dialog: { showMessageBox: async (_, options) => { prompts.push(options); return { response: 1 }; } },
    stop: () => stops++ });
  const granted = await gate.begin(page, "ada", "active", captureId);
  assert.ok(granted);
  assert.equal(prompts[0].defaultId, 0);
  assert.match(prompts[0].message, /native.pointConsent.ask/);
  assert.match(prompts[0].detail, /paired.invalid.*Team.*active/);
  assert.match(prompts[0].detail, /pat@example.invalid/);
  const transfer = await granted.take();
  assert.ok(transfer);
  room.people = [];
  assert.equal(await transfer.check(), false);
  assert.equal(stops, 1);
  assert.equal(prompts.length, 1);
});

test("disconnect during the capture prompt invalidates approval", async () => {
  const { createPointConsent } = await import("./room-speech-consent.mjs");
  const { page, room } = fixture();
  const controller = new AbortController();
  const origin = "http://127.0.0.1:8123";
  page.getURL = () => origin + "/";
  const paired = { signal: controller.signal, origin, server: "paired.invalid",
    fetch: async () => Response.json({ ...room, paired: true, botId: "ada" }) };
  const gate = createPointConsent({ paired, parent: {}, t: key => key, stop: () => {},
    dialog: { showMessageBox: async () => { controller.abort(); return { response: 1 }; } } });
  assert.equal(await gate.begin(page, "ada", "active", "capture_123456789"), null);
  assert.ok(controller.signal.aborted);
});

test("a single native Send once confirmation cannot admit two concurrent captures", async () => {
  const { createPointConsent } = await import("./room-speech-consent.mjs");
  const { page, room } = fixture();
  const origin = "http://127.0.0.1:8123";
  page.getURL = () => origin + "/";
  const paired = { signal: new AbortController().signal, origin, server: "paired.invalid",
    fetch: async () => Response.json({ ...room, paired: true, botId: "ada" }) };
  const gate = createPointConsent({ paired, parent: {}, t: key => key, stop: () => {},
    dialog: { showMessageBox: async () => ({ response: 1 }) } });
  const granted = await gate.begin(page, "ada", "active", "capture_123456789");
  assert.ok(granted);
  const claims = await Promise.all([granted.take(), granted.take()]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(await granted.take(), null);
  gate.stop();
  assert.ok(claims.find(Boolean).signal.aborted);
});
