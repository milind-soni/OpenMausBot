import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { createRoomSpeechSession, LIVE_CHECK_MS } from "./room-speech-session.mjs";

function fixture(approve) {
  const page = Object.assign(new EventEmitter(), {
    getURL: () => "https://team.example.invalid/chat",
    isDestroyed: () => false,
  });
  const room = {
    id: "room", name: "Team", threadId: "task", members: [{ id: "bot", name: "Ana" }],
    people: [], meetingId: "meeting-one", audience: "a".repeat(64),
  };
  const posts = [], started = [], stopped = [], notices = [], reasons = [];
  const controls = { selected: true, busy: false, confirmed: true, stop: null };
  const session = createRoomSpeechSession({
    page, approve, selected: () => controls.selected,
    speech: { start: sink => started.push(sink), stop: sink => stopped.push(sink), busy: () => false },
    fetch: async (url, init) => {
      if (!JSON.parse(init.body).text) return controls.onRead ? controls.onRead(init.signal) : Response.json(room);
      posts.push({ url, init });
      if (controls.onPost) return controls.onPost(init.signal);
      return controls.busy ? Response.json({ code: "speech_busy" }, { status: 409 }) : Response.json({}, { status: 202 });
    },
    confirm: () => controls.confirmed,
    indicator: (detail, stop) => {
      assert.equal(detail.room, "Team");
      controls.stop = stop;
      return () => { controls.stop = null; };
    },
    notify: (status, why) => { notices.push(status); reasons.push(why); },
  });
  return { page, room, session, posts, started, stopped, controls, notices, reasons };
}

test("only sends the first final to the confirmed audience and does not retry busy speech", async () => {
  const f = fixture();
  f.controls.busy = true;
  assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
  assert.ok(await f.session.listen());
  const [sink] = f.started;
  await sink.transcript({ text: "partial", partial: true });
  assert.equal(f.posts.length, 0);
  await sink.transcript({ text: "hello", partial: false });
  await sink.transcript({ text: "duplicate", partial: false });
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].url, "https://team.example.invalid/api/groups/room/speech");
  assert.equal(f.posts[0].init.redirect, "error");
  assert.deepEqual(JSON.parse(f.posts[0].init.body), { text: "hello", threadId: "task", meetingId: "meeting-one", audience: f.room.audience });
  assert.equal(f.notices.at(-1), "busy");
  assert.equal(f.stopped[0], sink);
});

for (const reason of ["navigation", "place", "stop", "audience", "replacement"]) {
  test("discards a late final after " + reason, async () => {
    const f = fixture();
    await f.session.begin("room", "task", undefined, "meeting-one");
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
  assert.equal(await f.session.begin("room", "task", undefined, "meeting-one"), false);
  assert.equal(await f.session.listen(), false);
  assert.equal(f.started.length, 0);
});

test("rechecks the audience before a subsequent turn", async () => {
  const f = fixture();
  await f.session.begin("room", "task", undefined, "meeting-one");
  await f.session.listen();
  await f.started[0].transcript({ text: "hello", partial: false });
  assert.equal(f.notices.at(-1), "sent");
  f.room.audience = "b".repeat(64);
  assert.equal(await f.session.listen(), false);
  assert.equal(f.started.length, 1);
});

test("stopping while the final audience lookup is pending prevents delivery", async () => {
  const f = fixture();
  await f.session.begin("room", "task", undefined, "meeting-one");
  await f.session.listen();
  const pending = f.started[0].transcript({ text: "private", partial: false });
  f.controls.stop();
  await pending;
  assert.equal(f.posts.length, 0);
  assert.equal(f.controls.stop, null);
});

test("Stop during the audience check discards the transcript before sending", { timeout: 5000 }, async () => {
  const f = fixture();
  assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
  assert.ok(await f.session.listen());
  const checking = Promise.withResolvers();
  const reply = Promise.withResolvers();
  f.controls.onRead = signal => {
    checking.resolve(signal);
    return reply.promise;
  };
  const pending = f.started[0].transcript({ text: "private", partial: false });
  const signal = await checking.promise;
  assert.equal(signal.aborted, false);
  f.controls.stop();
  assert.equal(signal.aborted, true);
  reply.resolve(Response.json(f.room));
  await pending;
  assert.equal(f.posts.length, 0);
  assert.deepEqual(f.notices, ["ended"]);
  assert.equal(await f.session.listen(), false);
});

for (const outcome of ["success", "failure"]) {
  test("Stop aborts a room send and ignores late " + outcome + " after restart", { timeout: 5000 }, async () => {
    const f = fixture();
    const sending = Promise.withResolvers();
    const reply = Promise.withResolvers();
    f.controls.onPost = signal => {
      sending.resolve(signal);
      return reply.promise;
    };
    assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
    assert.ok(await f.session.listen());
    const pending = f.started[0].transcript({ text: "first", partial: false });
    const signal = await sending.promise;
    assert.equal(signal.aborted, false);
    f.controls.stop();
    assert.equal(signal.aborted, true);
    assert.equal(f.controls.stop, null);

    delete f.controls.onPost;
    assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
    assert.ok(await f.session.listen());
    if (outcome === "success") reply.resolve(Response.json({}, { status: 202 }));
    else reply.reject(new Error("disconnected"));
    await pending;
    assert.deepEqual(f.notices, ["ended"]);
    await f.started[1].transcript({ text: "second", partial: false });
    assert.deepEqual(f.posts.map(p => JSON.parse(p.init.body).text), ["first", "second"]);
    assert.deepEqual(f.notices, ["ended", "sent"]);
    f.session.stop();
  });
}

test("a callback from a prior turn cannot stop or send into a later turn", async () => {
  const f = fixture();
  await f.session.begin("room", "task", undefined, "meeting-one");
  await f.session.listen();
  await f.started[0].transcript({ text: "hello", partial: false });
  await f.session.listen();
  f.started[0].end();
  await f.started[0].transcript({ text: "duplicate", partial: false });
  await f.started[1].transcript({ text: "next", partial: false });
  assert.deepEqual(f.posts.map(p => JSON.parse(p.init.body).text), ["hello", "next"]);
});

test("sends the original words for the meeting to choose responders", async () => {
  const f = fixture();
  assert.equal(await f.session.begin("room", "task"), false);
  assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
  await f.session.listen();
  await f.started[0].transcript({ text: "Ana, please check", partial: false });
  assert.equal(JSON.parse(f.posts[0].init.body).text, "Ana, please check");
});

test("pause discards the old turn without revoking consent", async () => {
  const f = fixture();
  await f.session.begin("room", "task", undefined, "meeting-one");
  await f.session.listen();
  f.session.pause();
  assert.equal(f.stopped[0], f.started[0]);
  await f.session.listen();
  await f.started[0].transcript({ text: "old", partial: false });
  await f.started[1].transcript({ text: "new", partial: false });
  assert.deepEqual(f.posts.map(p => JSON.parse(p.init.body).text), ["new"]);
});

for (const change of ["audience", "meetingId"]) {
  test("discards speech if " + change + " changes during capture", async () => {
    const f = fixture();
    assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
    assert.ok(await f.session.listen());
    f.room[change] = change === "audience" ? "b".repeat(64) : "meeting-two";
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

for (const result of ["unchanged", "changed", "offline", "restart"]) {
  test("delayed audience check: " + result, { timeout: 5000 }, async () => {
    const f = fixture();
    assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    f.controls.onRead = () => {
      delete f.controls.onRead;
      entered.resolve();
      return pending.promise;
    };
    const previous = f.session.listen();
    await entered.promise;
    const restarted = result === "restart";
    if (restarted) {
      f.session.stop();
      assert.deepEqual(f.notices, ["ended"]);
      f.room.audience = "c".repeat(64);
      assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
    } else {
      f.session.pause();
    }
    assert.ok(await f.session.listen());
    if (result === "offline" || restarted) pending.reject(new Error("offline"));
    else pending.resolve(Response.json(result === "changed" ? { ...f.room, audience: "b".repeat(64) } : f.room));
    assert.equal(await previous, false);
    assert.equal(f.started.length, 1);
    const valid = restarted || result === "unchanged";
    assert.deepEqual(f.notices, result === "unchanged" ? [] : ["ended"]);
    assert.equal(f.stopped.length, valid ? 0 : 1);
    await f.started[0].transcript({ text: "after resume", partial: false });
    assert.equal(f.posts.length, valid ? 1 : 0);
    if (valid) assert.equal(JSON.parse(f.posts[0].init.body).audience, f.room.audience);
    f.session.stop();
  });
}

test("do not start listening without approval or send without the call grant", async () => {
  const denied = fixture(async () => undefined);
  assert.equal(await denied.session.begin("room", "task", undefined, "meeting-one"), false);
  assert.equal(await denied.session.listen(), false);
  const grant = "22bba603-7983-4687-b0ff-793ca9890223";
  const f = fixture(async call => {
    assert.equal(call.audience, f.room.audience);
    return grant;
  });
  assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
  assert.ok(await f.session.listen());
  await f.started[0].transcript({ text: "hello", partial: false });
  assert.equal(JSON.parse(f.posts[0].init.body).grant, grant);
});

test("navigation during approval cannot resume listening with a late grant", async () => {
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const f = fixture(call => {
    started.resolve(call.signal);
    return result.promise;
  });
  const pending = f.session.begin("room", "task", undefined, "meeting-one");
  const signal = await started.promise;
  f.page.emit("did-start-navigation");
  assert.equal(signal.aborted, true);
  result.resolve("late");
  assert.equal(await pending, false);
  assert.equal(await f.session.listen(), false);
  assert.equal(f.controls.stop, null);
  assert.equal(f.posts.length, 0);
});

const settle = () => new Promise(resolve => setImmediate(resolve));

test("a call with no approved Mac sends no grant, holds no request open and asks again while the microphone is open", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture(async () => true);
  let reads = 0, open = 0, live = true;
  f.controls.onRead = async () => {
    reads++;
    open++;
    await Promise.resolve();
    open--;
    return live ? Response.json(f.room) : new Response(null, { status: 401 });
  };
  assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
  assert.ok(await f.session.listen());
  assert.equal(open, 0);
  const before = reads;
  t.mock.timers.tick(LIVE_CHECK_MS);
  await settle();
  assert.equal(reads, before + 1);
  await f.started[0].transcript({ text: "hello", partial: false });
  assert.equal("grant" in JSON.parse(f.posts[0].init.body), false);
  const idle = reads;
  t.mock.timers.tick(LIVE_CHECK_MS);
  await settle();
  assert.equal(reads, idle, "nothing is asked while the microphone is closed");
  assert.ok(await f.session.listen());
  live = false;
  t.mock.timers.tick(LIVE_CHECK_MS);
  await settle();
  assert.equal(f.notices.at(-1), "ended");
  assert.equal(f.stopped.at(-1), f.started[1]);
  assert.equal(await f.session.listen(), false);
});

test("a check the server never answers closes the microphone at the next one", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture(async () => true);
  assert.ok(await f.session.begin("room", "task", undefined, "meeting-one"));
  assert.ok(await f.session.listen());
  f.controls.onRead = signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  t.mock.timers.tick(LIVE_CHECK_MS);
  assert.deepEqual(f.notices, []);
  t.mock.timers.tick(LIVE_CHECK_MS);
  assert.deepEqual(f.notices, ["ended"]);
  assert.equal(f.stopped[0], f.started[0]);
});

test("says why a call ended: the person, a refused approval, or the microphone", async () => {
  const start = f => f.session.begin("room", "task", undefined, "meeting-one");
  for (const refuse of [async () => null, async () => { throw new Error("cancelled"); }]) {
    const f = fixture(refuse);
    assert.equal(await start(f), false);
    assert.deepEqual(f.reasons, ["approval"]);
  }
  const cancelled = fixture();
  cancelled.controls.confirmed = false;
  assert.equal(await start(cancelled), false);
  assert.deepEqual(cancelled.reasons, ["person"]);
  const stopped = fixture();
  assert.ok(await start(stopped));
  stopped.controls.stop();
  assert.deepEqual(stopped.reasons, ["person"]);
  for (const [error, why] of [["speech-unavailable", "speech-unavailable"], ["No such device: Ana's headset", "microphone"]]) {
    const f = fixture();
    assert.ok(await start(f));
    assert.ok(await f.session.listen());
    await f.started[0].transcript({ error });
    assert.deepEqual(f.reasons, [why]);
  }
});
