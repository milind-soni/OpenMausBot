import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { installRoomSpeech } from "./room-speech-main.mjs";

function fixture(paired = false, enrolledMac) {
  const origin = paired ? "http://127.0.0.1:8798" : "https://team.example.invalid";
  const actions = [], traffic = [], events = [], dialogs = [];
  const controls = { turn: 1 };
  const page = Object.assign(new EventEmitter(), {
    mainFrame: {}, isFocused: () => true, isDestroyed: () => false, getURL: () => origin,
    send: (...args) => events.push(args),
    session: { cookies: Object.assign(new EventEmitter(), { get: async () => [signIn] }), fetch: async (url, init) => {
      traffic.push({ url, init });
      if (url.includes("/api/bots/")) return Response.json({ botId: "room", threadId: "task", name: "Ana", audience: "a".repeat(64), people: [] });
      return Response.json({ id: "room", threadId: "task", name: "Team", meetingId: "meeting-one", audience: "a".repeat(64),
        members: [{ id: "bot", name: "Ana" }], people: [] });
    } },
  });
  const win = { isFocused: () => true, isDestroyed: () => false };
  const event = { sender: page, senderFrame: page.mainFrame };
  controls.proof = true;
  controls.connection = new AbortController();
  controls.calls = [];
  controls.paired = paired ? {
    origin, server: "host.example.ts.net:8810", approveSpeech: async () => "approved",
    signal: controls.connection.signal,
    fetch: async (url, init) => {
      assert.equal(url, origin + "/api/groups/room/speech");
      controls.calls.push(init);
      return Response.json({ id: "room", threadId: "task", name: "Team", meetingId: "meeting-one", audience: "a".repeat(64),
        ...(controls.proof ? { paired: true } : {}), members: [{ id: "bot", name: "Ana" }], people: [] });
    },
  } : null;
  const desktop = installRoomSpeech({
    enrolledMac, pairing: () => controls.paired,
    ipcMain: { on(name, action) { if (name === "room-speech:available") controls.available = action; }, handle: (name, action) => actions.push(action) },
    speech: { busy: () => false, start: sink => { controls.owner = sink; }, stop: sink => { controls.stopped = sink; } },
    dialog: { showMessageBox: async (_parent, options) => { dialogs.push(options.message); return { response: 1 }; } },
    selectedOrigin: e => e.sender === page && e.senderFrame === page.mainFrame ? origin : null,
    ownCloudPage: e => controls.ownCloud === true && e.sender === page && e.senderFrame === page.mainFrame, placeTurn: () => controls.turn, parent: () => win, t: k => k,
    nativeImage: { createEmpty: () => null }, Menu: { buildFromTemplate: items => items },
    Tray: class {
      setTitle(title) { controls.title = title; }
      setContextMenu(items) { controls.stop = items[0].click; }
      destroy() { controls.destroyed = true; }
    },
  });
  const invoke = (action, key = "1234567890abcdef", source = event) => actions[0](source, action, key, "room", "task", undefined, "meeting-one");
  return { invoke, controls, desktop, dialogs, event, events, traffic };
}

test("binds the Mac stop control to the active room and never forwards text", async () => {
  const { invoke, controls, event, events, traffic } = fixture();
  assert.equal(await invoke("begin", undefined, { ...event, senderFrame: {} }), false);
  assert.equal(traffic.length, 0);
  assert.equal(await invoke("begin"), true);
  assert.match(controls.title, /Team.*https:\/\/team.example.invalid/);
  assert.equal(await invoke("listen", "old-call-12345678"), false);
  assert.equal(await invoke("listen"), true);
  controls.stop();
  assert.equal(controls.stopped, controls.owner);
  assert.equal(controls.destroyed, true);
  await controls.owner.transcript({ text: "private", partial: false });
  assert.equal(traffic.some(r => Boolean(JSON.parse(r.init.body).text)), false);
  assert.ok(traffic.every(r => r.init.credentials === "include"));
  assert.deepEqual(events, [["room-speech:status", "1234567890abcdef", "ended", "person"]]);
});

test("a place switch blocks a final even when the origin matches again", async () => {
  const { invoke, controls, traffic, events } = fixture();
  await invoke("begin");
  await invoke("listen");
  controls.turn += 2;
  await controls.owner.transcript({ text: "private", partial: false });
  assert.equal(controls.destroyed, true);
  assert.equal(traffic.some(r => Boolean(JSON.parse(r.init.body).text)), false);
  assert.deepEqual(events, [["room-speech:status", "1234567890abcdef", "ended"]]);
});

for (const status of [401, 307]) {
  test("stops on HTTP " + status + " without retrying a final", async () => {
    const { invoke, controls, event, traffic, events } = fixture();
    const get = event.sender.session.fetch;
    event.sender.session.fetch = async (url, init) => {
      if (!JSON.parse(init.body).text) return get(url, init);
      traffic.push({ url, init });
      return new Response(null, { status, headers: { Location: "https://other.invalid/" } });
    };
    assert.ok(await invoke("begin"));
    assert.ok(await invoke("listen"));
    await controls.owner.transcript({ text: "private", partial: false });
    assert.equal(traffic.filter(r => Boolean(JSON.parse(r.init.body).text)).length, 1);
    assert.ok(traffic.every(({ url, init }) => new URL(url).origin === event.sender.getURL() &&
      init.headers.Origin === event.sender.getURL() && init.credentials === "include" && init.redirect === "error"));
    assert.deepEqual(events, [["room-speech:status", "1234567890abcdef", "ended"]]);
    assert.equal(controls.destroyed, true);
  });
}

test("uses the selected paired server for consent and stops if that pairing changes", async () => {
  const { invoke, controls, traffic } = fixture(true);
  assert.equal(await invoke("begin"), true);
  assert.match(controls.title, /host.example.ts.net/);
  assert.equal(traffic.length, 0);
  assert.equal(controls.calls.length, 3);
  assert.equal(await invoke("listen"), true);
  controls.paired = null;
  await controls.owner.transcript({ text: "private", partial: false });
  assert.equal(controls.destroyed, true);
  assert.equal(controls.calls.some(call => Boolean(JSON.parse(call.body).text)), false);
});

test("rejects a paired call if the server does not confirm the device", async () => {
  const { invoke, controls, traffic } = fixture(true);
  controls.proof = false;
  assert.equal(await invoke("begin"), false);
  assert.equal(controls.calls.length, 1);
  assert.equal(traffic.length, 0);
});

test("losing the paired session immediately stops listening and cancels consent", async () => {
  const { invoke, controls } = fixture(true);
  assert.equal(await invoke("begin"), true);
  assert.equal(await invoke("listen"), true);
  controls.connection.abort();
  assert.equal(controls.stopped, controls.owner);
  assert.equal(controls.destroyed, true);
  assert.equal(await invoke("listen"), false);
});

const signIn = { domain: "team.example.invalid", name: "omb_session_443_team", value: "first" };

test("a change of HTTPS sign-in ends listening, renewal and other servers do not", async () => {
  const { invoke, controls, event, traffic, events } = fixture();
  const { cookies } = event.sender.session;
  assert.equal(await invoke("begin"), true);
  assert.equal(await invoke("listen"), true);
  cookies.emit("changed", {}, signIn, "overwrite", true);
  cookies.emit("changed", {}, signIn, "explicit", false);
  cookies.emit("changed", {}, { ...signIn, domain: "other.invalid" }, "explicit", true);
  cookies.emit("changed", {}, { ...signIn, domain: "example.invalid", hostOnly: true }, "explicit", true);
  assert.equal(controls.stopped, undefined);
  cookies.emit("changed", {}, { ...signIn, value: "second" }, "explicit", false);
  assert.equal(controls.destroyed, true);
  assert.equal(controls.stopped, controls.owner);
  assert.equal(cookies.listenerCount("changed"), 0);
  assert.deepEqual(events.at(-1)?.slice(2), ["ended", "signed-out"]);
  await controls.owner.transcript({ text: "private", partial: false });
  assert.equal(traffic.some(r => Boolean(JSON.parse(r.init.body).text)), false);
});

test("sign-out during destination lookup cancels confirmation and releases the watcher", async () => {
  const { invoke, event, controls } = fixture();
  const { cookies, fetch } = event.sender.session;
  event.sender.session.fetch = (...args) => {
    cookies.emit("changed", {}, signIn, "explicit", true);
    return fetch(...args);
  };
  assert.equal(await invoke("begin"), false);
  assert.equal(controls.title, undefined);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("missing or unreadable HTTPS sign-in never opens a call", async () => {
  for (const get of [async () => [], async () => { throw new Error("unavailable"); }]) {
    const { invoke, event, traffic } = fixture();
    const { cookies } = event.sender.session;
    cookies.get = get;
    assert.equal(await invoke("begin"), false);
    assert.equal(traffic.length, 0);
    assert.equal(cookies.listenerCount("changed"), 0);
  }
});

test("sign-out while reading the initial sign-in cancels the call", async () => {
  const { invoke, event, traffic } = fixture();
  const { cookies } = event.sender.session;
  cookies.get = async () => {
    cookies.emit("changed", {}, signIn, "explicit", true);
    return [signIn];
  };
  assert.equal(await invoke("begin"), false);
  assert.equal(traffic.length, 0);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("a domain sign-in shared with the selected host still ends the call on removal", async () => {
  const { invoke, event, controls } = fixture();
  const shared = { ...signIn, domain: ".example.invalid", hostOnly: false };
  event.sender.session.cookies.get = async () => [shared, { ...signIn, value: "host-only" }];
  assert.equal(await invoke("begin"), true);
  assert.equal(await invoke("listen"), true);
  event.sender.session.cookies.emit("changed", {}, shared, "explicit", false);
  assert.equal(controls.stopped, undefined);
  event.sender.session.cookies.emit("changed", {}, shared, "explicit", true);
  assert.equal(controls.stopped, controls.owner);
});

test("Mac enrollment uses the selected page session and denial prevents listening", async () => {
  let checked = false;
  const { invoke, traffic, controls } = fixture(false, async (origin, call, fetch) => {
    assert.equal(origin, "https://team.example.invalid");
    assert.ok(call.current());
    await fetch(origin + "/api/auth/session", { signal: call.signal });
    checked = true;
    throw new Error("cancelled");
  });
  assert.equal(await invoke("begin"), false);
  assert.ok(checked);
  assert.equal(traffic.at(-1).init.credentials, "include");
  assert.equal(traffic.at(-1).init.headers.Origin, "https://team.example.invalid");
  assert.equal(controls.owner, undefined);
});

test("pairing proof alone cannot start a call without native approval", async () => {
  const { invoke, controls, event } = fixture(true);
  controls.available(event);
  assert.equal(event.returnValue, true);
  delete controls.paired.approveSpeech;
  controls.available(event);
  assert.equal(event.returnValue, false);
  assert.equal(await invoke("begin"), false);
  assert.equal(await invoke("listen"), false);
  assert.deepEqual(controls.calls, []);
  assert.equal(controls.owner, undefined);
});

const ownCloud = { kind: "session", via: "cookie", cloudHome: true, id: "session", scopes: ["admin", "client"] };

/** `own`: a Cloud of the account signed in to this app. `auth`: what the server says of the session; an error: it can't be reached. */
function onCloud(auth, own = true) {
  const asked = [], questions = [];
  const f = fixture(false, async (...args) => { asked.push(args); throw new Error("no approval here"); });
  f.controls.ownCloud = own;
  const { session } = f.event.sender, read = session.fetch;
  session.fetch = async (url, init) => {
    if (!url.endsWith("/api/auth/session")) return read(url, init);
    questions.push(url);
    if (auth instanceof Error) throw auth;
    return auth instanceof Response ? auth.clone() : Response.json(auth);
  };
  return { ...f, asked, questions };
}

for (const [action, ask] of [["begin", "native.roomSpeech.ask"], ["direct", "native.directSpeech.ask"]]) {
  test("the owner's own My Cloud needs no approved Mac, only the Mac's own confirmation: " + action, async () => {
    const { invoke, asked, dialogs, controls } = onCloud({ ...ownCloud, speechApproval: "none" });
    assert.equal(await invoke(action), true);
    assert.equal(await invoke("listen"), true);
    assert.deepEqual(asked, []);
    assert.deepEqual(dialogs, [ask]);
    assert.ok(controls.owner);
  });

  test("a server that isn't the account's own Cloud can't say no approval is needed, and isn't asked: " + action, async () => {
    const { invoke, asked, questions, dialogs, controls, events } = onCloud({ ...ownCloud, speechApproval: "none" }, false);
    assert.equal(await invoke(action), false);
    assert.equal(await invoke("listen"), false);
    assert.equal(asked.length, 1);
    assert.deepEqual(questions, []);
    assert.deepEqual(dialogs, [ask]);
    assert.deepEqual(events.at(-1).slice(2), ["ended", "approval"]);
    assert.equal(controls.owner, undefined);
  });

  test("a session check that fails says the connection failed, not that this Mac wasn't approved: " + action, async () => {
    for (const failure of [new Error("net::ERR_INTERNET_DISCONNECTED"), new Response("", { status: 502 })]) {
      const { invoke, asked, controls, events } = onCloud(failure);
      assert.equal(await invoke(action), false);
      assert.deepEqual(asked, []);
      assert.deepEqual(events, [["room-speech:status", "1234567890abcdef", "ended", "connection"]]);
      assert.equal(controls.owner, undefined);
    }
  });
}

test("a My Cloud from before that says it needs an update, and never opens the microphone", async () => {
  const { invoke, asked, dialogs, controls, events } = onCloud(ownCloud);
  assert.equal(await invoke("begin"), false);
  assert.deepEqual(asked, []);
  assert.deepEqual(dialogs, ["native.roomSpeech.ask", "native.roomSpeech.oldCloud"]);
  assert.deepEqual(events, [["room-speech:status", "1234567890abcdef", "ended", "told"]]);
  assert.equal(controls.owner, undefined);
});

test("a session that doesn't qualify on a current My Cloud isn't told that My Cloud needs an update", async () => {
  const { invoke, asked, dialogs, events } = onCloud({ ...ownCloud, speechApproval: "mac" });
  assert.equal(await invoke("begin"), false);
  assert.equal(asked.length, 1);
  assert.deepEqual(dialogs, ["native.roomSpeech.ask"]);
  assert.deepEqual(events.at(-1).slice(2), ["ended", "approval"]);
});

test("everywhere else the Mac still has to be approved", async () => {
  const none = { ...ownCloud, speechApproval: "none" };
  for (const other of [
    { ...none, team: { id: "team", role: "owner" } }, { ...none, email: "pat@example.invalid" }, { ...none, cloudGuest: true },
    { ...none, hosted: true }, { ...none, cloudHome: undefined }, { ...none, scopes: ["client"] }, { ...none, via: "bearer" },
    { ...ownCloud, speechOwner: true, owner: "pat@example.invalid" }, {},
  ]) {
    const { invoke, asked, dialogs, events } = onCloud(other);
    assert.equal(await invoke("begin"), false);
    assert.equal(asked.length, 1);
    assert.deepEqual(dialogs, ["native.roomSpeech.ask"]);
    assert.deepEqual(events.at(-1).slice(2), ["ended", "approval"]);
  }
});
