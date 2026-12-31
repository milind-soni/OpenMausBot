import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createPointConsent, createRoomSpeechConsent } from "./room-speech-consent.mjs";

function fixture() {
  const page = Object.assign(new EventEmitter(), {
    getURL: () => "https://team.example.invalid/chat",
    isDestroyed: () => false,
  });
  const room = {
    id: "room", threadId: "active", name: "Team", meetingId: "meeting-one", audience: "a".repeat(64),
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
  const call = await f.consent.begin(f.page, "room", "active", undefined, "meeting-one");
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
    const first = gate.begin(page, "room", "active", undefined, "meeting-one");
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
  const first = gate.begin(page, "room", "active", undefined, "meeting-one");
  await shown.promise;
  const second = await gate.begin(page, "room", "active", undefined, "meeting-one");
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
    assert.equal(await f.consent.begin(f.page, "room", "active", undefined, "meeting-one"), null);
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
  assert.equal(await gate.begin(page, "room", "active", undefined, "meeting-one"), null);
});

test("confirms pairing explicitly and stops if the connection changes to a session", async () => {
  const f = fixture();
  f.room.paired = true;
  const call = await f.consent.begin(f.page, "room", "active", undefined, "meeting-one");
  assert.ok(call);
  assert.equal(f.prompts[0].paired, true);
  delete f.room.paired;
  assert.equal(await call.check(), false);
  assert.equal(f.stopped.length, 1);
});

test("Show and tell confirms a paired capture separately and rechecks readers before use", async () => {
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
  assert.match(prompts[0].detail, /native\.pointConsent\.destination/);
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

function captureTransfer() {
  const { page, room } = fixture();
  const origin = "http://127.0.0.1:8123";
  page.getURL = () => origin + "/";
  const connection = new AbortController();
  const paired = { signal: connection.signal, origin, server: "paired.invalid",
    fetch: async () => Response.json({ ...room, paired: true, botId: "ada" }) };
  const gate = createPointConsent({ paired, parent: {}, t: key => key, stop: () => {},
    dialog: { showMessageBox: async () => ({ response: 1 }) } });
  const draft = { botId: "ada", threadId: "active", text: "original", pictures: [new Uint8Array([1]), new Uint8Array([2])] };
  return { page, room, gate, draft, connection };
}

test("native capture sends only the draft present before confirmation", async () => {
  const f = captureTransfer();
  const pictures = [];
  const sent = [];
  const pending = f.gate.send(f.page, f.draft, {
    upload: async bytes => { pictures.push(bytes[0]); return pictures.length; },
    submit: async message => { sent.push(message); },
  });
  f.draft.text = "replacement";
  f.draft.pictures[0][0] = 9;
  f.draft.botId = "other";
  assert.equal(await pending, true);
  assert.deepEqual(pictures, [1, 2]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].botId, "ada");
  assert.equal(sent[0].text, "original");
  assert.equal(sent[0].audience, f.room.audience);
  assert.deepEqual(sent[0].attachments, [1, 2]);
  assert.equal(f.page.listenerCount("destroyed"), 0);
});

for (const change of ["readers", "disconnect", "navigation", "after last upload"]) {
  test("native capture stops before more bytes or submission on " + change, async () => {
    const f = captureTransfer();
    let uploads = 0;
    const ok = await f.gate.send(f.page, f.draft, {
      upload: async () => {
        uploads++;
        if (change === "disconnect") f.connection.abort();
        else if (change === "navigation") f.page.emit("did-start-navigation");
        else if (change === "readers" || uploads === 2) f.room.people = [];
        return uploads;
      },
      submit: async () => assert.fail("destination changed"),
    });
    assert.equal(ok, false);
    assert.equal(uploads, change === "after last upload" ? 2 : 1);
    assert.equal(f.page.listenerCount("destroyed"), 0);
  });
}

test("failed upload releases the capture and never submits a partial draft", async () => {
  const f = captureTransfer();
  let active;
  await assert.rejects(f.gate.send(f.page, f.draft, {
    upload: async (_, destination, signal) => {
      active = signal;
      assert.equal(destination.audience, f.room.audience);
      throw new Error("upload failed");
    },
    submit: async () => assert.fail("incomplete"),
  }), /upload failed/);
  assert.ok(active.aborted);
  assert.equal(f.page.listenerCount("destroyed"), 0);
});

test("cancel during upload aborts the pending request", async () => {
  const f = captureTransfer();
  assert.equal(await f.gate.send(f.page, f.draft, {
    upload: async (_, __, signal) => {
      f.gate.stop();
      assert.ok(signal.aborted);
    },
    submit: async () => assert.fail("cancelled"),
  }), false);
});

test("a lost paired receipt keeps capture and upload IDs stable only for that draft", async () => {
  const f = captureTransfer();
  const receipts = [];
  const transfer = {
    upload: async (_, { uploadId }) => uploadId,
    submit: async draft => { receipts.push(draft); if (receipts.length === 1) throw new Error("receipt lost"); },
  };
  f.draft.deliveryId = "first";
  await assert.rejects(f.gate.send(f.page, f.draft, transfer), /receipt lost/);
  await f.gate.send(f.page, f.draft, transfer);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal(new Set(receipts[1].attachments).size, 2);
  f.draft.deliveryId = "second";
  await f.gate.send(f.page, f.draft, transfer);
  assert.notEqual(receipts[1].captureId, receipts[2].captureId);
  assert.notDeepEqual(receipts[1].attachments, receipts[2].attachments);
});

test("signed-in captures bind approval to the selected HTTPS origin and stop on sign-out", async () => {
  const { page, room } = fixture();
  const controller = new AbortController();
  const origin = "https://team.example.invalid";
  let reads = 0;
  let reply = { ...room, botId: "ada" };
  const signedIn = { page, origin, signal: controller.signal, fetch: async (url, init) => {
    reads++;
    assert.equal(url, origin + "/api/bots/ada/point-destination");
    assert.equal(init.redirect, "error");
    return Response.json(reply);
  } };
  const prompts = [];
  const gate = createPointConsent({ signedIn, parent: {}, t: (key, args) => key + JSON.stringify(args),
    dialog: { showMessageBox: async (_, options) => { prompts.push(options); return { response: 1 }; } } });
  const begin = () => gate.begin(page, "ada", "active", "capture_123456789");
  page.getURL = () => "https://elsewhere.invalid/";
  assert.equal(await begin(), null);
  assert.equal(reads, 0);
  page.getURL = () => origin + "/";
  reply.paired = true;
  assert.equal(await begin(), null);
  delete reply.paired;
  const grant = await begin();
  assert.ok(grant);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].detail, /native\.pointConsent\.signedInDestination.*team\.example\.invalid.*Team.*active/);
  const transfer = await grant.take();
  assert.ok(transfer);
  controller.abort();
  assert.ok(transfer.signal.aborted);
  assert.equal(await begin(), null);
});

test("a second page on the same origin cannot approve another page's captures", async () => {
  const { page, room } = fixture();
  const signedIn = {
    page, origin: new URL(page.getURL()).origin, signal: new AbortController().signal,
    fetch: async () => Response.json({ ...room, botId: "ada" }),
  };
  let prompts = 0;
  const gate = createPointConsent({ signedIn, parent: {}, t: key => key,
    dialog: { showMessageBox: async () => { prompts++; return { response: 1 }; } } });
  assert.equal(await gate.begin(fixture().page, "ada", "active", "capture_123456789"), null);
  assert.equal(prompts, 0);
});

test("direct speech explains missing reader names without hiding named readers", async () => {
  const { confirmRoomSpeech } = await import("./room-speech-consent.mjs");
  const prompts = [];
  const dialog = { showMessageBox: async (_, options) => {
    prompts.push(options.detail);
    return { response: 0 };
  } };
  for (const people of [[], ["Pat"]]) {
    const destination = { direct: true, server: "https://self.invalid", room: "Ada", threadId: "chat", members: [], people };
    await confirmRoomSpeech(dialog, {}, key => key, destination, new AbortController().signal);
  }
  assert.match(prompts[0], /native\.directSpeech\.readersUnknown/);
  assert.match(prompts[1], /• Pat/);
  assert.doesNotMatch(prompts[1], /readersUnknown/);
});

test("single-owner servers show Only you and remember consent until readers change", async () => {
  const { page, room } = fixture();
  const origin = "https://self.example.invalid";
  page.getURL = () => origin + "/";
  let reply = { ...room, botId: "ada", people: [], onlyYou: true };
  const signedIn = { page, origin, signal: new AbortController().signal, fetch: async () => Response.json(reply) };
  const prompts = [];
  const remembered = new Set();
  const gate = createPointConsent({
    signedIn, parent: {}, remember: remembered,
    t: (key, args) => key + (args ? JSON.stringify(args) : ""),
    dialog: { showMessageBox: async (_, options) => { prompts.push(options); return { response: prompts.length === 1 ? 2 : 1 }; } },
  });
  const first = await gate.begin(page, "ada", "active", "capture_123456789");
  assert.ok(first);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].detail, /• native\.directSpeech\.onlyYou/);
  assert.doesNotMatch(prompts[0].detail, /readersUnknown/);
  assert.deepEqual(prompts[0].buttons, ["native.common.cancel", "native.pointConsent.allow", "native.pointConsent.allowServer"]);
  first.stop();

  const second = await gate.begin(page, "ada", "active", "capture_987654321");
  assert.ok(second);
  assert.equal(prompts.length, 1);
  second.stop();

  // Adding another reader or losing single-owner status prompts again.
  reply = { ...room, botId: "ada", people: [{ name: "Pat", email: "pat@example.invalid" }] };
  const third = await gate.begin(page, "ada", "active", "capture_555555555");
  assert.ok(third);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].detail, /• Pat \(pat@example\.invalid\)/);
  third.stop();

  // Reject malformed non-boolean onlyYou.
  reply = { ...room, botId: "ada", people: [], onlyYou: "yes" };
  assert.equal(await gate.begin(page, "ada", "active", "capture_666666666"), null);

  // Unknown-audience servers (no onlyYou and no named readers) never offer or remember Always allow.
  const unknownRemembered = new Set();
  const unknownPrompts = [];
  reply = { ...room, botId: "ada", people: [] };
  const unknownGate = createPointConsent({
    signedIn, parent: {}, remember: unknownRemembered,
    t: (key, args) => key + (args ? JSON.stringify(args) : ""),
    dialog: { showMessageBox: async (_, options) => { unknownPrompts.push(options); return { response: 1 }; } },
  });
  const u1 = await unknownGate.begin(page, "ada", "active", "capture_777777777");
  assert.ok(u1);
  assert.deepEqual(unknownPrompts[0].buttons, ["native.common.cancel", "native.pointConsent.allow"]);
  assert.equal(unknownRemembered.size, 0);
  u1.stop();
  const u2 = await unknownGate.begin(page, "ada", "active", "capture_888888888");
  assert.ok(u2);
  assert.equal(unknownPrompts.length, 2);
  u2.stop();
});
