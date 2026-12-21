import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { createRoomSpeechSession } from "./room-speech-session.mjs";

function fixture() {
  const page = Object.assign(new EventEmitter(), {
    getURL: () => "https://team.example.invalid/chat",
    isDestroyed: () => false,
  });
  const room = {
    id: "room", name: "Team", threadId: "task", members: [{ id: "bot", name: "Ana" }],
    people: [], mentionsOnly: false, audience: "a".repeat(64),
  };
  const posts = [], started = [], stopped = [], notices = [];
  const controls = { selected: true, busy: false, confirmed: true, stop: null };
  const session = createRoomSpeechSession({
    page, selected: () => controls.selected,
    speech: { start: sink => started.push(sink), stop: sink => stopped.push(sink), busy: () => false },
    fetch: async (url, init) => {
      if (init.method !== "POST") return Response.json(room);
      posts.push({ url, init });
      return controls.busy ? Response.json({ code: "speech_busy" }, { status: 409 }) : Response.json({}, { status: 202 });
    },
    confirm: () => controls.confirmed,
    indicator: (detail, stop) => {
      assert.equal(detail.room, "Team");
      controls.stop = stop;
      return () => { controls.stop = null; };
    },
    notify: status => notices.push(status),
  });
  return { page, room, session, posts, started, stopped, controls, notices };
}

test("only sends the first final to the confirmed audience and does not retry busy speech", async () => {
  const f = fixture();
  f.controls.busy = true;
  assert.ok(await f.session.begin("room", "task"));
  assert.ok(await f.session.listen());
  const [sink] = f.started;
  await sink.transcript({ text: "partial", partial: true });
  assert.equal(f.posts.length, 0);
  await sink.transcript({ text: "hello", partial: false });
  await sink.transcript({ text: "duplicate", partial: false });
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].url, "https://team.example.invalid/api/groups/room/speech");
  assert.equal(f.posts[0].init.redirect, "error");
  assert.deepEqual(JSON.parse(f.posts[0].init.body), { text: "hello", threadId: "task", audience: f.room.audience });
  assert.equal(f.notices.at(-1), "busy");
  assert.equal(f.stopped[0], sink);
});

for (const reason of ["navigation", "place", "stop", "audience", "replacement"]) {
  test("discards a late final after " + reason, async () => {
    const f = fixture();
    await f.session.begin("room", "task");
    await f.session.listen();
    const [sink] = f.started;
    if (reason === "navigation") f.page.emit("did-start-navigation");
    if (reason === "place") f.controls.selected = false;
    if (reason === "stop") f.controls.stop();
    if (reason === "audience") f.room.members[0].name = "Changed";
    if (reason === "replacement") sink.replaced();
    await sink.transcript({ text: "private", partial: false });
    assert.equal(f.posts.length, 0);
    assert.equal(f.controls.stop, null);
    assert.equal(await f.session.listen(), false);
  });
}

test("denied consent never starts the helper", async () => {
  const f = fixture();
  f.controls.confirmed = false;
  assert.equal(await f.session.begin("room", "task"), false);
  assert.equal(await f.session.listen(), false);
  assert.equal(f.started.length, 0);
});

test("rechecks the audience before a subsequent turn", async () => {
  const f = fixture();
  await f.session.begin("room", "task");
  await f.session.listen();
  await f.started[0].transcript({ text: "hello", partial: false });
  assert.equal(f.notices.at(-1), "sent");
  f.room.audience = "b".repeat(64);
  assert.equal(await f.session.listen(), false);
  assert.equal(f.started.length, 1);
});

test("stopping while the final audience lookup is pending prevents delivery", async () => {
  const f = fixture();
  await f.session.begin("room", "task");
  await f.session.listen();
  const pending = f.started[0].transcript({ text: "private", partial: false });
  f.controls.stop();
  await pending;
  assert.equal(f.posts.length, 0);
  assert.equal(f.controls.stop, null);
});

test("a callback from a prior turn cannot stop or send into a later turn", async () => {
  const f = fixture();
  await f.session.begin("room", "task");
  await f.session.listen();
  await f.started[0].transcript({ text: "hello", partial: false });
  await f.session.listen();
  f.started[0].end();
  await f.started[0].transcript({ text: "duplicate", partial: false });
  await f.started[1].transcript({ text: "next", partial: false });
  assert.deepEqual(f.posts.map(p => JSON.parse(p.init.body).text), ["hello", "next"]);
});

test("mentions-only speech stays on the Mac until a confirmed member is addressed", async () => {
  const f = fixture();
  f.room.mentionsOnly = true;
  await f.session.begin("room", "task");
  await f.session.listen();
  await f.started[0].transcript({ text: "private", partial: false });
  assert.equal(f.posts.length, 0);
  assert.equal(f.notices.at(-1), "address");
  await f.session.listen();
  await f.started[1].transcript({ text: "Ana, please check", partial: false });
  assert.equal(JSON.parse(f.posts[0].init.body).text, "@Ana please check");
});

test("pause discards the old turn without revoking consent", async () => {
  const f = fixture();
  await f.session.begin("room", "task");
  await f.session.listen();
  f.session.pause();
  assert.equal(f.stopped[0], f.started[0]);
  await f.session.listen();
  await f.started[0].transcript({ text: "old", partial: false });
  await f.started[1].transcript({ text: "new", partial: false });
  assert.deepEqual(f.posts.map(p => JSON.parse(p.init.body).text), ["new"]);
});

for (const change of ["audience", "mentionsOnly"]) {
  test("discards speech if " + change + " changes during capture", async () => {
    const f = fixture();
    assert.ok(await f.session.begin("room", "task"));
    assert.ok(await f.session.listen());
    f.room[change] = change === "audience" ? "b".repeat(64) : true;
    await f.started[0].transcript({ text: "private", partial: false });
    assert.equal(f.posts.length, 0);
    assert.deepEqual(f.notices, ["ended"]);
    assert.equal(f.controls.stop, null);
  });
}

async function directCall(respond) {
  const page = Object.assign(new EventEmitter(), { getURL: () => "https://team.example.invalid", isDestroyed: () => false });
  const posts = [], notices = [];
  let owner, reader = "Pat";
  const session = createRoomSpeechSession({
    page, selected: () => true,
    speech: { start: sink => { owner = sink; }, stop() {}, busy: () => false },
    fetch: async (url, init) => {
      assert.equal(url, "https://team.example.invalid/api/bots/ada/speech");
      const body = JSON.parse(init.body);
      assert.equal(body.threadId, "task");
      assert.equal(body.callId, "call_123456789012");
      if (!body.text) return Response.json({ botId: "ada", name: "Ada", threadId: "task", title: "Work",
        people: [{ name: reader, email: "pat@example.invalid" }], audience: "b".repeat(64) });
      posts.push(body);
      return respond();
    },
    confirm: detail => detail.direct && detail.room === "Ada" && detail.people[0].includes("Pat"),
    indicator: () => () => {}, notify: status => notices.push(status),
  });
  assert.ok(await session.begin("ada", "task", "call_123456789012"));
  assert.ok(await session.listen());
  return {
    session, posts, notices,
    speak: line => owner.transcript(line),
    changeReader: () => { reader = "New reader"; },
  };
}

test("direct calls send the original words only to the confirmed bot and drop refused steering", async () => {
  const { session, posts, notices, speak, changeReader } = await directCall(
    () => Response.json({ code: "speech_busy" }, { status: 409 }),
  );
  await speak({ text: "Ada, continue", partial: false });
  assert.equal(posts[0].text, "Ada, continue");
  assert.ok(posts[0].sendId);
  assert.deepEqual(notices, ["busy"]);
  assert.ok(await session.listen());
  changeReader();
  await speak({ text: "private", partial: false });
  assert.equal(posts.length, 1);
  assert.equal(notices.at(-1), "ended");
});

test("an unconfirmed direct reply ends only its own turn after mute and resume", { timeout: 5000 }, async () => {
  const decoding = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const { session, speak, notices, posts } = await directCall(() => ({
    status: 202,
    json() {
      decoding.resolve();
      return receipt.promise;
    },
  }));
  const previous = speak({ text: "before mute", partial: false });
  await decoding.promise;
  session.pause();
  assert.ok(await session.listen());
  receipt.resolve({ unconfirmed: true });
  await previous;
  assert.deepEqual(notices, []);

  await speak({ text: "after mute", partial: false });
  assert.deepEqual(posts.map(post => post.text), ["before mute", "after mute"]);
  assert.deepEqual(notices, ["ended"]);
});

test("direct calls need an explicit confirmation before reporting sent", async () => {
  const replies = [{ ok: true, unconfirmed: false }, { ok: true }];
  const { session, speak, notices, posts } = await directCall(
    () => Response.json(replies.shift(), { status: 202 }),
  );
  await speak({ text: "first", partial: false });
  assert.deepEqual(notices, ["sent"]);
  assert.ok(await session.listen());
  await speak({ text: "second", partial: false });
  assert.deepEqual(notices, ["sent", "ended"]);
  assert.equal(await session.listen(), false);
  assert.equal(posts.length, 2);
  assert.notEqual(posts[0].sendId, posts[1].sendId);
});
