import { createPointConsent } from "./room-speech-consent.mjs";
import { createPlaceSwitch } from "./place-switch.mjs";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { signedInPoint, signedInPicker } from "./signed-in-point.mjs";

const origin = "https://team.example.invalid";
const cookie = { name: "omb_session_443_team", domain: "team.example.invalid", value: "first" };
function fixture() {
  const cookies = Object.assign(new EventEmitter(), { get: async () => [cookie] });
  const calls = [];
  const session = { cookies, fetch: async (url, init) => {
    calls.push({ url, init });
    const uploadId = new URL(url).searchParams.get("uploadId");
    if (uploadId) return Response.json({ path: uploadId + ".jpg", mime: "image/jpeg", bytes: init.body.length }, { status: 201 });
    return Response.json({ ok: true }, { status: 202 });
  } };
  const page = Object.assign(new EventEmitter(), { session, mainFrame: { url: origin + "/" }, getURL() { return this.mainFrame.url; }, isDestroyed: () => false });
  const owner = new AbortController();
  return { calls, cookies, owner, options: { page, origin, botId: "ada", threadId: "active", selected: () => true, signal: owner.signal } };
}

test("only the main app page can open a signed-in capture", async () => {
  const { options, cookies } = fixture();
  options.page.mainFrame.url = origin + "/point";
  assert.equal(await signedInPoint(options), null);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("replacing the main frame during sign-in invalidates the capture", async () => {
  const { options, cookies } = fixture();
  const opening = signedInPoint(options);
  options.page.mainFrame = { ...options.page.mainFrame };
  assert.equal(await opening, null);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("changing server prevents the next capture request", async () => {
  const { options, calls, cookies, owner } = fixture();
  let active = true;
  const target = await signedInPoint({ ...options, selected: () => active });
  assert.equal(target.page, options.page);
  await target.submit({ botId: "ada", threadId: "active" });
  assert.equal(calls[0].url, origin + "/api/bots/ada/point-destination");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.credentials, "include");
  active = false;
  await assert.rejects(target.upload(new Uint8Array([1]), {}), /destination changed/);
  active = true;
  await assert.rejects(target.submit({ botId: "ada", threadId: "active" }), /destination changed/);
  assert.equal(calls.length, 1);
  assert.ok(target.signal.aborted);
  assert.equal(cookies.listenerCount("changed"), 0);
  owner.abort();
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("replacing a sign-in cancels an outstanding capture even if fetch resolves", async () => {
  const { options, cookies, calls } = fixture();
  const target = await signedInPoint(options);
  const pending = target.submit({ botId: "ada", threadId: "active" });
  cookies.emit("changed", {}, { ...cookie, value: "second" }, "explicit", false);
  await assert.rejects(pending);
  assert.ok(calls[0].init.signal.aborted);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("sign-out while reading the initial session leaves no live capture", async () => {
  const { options, cookies } = fixture();
  const opening = signedInPoint(options);
  cookies.emit("changed", {}, cookie, "explicit", true);
  assert.equal(await opening, null);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("navigation cancels a pending capture even when the page returns to the same URL", async () => {
  const { options, calls, cookies } = fixture();
  const target = await signedInPoint(options);
  const pending = target.submit({ botId: "ada", threadId: "active" });
  options.page.emit("did-start-navigation");
  await assert.rejects(pending);
  assert.ok(calls[0].init.signal.aborted);
  await assert.rejects(target.submit({ botId: "ada", threadId: "active" }));
  assert.equal(calls.length, 1);
  assert.equal(cookies.listenerCount("changed"), 0);
  for (const event of ["did-start-navigation", "destroyed", "render-process-gone"]) {
    assert.equal(options.page.listenerCount(event), 0);
  }
});

test("returning to the same server never revives a capture from before a switch", async () => {
  const { options, calls, cookies } = fixture();
  const places = createPlaceSwitch();
  const target = await signedInPoint({ ...options, signal: places.selectionSignal() });
  const pending = target.submit({ botId: "ada", threadId: "active" });
  const away = places.ask("other", () => {});
  assert.equal(places.selectionSignal(), null);
  const back = places.ask("original", () => {});
  assert.ok(calls[0].init.signal.aborted);
  await assert.rejects(pending);
  await Promise.all([away, back]);
  await assert.rejects(target.submit({ botId: "ada", threadId: "active" }), /destination changed/);
  assert.equal(calls.length, 1);
  assert.equal(cookies.listenerCount("changed"), 0);
  const fresh = await signedInPoint({ ...options, signal: places.selectionSignal() });
  await fresh.submit({ botId: "ada", threadId: "active" });
  assert.equal(calls.length, 2);
  await places.ask("local", () => {});
  assert.ok(fresh.signal.aborted);
});

test("a detached frame during sign-in releases the capture without sending", async () => {
  const { options, calls, cookies } = fixture();
  const opening = signedInPoint(options);
  Object.defineProperty(options.page, "mainFrame", { get() { throw new Error("frame detached"); } });
  assert.equal(await opening, null);
  assert.equal(calls.length, 0);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("an invalid selected address cannot start a signed-in capture", async () => {
  const { options, cookies } = fixture();
  assert.equal(await signedInPoint({ ...options, origin: "invalid" }), null);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("capture requires an explicit bot and thread before reading sign-in", async () => {
  const { options, cookies } = fixture();
  for (const override of [{ botId: undefined }, { threadId: "" }, { botId: "../other" }, { threadId: ["active"] }]) {
    assert.equal(await signedInPoint({ ...options, ...override }), null);
  }
  assert.equal(cookies.listenerCount("changed"), 0);
});

for (const other of [{ botId: "other", threadId: "active" }, { botId: "ada", threadId: "other" }]) {
  for (const action of ["preview", "upload", "submit"]) {
    test("rejects a different recipient during " + action + ": " + other.botId + "/" + other.threadId, async () => {
      const { options, calls, cookies } = fixture();
      const target = await signedInPoint(options);
      const url = origin + "/api/bots/" + other.botId + "/point-destination";
      await assert.rejects(async () => {
        if (action === "preview") return target.fetch(url, { body: JSON.stringify({ threadId: other.threadId }) });
        if (action === "upload") return target.upload(new Uint8Array([1]), other);
        return target.submit(other);
      }, /destination changed/);
      assert.equal(calls.length, 0);
      assert.ok(target.signal.aborted);
      assert.equal(cookies.listenerCount("changed"), 0);
    });
  }
}

test("the selected recipient can preview, upload and submit", async () => {
  const { options, calls, owner } = fixture();
  const target = await signedInPoint(options);
  const uploadId = "9a7ea8db-3951-44d7-9c70-2261472593a9";
  const destination = { botId: "ada", threadId: "active", uploadId };
  await target.fetch(origin + "/api/bots/ada/point-destination", { body: JSON.stringify({ threadId: "active" }) });
  assert.equal(await target.upload(new Uint8Array([1]), destination), uploadId);
  await target.submit(destination);
  assert.equal(calls.length, 3);
  owner.abort();
});

for (const action of ["upload", "submit"]) {
  test("revoking the owner while reading the " + action + " receipt invalidates the result", async () => {
    const { options, cookies, owner } = fixture();
    const target = await signedInPoint(options);
    const destination = { botId: "ada", threadId: "active", uploadId: "9a7ea8db-3951-44d7-9c70-2261472593a9" };
    const uploading = action === "upload";
    options.page.session.fetch = async () => ({
      status: uploading ? 201 : 202,
      async json() {
        owner.abort();
        return uploading ? { path: destination.uploadId + ".jpg", mime: "image/jpeg", bytes: 1 } : { ok: true };
      },
    });
    await assert.rejects(uploading ? target.upload(new Uint8Array([1]), destination) : target.submit(destination), /destination changed/);
    assert.equal(cookies.listenerCount("changed"), 0);
  });
}

for (const { scenario, switchThread, changeAudience, expectedCalls } of [
  { scenario: "delivers the confirmed picture once", expectedCalls: 2 },
  { scenario: "drops the picture if selection changes during confirmation", switchThread: true, expectedCalls: 0 },
  { scenario: "stops before the second upload when the audience changes", changeAudience: true, expectedCalls: 1 },
]) {
  test("signed-in Show and tell " + scenario, async () => {
    const { options, calls, owner, cookies } = fixture();
    const { page, botId, threadId } = options;
    let selected = threadId;
    const signedIn = await signedInPoint({ ...options, selected: (id, thread) => id === botId && thread === selected });
    const send = page.session.fetch;
    page.session.fetch = async (url, init) => {
      if (init.headers["Content-Type"] === "application/json" && !JSON.parse(init.body).attachments) {
        return Response.json({ botId, threadId, people: [], name: "Team", audience: (changeAudience && calls.length ? "b" : "a").repeat(64) });
      }
      return send(url, init);
    };
    let prompts = 0;
    const gate = createPointConsent({ signedIn, parent: {}, t: key => key, dialog: {
      async showMessageBox() {
        prompts++;
        if (switchThread) selected = "another";
        return { response: 1 };
      },
    } });
    const pictures = [new Uint8Array([1])];
    if (changeAudience) pictures.push(new Uint8Array([2]));
    const draft = { botId, threadId, text: "Look", pictures };
    assert.equal(await gate.send(page, draft), !switchThread && !changeAudience);
    assert.equal(prompts, 1);
    assert.equal(calls.length, expectedCalls);
    if (changeAudience) assert.equal(calls[0].init.headers["Content-Type"], "image/jpeg");
    if (!switchThread && !changeAudience) {
      const upload = new URL(calls[0].url);
      const message = JSON.parse(calls[1].init.body);
      assert.equal(upload.pathname, "/api/attachments");
      assert.deepEqual(message.attachments, [upload.searchParams.get("uploadId")]);
      assert.equal(message.threadId, threadId);
    }
    owner.abort();
    assert.equal(cookies.listenerCount("changed"), 0);
  });
}

test("signed-in picker limits choices to visible recipients and sends no draft to create a thread", async () => {
  const { options, calls, owner } = fixture();
  options.page.session.fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json(init.method === "GET" ? { bots: [
      { id: "ada", name: "Ada", tasks: [{ threadId: "active", messages: ["private"] }], avatarUrl: "https://example.invalid", secret: true },
      { id: "hidden", hidden: true, name: "Hidden" }, { id: "../bad", name: "Invalid" },
    ] } : { task: { threadId: "new" } });
  };
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  assert.deepEqual(await picker.list(), [{ id: "ada", name: "Ada", tasks: [{ threadId: "active" }] }]);
  assert.equal(calls[0].url, origin + "/api/bots?messages=0");
  assert.equal(calls[0].init.redirect, "error");
  const sendId = "abc12345-1234-4123-a123-abc123456789";
  await assert.rejects(picker.create("hidden", sendId));
  await assert.rejects(picker.create("ada", "my draft"));
  assert.equal(await picker.create("ada", sendId), "new");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, origin + "/api/bots/ada/tasks");
  assert.deepEqual(JSON.parse(calls[1].init.body), { select: false, quiet: true, sendId, title: "Show and tell" });
  owner.abort();
  await assert.rejects(picker.list());
  assert.equal(calls.length, 2);
});

test("sign-out while decoding the signed-in picker response discards the list", async () => {
  const { options, cookies } = fixture();
  options.page.session.fetch = async () => ({ ok: true, async json() {
    cookies.emit("changed", {}, cookie, "explicit", true);
    return { bots: [{ id: "ada", name: "Ada" }] };
  } });
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  await assert.rejects(picker.list());
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("refreshing recipients invalidates a pending thread even when the same bot remains listed", async () => {
  const { options, owner } = fixture();
  const pending = Promise.withResolvers();
  let request;
  options.page.session.fetch = async (_, init) => {
    if (init.method === "GET") return Response.json({ bots: [{ id: "ada", name: "Ada" }] });
    request = init.signal;
    return pending.promise;
  };
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  await picker.list();
  const creating = picker.create("ada", "abc12345-1234-4123-a123-abc123456789");
  await picker.list();
  pending.resolve(Response.json({ task: { threadId: "stale" } }));
  await assert.rejects(creating, { name: "AbortError" });
  assert.equal(request.aborted, true);
  owner.abort();
});

test("cancelling one thread request discards its reply without disabling the picker", async () => {
  const { options, owner } = fixture();
  const pending = Promise.withResolvers();
  let request;
  options.page.session.fetch = async (_, init) => {
    if (init.method === "GET") return Response.json({ bots: [{ id: "ada", name: "Ada" }] });
    request = init.signal;
    return pending.promise;
  };
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  await picker.list();
  const delivery = new AbortController();
  const creating = picker.create("ada", "abc12345-1234-4123-a123-abc123456789", delivery.signal);
  delivery.abort();
  pending.resolve(Response.json({ task: { threadId: "stale" } }));
  await assert.rejects(creating, { name: "AbortError" });
  assert.equal(request.aborted, true);
  assert.equal((await picker.list())[0].id, "ada");
  owner.abort();
});

test("only listed or newly created threads can receive capture and refresh revokes both", async () => {
  const { options, owner, cookies } = fixture();
  options.page.session.fetch = async (_, init) => Response.json(init.method === "GET"
    ? { bots: [{ id: "ada", name: "Ada", tasks: [{ threadId: "active" }] }, { id: "bee", name: "Bee" }] }
    : { task: { threadId: "created" } });
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  await picker.list();
  const delivery = new AbortController();
  assert.equal(await picker.target("bee", "active", delivery.signal), null);
  assert.equal(await picker.target("ada", "created", delivery.signal), null);
  const existing = await picker.target("ada", "active", delivery.signal);
  const id = await picker.create("ada", "abc12345-1234-4123-a123-abc123456789", delivery.signal);
  const created = await picker.target("ada", id, delivery.signal);
  assert.equal(existing.signal.aborted || created.signal.aborted, false);
  await picker.list();
  assert.equal(existing.signal.aborted && created.signal.aborted, true);
  assert.equal(await picker.target("ada", id, delivery.signal), null);
  const next = await picker.target("ada", "active", delivery.signal);
  delivery.abort();
  assert.equal(next.signal.aborted, true);
  owner.abort();
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("a superseded recipient list is discarded before reading its body", async () => {
  const { options, owner } = fixture();
  const pending = Promise.withResolvers();
  let decoded = false;
  options.page.session.fetch = async () => pending.promise;
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  const first = picker.list();
  options.page.session.fetch = async () => Response.json({ bots: [] });
  assert.deepEqual(await picker.list(), []);
  pending.resolve({ ok: true, async json() { decoded = true; return { bots: [] }; } });
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(decoded, false);
  owner.abort();
});

test("refresh aborts an upload in progress and rejects its late receipt", async () => {
  const { options, owner } = fixture();
  const pending = Promise.withResolvers();
  let upload;
  options.page.session.fetch = async (url, init) => {
    if (init.method === "GET") return Response.json({ bots: [{ id: "ada", name: "Ada", tasks: [{ threadId: "active" }] }] });
    upload = { signal: init.signal, id: new URL(url).searchParams.get("uploadId") };
    return pending.promise;
  };
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  await picker.list();
  const target = await picker.target("ada", "active", owner.signal);
  const sending = target.upload(new Uint8Array([1]), { botId: "ada", threadId: "active" });
  await picker.list();
  assert.equal(upload.signal.aborted, true);
  pending.resolve(Response.json({ path: upload.id + ".jpg", mime: "image/jpeg", bytes: 1 }, { status: 201 }));
  await assert.rejects(sending, { name: "AbortError" });
  owner.abort();
});

test("picker delivery requires a listed thread, cancels during consent and keeps retry IDs", async () => {
  const { options, calls, cookies, owner } = fixture();
  const { page, botId, threadId } = options;
  const send = page.session.fetch;
  page.session.fetch = async (url, init) => {
    if (init.method === "GET") return Response.json({ bots: [{ id: botId, name: "Ada", tasks: [{ threadId }] }] });
    if (url.endsWith("/point-destination") && !JSON.parse(init.body).attachments) return Response.json({ botId, threadId, people: [], name: "Team", audience: "a".repeat(64) });
    return send(url, init);
  };
  let prompts = 0;
  const cancelled = new AbortController();
  const picker = await signedInPicker({ ...options, parent: {}, t: key => key, dialog: {
    async showMessageBox() {
      if (++prompts === 1) cancelled.abort();
      return { response: 1 };
    },
  } });
  await picker.list();
  const draft = { botId, threadId, deliveryId: "same", text: "Look", pictures: [new Uint8Array([1])] };
  assert.equal(await picker.send({ ...draft, threadId: "other" }, owner.signal), false);
  assert.equal(await picker.send(draft, cancelled.signal), false);
  assert.equal(calls.length, 0);
  assert.equal(prompts, 1);
  for (let i = 0; i < 2; i++) {
    assert.equal(await picker.send(draft, owner.signal), true);
    assert.equal(cookies.listenerCount("changed"), 1);
  }
  assert.equal(prompts, 3);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].url, calls[2].url);
  assert.equal(JSON.parse(calls[1].init.body).captureId, JSON.parse(calls[3].init.body).captureId);
  owner.abort();
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("a second picker send supersedes a pending confirmation even with a shared popup signal", async () => {
  const { options, cookies, owner } = fixture();
  const { page, botId, threadId } = options;
  const opened = Promise.withResolvers();
  const choice = Promise.withResolvers();
  page.session.fetch = async (_, init) => Response.json(init.method === "GET"
    ? { bots: [{ id: botId, name: "Ada", tasks: [{ threadId }] }] }
    : { botId, threadId, people: [], name: "Team", audience: "a".repeat(64) });
  let first = true;
  const picker = await signedInPicker({ ...options, parent: {}, t: key => key, dialog: {
    async showMessageBox(_, { signal }) {
      if (!first) return { response: 0 };
      first = false;
      opened.resolve(signal);
      return choice.promise;
    },
  } });
  await picker.list();
  const draft = { botId, threadId, pictures: [] };
  const sending = picker.send(draft, owner.signal);
  const old = await opened.promise;
  assert.equal(await picker.send(draft, owner.signal), false);
  choice.resolve({ response: 1 });
  assert.equal(old.aborted, true);
  assert.equal(await sending, false);
  owner.abort();
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("closing the popup cancels a recipient lookup without ending the sign-in", async () => {
  const { options, owner } = fixture();
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  const popup = new AbortController();
  const pending = Promise.withResolvers();
  let request;
  options.page.session.fetch = async (_url, init) => { request = init.signal; return pending.promise; };
  const lookup = picker.list(popup.signal);
  popup.abort();
  assert.equal(request.aborted, true);
  pending.resolve(Response.json({ bots: [{ id: "ada", name: "Ada" }] }));
  await assert.rejects(lookup, { name: "AbortError" });
  options.page.session.fetch = async () => Response.json({ bots: [] });
  assert.deepEqual(await picker.list(), []);
  owner.abort();
});

test("picker replies belong to the confirmed send and expire on close or refresh", { timeout: 5000 }, async () => {
  const { options, owner } = fixture();
  const { page, botId, threadId } = options;
  let paged = false;
  let capture, reads = 0, started, laterUser = true;
  let pending;
  page.session.fetch = async (url, init) => {
    if (url.endsWith("/api/bots?messages=0")) return Response.json({ bots: [{ id: botId, name: "Ada", tasks: [{ threadId }] }] });
    if (url === origin + "/api/bots/" + botId + "?messages=0") {
      return Response.json({ bot: { id: botId, tasks: [{ threadId, busy: true }] } });
    }
    if (init.method === "POST") {
      const body = JSON.parse(init.body);
      if (!body.attachments) return Response.json({ botId, threadId, people: [], name: "Team", audience: "a".repeat(64) });
      capture = body.captureId;
      return Response.json({ ok: true }, { status: 202 });
    }
    if (url === origin + "/api/threads/active/messages?limit=100&before=first") {
      return Response.json({ messages: [{ role: "user", sendId: capture }] });
    }
    assert.equal(url, origin + "/api/threads/active/messages?limit=100");
    reads++;
    if (paged) return Response.json({ hasMore: true, messages: [
      { id: "first", role: "bot", kind: "tool" },
      { id: "reply", role: "bot", kind: "text", text: "paged" },
    ] });
    if (pending) { started.resolve(); return pending.promise; }
    const bot = { role: "bot", kind: "text", text: "answer", id: "reply", metadata: {} };
    return Response.json({ messages: [
      { ...bot, id: "old" }, { role: "user", sendId: capture },
      { ...bot, kind: "tool" }, bot, ...(laterUser ? [{ role: "user" }, { ...bot, id: "other" }] : []),
    ] });
  };
  const picker = await signedInPicker({ ...options, parent: {}, t: key => key, dialog: {
    showMessageBox: async () => ({ response: 1 }),
  } });
  const popup = new AbortController();
  const draft = { botId, threadId, text: "Hello", pictures: [] };
  await picker.list(popup.signal);
  assert.equal(await picker.replies(popup.signal), false);
  assert.equal(await picker.send(draft, popup.signal), true);
  assert.equal(picker.canOpen(draft, popup.signal), true);
  assert.equal(picker.canOpen({ ...draft, botId: "other" }, popup.signal), false);
  assert.equal(picker.canOpen({ ...draft, threadId: "other" }, popup.signal), false);
  assert.equal(picker.canOpen(draft, owner.signal), false);
  assert.equal(await picker.replies(owner.signal), false);
  assert.equal(reads, 0);
  assert.deepEqual(await picker.replies(popup.signal), { state: "idle", messages: [{ id: "reply", text: "answer" }] });
  laterUser = false;
  assert.deepEqual(await picker.replies(popup.signal), { state: "working", messages: [{ id: "reply", text: "answer" }] });
  paged = true;
  assert.deepEqual(await picker.replies(popup.signal), { state: "working", messages: [{ id: "reply", text: "paged" }] });
  paged = false;
  const sent = capture;
  capture = "not-this-send";
  assert.equal(await picker.replies(popup.signal), false);
  capture = sent;
  started = Promise.withResolvers();
  pending = Promise.withResolvers();
  const superseded = picker.replies(popup.signal);
  await started.promise;
  assert.equal(await picker.send(draft, popup.signal), true);
  pending.resolve(Response.json({ messages: [{ role: "user", sendId: sent }] }));
  assert.equal(await superseded, false);
  started = Promise.withResolvers();
  pending = Promise.withResolvers();
  const late = picker.replies(popup.signal);
  await started.promise;
  await picker.list(popup.signal);
  pending.resolve(Response.json({ messages: [] }));
  await assert.rejects(late, { name: "AbortError" });
  assert.equal(await picker.replies(popup.signal), false);
  assert.equal(await picker.send(draft, popup.signal), true);
  const decoding = Promise.withResolvers(), decoded = Promise.withResolvers();
  const response = Response.json({});
  response.json = () => { decoding.resolve(); return decoded.promise; };
  started = Promise.withResolvers();
  pending = Promise.withResolvers();
  pending.resolve(response);
  const closing = picker.replies(popup.signal);
  await decoding.promise;
  popup.abort();
  decoded.resolve({ messages: [{ role: "user", sendId: capture }, { role: "bot", kind: "text", id: "late", text: "late" }] });
  await assert.rejects(closing, { name: "AbortError" });
  assert.equal(await picker.replies(popup.signal), false);
  assert.equal(picker.canOpen(draft, popup.signal), false);
  assert.equal(reads, 7);
  owner.abort();
});

test("picker remembers Always allow for this server until the audience changes", async () => {
  const { options, owner } = fixture();
  const { page, botId, threadId } = options;
  const send = page.session.fetch;
  let onlyYou = true;
  page.session.fetch = async (url, init) => {
    if (init.method === "GET") return Response.json({ bots: [{ id: botId, name: "Ada", tasks: [{ threadId }] }] });
    if (url.endsWith("/point-destination") && !JSON.parse(init.body).attachments) {
      return Response.json({ botId, threadId, people: [], ...(onlyYou ? { onlyYou: true } : {}), name: "Ada", audience: (onlyYou ? "a" : "b").repeat(64) });
    }
    return send(url, init);
  };
  let prompts = 0;
  const picker = await signedInPicker({ ...options, parent: {}, t: key => key, dialog: {
    async showMessageBox() {
      prompts++;
      return { response: prompts === 1 ? 2 : 1 };
    },
  } });
  await picker.list();
  assert.equal(await picker.send({ botId, threadId, deliveryId: "d1", text: "first", pictures: [] }, owner.signal), true);
  assert.equal(await picker.send({ botId, threadId, deliveryId: "d2", text: "second", pictures: [] }, owner.signal), true);
  assert.equal(prompts, 1);
  onlyYou = false;
  assert.equal(await picker.send({ botId, threadId, deliveryId: "d3", text: "third", pictures: [] }, owner.signal), true);
  assert.equal(prompts, 2);
});

test("signed-in picker exposes main chat and quiet thread metadata without leaking private fields", async () => {
  const { options, owner } = fixture();
  options.page.session.fetch = async () => Response.json({
    bots: [{
      id: "ada", name: "Ada", mainThreadId: "main-1", threadId: "selected-1", secret: true,
      tasks: [
        { threadId: "quiet-open", quiet: true, title: "Show and tell", messages: ["private"] },
        { threadId: "quiet-closed", quiet: true, closedBy: { kind: "user" } },
        { threadId: "quiet-archived", quiet: true, archivedAt: 123 },
        { threadId: "shared-1", sharedChat: true },
      ],
    }],
  });
  const picker = await signedInPicker({ ...options, title: "Show and tell" });
  assert.deepEqual(await picker.list(), [{
    id: "ada", name: "Ada", mainThreadId: "main-1", threadId: "selected-1",
    tasks: [
      { threadId: "quiet-open", quiet: true },
      { threadId: "quiet-closed", quiet: true, closed: true },
      { threadId: "quiet-archived", quiet: true, archived: true },
      { threadId: "shared-1", sharedChat: true },
    ],
  }]);
  const delivery = new AbortController();
  const mainTarget = await picker.target("ada", "main-1", delivery.signal);
  const quietTarget = await picker.target("ada", "quiet-open", delivery.signal);
  assert.ok(mainTarget && !mainTarget.signal.aborted);
  assert.ok(quietTarget && !quietTarget.signal.aborted);
  assert.equal(await picker.target("ada", "unlisted", delivery.signal), null);
  owner.abort();
});
