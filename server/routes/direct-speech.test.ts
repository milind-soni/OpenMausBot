import { generateKeyPairSync, sign } from "node:crypto";
import { createSpeechApprovals } from "./speech-approvals.ts";
import { expect, it, vi } from "vitest";
import type { DirectSendInput } from "../direct-send.ts";
import { createBotMessageRoutes, type BotMessageRouteDeps } from "./bot-messages.ts";

import { randomUUID } from "node:crypto";
import { saveImage, deleteAttachment } from "../attachments.ts";

function fixture(cloudHome = false) {
  const approvals = createSpeechApprovals();
  const lifetime = new AbortController();
  const mac = generateKeyPairSync("ed25519");
  function approve(audience: string, line?: { text: string; sendId: string }) {
    const challenge = approvals.challenge(audience, lifetime.signal, () => ({ id: "mac", key: mac.publicKey }), line);
    return challenge.confirm(sign(null, challenge.payload, mac.privateKey));
  }
  const ownsPointUpload = vi.fn(() => false);
  const bot = { id: "ada", name: "Ada" };
  const people = [{ key: "key", name: "Pat", email: "pat@example.invalid" }];
  const enabled = vi.fn(() => true);
  const allowed = vi.fn(() => true);
  const path: object[] = [];
  const acceptDirectSend = vi.fn(async (input: DirectSendInput) => {
    if (!(input.remotePointAllowed ?? input.remoteSpeechAllowed)?.()) throw new Error("not allowed");
    return { ok: true, threadId: input.threadId, steered: true, message: { id: "sent" } };
  });
  const route = createBotMessageRoutes({
    admitSpeech: approvals.admit,
    cloudHome, ownsPointUpload, store: { bot: () => bot, taskByThread: () => ({}), groupByThread: () => undefined, activePath: () => path },
    DirectSendRefused: class extends Error {}, routines: () => null, pointEnabled: enabled, speechAllowed: allowed, speechReaders: () => people,
    cloudGuestSendRefusal: () => null, cloudThreadRefusal: () => "cannot edit", acceptDirectSend,
    messageSender: () => undefined, usageTriggerFor: () => ({ kind: "owner" }),
  } as unknown as BotMessageRouteDeps);
  async function post(extra = {}, id = "session", kind = "session", point = false, speechDevice?: string, via = "bearer", session = {}) {
    const json = vi.fn();
    const body = { threadId: "thread", ...(point ? { captureId: "call_123456789012" } : { callId: "call_123456789012" }), ...extra };
    const auth = kind === "paired" ? { kind: "loopback", companionDevice: id } : { kind, session: { id, ...session }, speechDevice, via };
    await route({ method: "POST", path: point ? "/api/bots/ada/point-destination" : "/api/bots/ada/speech", auth,
      req: { headers: {} }, res: { setHeader: vi.fn() }, json, readBody: async () => body } as unknown as Parameters<typeof route>[0]);
    return { status: json.mock.calls[0]?.[1] ?? 404, data: json.mock.calls[0]?.[2] };
  }
  async function line() {
    const { data, status } = await post();
    expect(status).toBe(200);
    expect(data.people).toEqual([{ name: "Pat", email: "pat@example.invalid" }]);
    return { grant: approve(data.audience), text: "hello", audience: data.audience, sendId: "line_123456789012" };
  }
  return { approve, lifetime, post, ownsPointUpload, enabled, line, bot, people, allowed, acceptDirectSend, path };
}

it("delivers only confirmed speech and rechecks readers at admission", async () => {
  const f = fixture();
  expect(await f.post(await f.line())).toMatchObject({ status: 202, data: { ok: true, unconfirmed: false } });
  const input = f.acceptDirectSend.mock.calls[0][0];
  expect(input).toMatchObject({ via: "call", text: "hello", personPresent: true });
  f.people[0].key = "different";
  expect(input.remoteSpeechAllowed?.()).toBe(false);
});

it.each(["session", "call", "thread", "name", "permissions", "readers", "answer"])("rejects changed %s", async change => {
  const f = fixture();
  const line = await f.line();
  if (change === "name") f.bot.name = "Other";
  if (change === "permissions") f.allowed.mockReturnValue(false);
  if (change === "readers") f.people.length = 0;
  const extra = change === "call" ? { callId: "call_123456789013" } : change === "thread" ? { threadId: "other" } : change === "answer" ? { answer: "yes" } : {};
  expect((await f.post({ ...line, ...extra }, change === "session" ? "other" : "session")).status).toBeGreaterThanOrEqual(400);
  expect(f.acceptDirectSend).not.toHaveBeenCalled();
});

it("waits on an open question but not on one the person has written past", async () => {
  const f = fixture();
  const question = { id: "question", role: "bot", kind: "options", at: 1, card: { title: "Which page?", options: ["a"], requestId: "r" } };
  const password = { id: "password", role: "bot", kind: "secret", at: 2, secret: { label: "Key", requestKey: "k" } };
  f.path.push(question);
  expect((await f.post()).status).toBe(409);
  f.path.push({ id: "said", role: "user", kind: "text", at: 3, text: "Do the report instead" });
  expect((await f.post()).status).toBe(200);
  f.path.splice(1, 0, password);
  expect((await f.post()).status).toBe(409);
});

it("requires a paired session even for the audience", async () => {
  expect((await fixture().post({}, "", "loopback")).status).toBe(403);
});

it("distinguishes an accepted but unconfirmed steer from a delivered line", async () => {
  const f = fixture();
  const message = { id: "sent", steerUnconfirmed: true };
  f.acceptDirectSend.mockResolvedValueOnce({ ok: true, threadId: "thread", steered: true, message });
  expect(await f.post(await f.line())).toMatchObject({ status: 202, data: { ok: true, unconfirmed: true } });
  expect(f.acceptDirectSend).toHaveBeenCalledOnce();
});

it("reports a refused steer once so the caller can repeat it", async () => {
  const f = fixture();
  f.acceptDirectSend.mockRejectedValueOnce(Object.assign(new Error("busy"), { status: 409, code: "speech_busy" }));
  expect(await f.post(await f.line())).toMatchObject({ status: 409, data: { code: "speech_busy" } });
  expect(f.acceptDirectSend).toHaveBeenCalledOnce();
});

it("binds direct speech to the consenting device separately from a signed-in session", async () => {
  const f = fixture();
  const destination = await f.post({}, "mac-one", "paired");
  expect(destination.status).toBe(200);
  expect(destination.data.paired).toBe(true);
  expect(JSON.stringify(destination.data)).not.toContain("mac-one");
  const line = { grant: f.approve(destination.data.audience), text: "hello", audience: destination.data.audience, sendId: "line_123456789012" };
  expect((await f.post(line, "mac-two", "paired")).status).toBe(409);
  expect((await f.post(line, "mac-one")).status).toBe(409);
  expect(f.acceptDirectSend).not.toHaveBeenCalled();
  expect((await f.post(line, "mac-one", "paired")).status).toBe(202);
});

it("previews a paired Show and tell destination without granting a speech send", async () => {
  const f = fixture();
  const read = (extra = {}, device = "mac-one") => f.post(extra, device, "paired", true);
  expect((await f.post({}, "session", "session", true)).status).toBe(403);
  const original = await read();
  expect(original).toMatchObject({ status: 200, data: { paired: true, botId: "ada", threadId: "thread", people: [{ name: "Pat" }] } });
  expect(original.data.audience).toMatch(/^[a-f0-9]{64}$/);
  expect((await read()).data).toEqual(original.data);
  expect((await read({}, "mac-two")).data.audience).not.toBe(original.data.audience);
  expect((await read({ threadId: "other" })).data.audience).not.toBe(original.data.audience);
  expect((await read({ captureId: "capture_123456789" })).data.audience).not.toBe(original.data.audience);
  const line = { text: "hello", audience: original.data.audience, sendId: "line_123456789012" };
  expect((await f.post(line, "mac-one", "paired")).status).toBe(409);
  expect((await read(line)).status).toBe(400);
  f.people[0].key = "different";
  expect((await read()).data.audience).not.toBe(original.data.audience);
  f.enabled.mockReturnValue(false);
  expect((await read()).status).toBe(409);
  f.enabled.mockReturnValue(true);
  f.allowed.mockReturnValue(false);
  expect((await read()).status).toBe(409);
  expect(f.acceptDirectSend).not.toHaveBeenCalled();
});

it("keeps guest, installation and primary My Cloud cookies off the connected server path", async () => {
  for (const session of [{ audience: "guest" }, { installation: "linked" }]) {
    expect((await fixture().post({}, "first", "session", true, undefined, "cookie", session)).status).toBe(403);
  }
  expect((await fixture(true).post({}, "first", "session", true, undefined, "cookie")).status).toBe(403);
});

it("binds Show and tell to the signed-in cookie session and the readers who were confirmed", async () => {
  const f = fixture();
  const post = (body = {}, session = "first") => f.post(body, session, "session", true, undefined, "cookie");
  const preview = await post();
  expect(preview.status).toBe(200);
  expect(preview.data.paired).toBeUndefined();
  const draft = { audience: preview.data.audience, text: "read", pointed: [], attachments: [] };
  expect((await post(draft, "second")).status).toBe(409);
  expect((await f.post(draft, "first", "session", true, "mac")).status).toBe(409);
  expect((await f.post(draft, "first", "session", true)).status).toBe(403);
  expect((await f.post(draft, "first", "session", true, undefined, "ticket")).status).toBe(403);
  expect(f.acceptDirectSend).not.toHaveBeenCalled();
  expect((await post(draft)).status).toBe(202);
  const [input] = f.acceptDirectSend.mock.calls[0];
  f.people[0].key = "different";
  expect(input.remotePointAllowed?.()).toBe(false);
  expect((await post(draft)).status).toBe(409);
  expect(f.acceptDirectSend).toHaveBeenCalledOnce();
});

it("admits a screen pick only for the confirmed device, capture and readers", async () => {
  const f = fixture();
  const post = (body = {}, device = "mac") => f.post(body, device, "paired", true);
  const { audience } = (await post()).data;
  const pick = { kind: "screen", what: "spot", display: { width: 640, height: 480 }, point: { x: 2, y: 3 } };
  const draft = { audience, text: "what is this?", pointed: [pick], attachments: [] };
  expect((await post(draft, "other")).status).toBe(409);
  expect((await post({ ...draft, captureId: "other_123456789012" })).status).toBe(409);
  expect((await post({ ...draft, pointed: [{ ...pick, picture: "missing.jpg" }] })).status).toBe(400);
  expect((await post({ ...draft, attachments: ["../elsewhere"] })).status).toBe(400);
  expect(f.acceptDirectSend).not.toHaveBeenCalled();
  expect((await post(draft)).status).toBe(202);
  const input = f.acceptDirectSend.mock.calls[0][0];
  expect(input).toMatchObject({ sendId: "call_123456789012", text: draft.text, app: { pointed: [expect.anything()] } });
  expect(input.remotePointAllowed?.()).toBe(true);
  f.people[0].key = "different";
  expect(input.remotePointAllowed?.()).toBe(false);
  expect((await post(draft)).status).toBe(409);
  expect(f.acceptDirectSend).toHaveBeenCalledOnce();
});

it("binds a paired Mac capture to its session and rechecks access at dispatch", async () => {
  const f = fixture();
  const post = (body = {}, session = "first", device = "mac") => f.post(body, session, "session", true, device);
  const { audience } = (await post()).data;
  const pick = { kind: "screen", what: "spot", display: { width: 640, height: 480 }, point: { x: 2, y: 3 } };
  const draft = { audience, text: "read", pointed: [pick], attachments: [] };
  expect((await post(draft, "second")).status).toBe(409);
  expect((await post(draft, "first", "other-mac")).status).toBe(409);
  expect((await f.post(draft, "first", "session", true)).status).toBe(403);
  expect(f.acceptDirectSend).not.toHaveBeenCalled();
  expect((await post(draft)).status).toBe(202);
  const [input] = f.acceptDirectSend.mock.calls[0];
  expect(input.remotePointAllowed?.()).toBe(true);
  f.allowed.mockReturnValue(false);
  expect(input.remotePointAllowed?.()).toBe(false);
  expect((await post(draft)).status).toBe(409);
  expect(f.acceptDirectSend).toHaveBeenCalledOnce();
});

it.each(["paired", "session", "cookie"])("checks the %s sender's JPEG and escapes its picture name", async kind => {
  const f = fixture();
  const post = (body = {}) => kind === "paired"
    ? f.post(body, "mac", "paired", true)
    : kind === "cookie" ? f.post(body, "first", "session", true, undefined, "cookie")
    : f.post(body, "first", "session", true, "mac");
  const { audience } = (await post()).data;
  const upload = randomUUID();
  const image = saveImage(Buffer.from("test picture"), "image/jpeg", upload);
  try {
    const pick = { kind: "screen", what: "spot", display: { width: 640, height: 480 }, point: { x: 2, y: 3 }, picture: 'a"b.jpg' };
    const draft = { audience, text: "read", pointed: [pick], attachments: [upload] };
    expect((await post(draft)).status).toBe(409);
    expect(f.acceptDirectSend).not.toHaveBeenCalled();
    const sender = kind === "paired" ? { companionDevice: "mac" } : { session: { id: "first" }, speechDevice: kind === "cookie" ? undefined : "mac" };
    expect(f.ownsPointUpload).toHaveBeenCalledWith(expect.objectContaining(sender), upload + ".jpg");
    f.ownsPointUpload.mockReturnValue(true);
    expect((await post(draft)).status).toBe(202);
    const { text, remotePointAllowed } = f.acceptDirectSend.mock.calls[0][0];
    expect(remotePointAllowed?.()).toBe(true);
    f.ownsPointUpload.mockReturnValue(false);
    expect(remotePointAllowed?.()).toBe(false);
    f.ownsPointUpload.mockReturnValue(true);
    deleteAttachment(image.path);
    expect(remotePointAllowed?.()).toBe(false);
    expect(text).toContain(upload + '.jpg" name="a&quot;b.jpg" />');
  } finally {
    deleteAttachment(image.path);
  }
});

it("accepts confirmed follow-up words in the same panel without another screenshot", async () => {
  const f = fixture();
  const post = (body = {}) => f.post(body, "mac", "paired", true);
  const { audience } = (await post()).data;
  const draft = { audience, text: "", pointed: [], attachments: [] };
  expect((await post(draft)).status).toBe(400);
  expect((await post({ ...draft, text: "what else?" })).status).toBe(202);
  expect(f.acceptDirectSend.mock.calls[0][0]).toMatchObject({ text: "what else?", threadId: "thread" });
});

it.each(["session", "paired"])("does not treat a direct audience preview as approval for %s", async kind => {
  const f = fixture();
  const { data } = await f.post({}, "one", kind);
  const line = { text: "hello", audience: data.audience, sendId: "line_123456789012" };
  expect((await f.post(line, "one", kind)).status).toBe(403);
  expect(f.acceptDirectSend).not.toHaveBeenCalled();
});

it.each(["session", "paired"])("limits direct approval to one live call for %s", async kind => {
  const f = fixture();
  const send = (body = {}) => f.post(body, "one", kind);
  const { data: { audience } } = await send();
  const grant = f.approve(audience);
  const line = { grant, audience, text: "hello", sendId: "line_123456789012" };
  expect((await send(line)).status).toBe(202);
  expect((await send({ ...line, sendId: "line_123456789013" })).status).toBe(202);
  const callId = "call_123456789013";
  const next = await send({ callId });
  expect((await send({ ...line, callId, audience: next.data.audience })).status).toBe(403);
  f.lifetime.abort();
  expect(f.acceptDirectSend.mock.calls[0][0].remoteSpeechAllowed?.()).toBe(false);
  expect((await send(line)).status).toBe(403);
  expect(f.acceptDirectSend).toHaveBeenCalledTimes(2);
});

it.each(["session", "paired"])("sends the reviewed Quick ask only once for %s", async kind => {
  const f = fixture();
  const send = (body = {}) => f.post(body, "one", kind);
  const { data: { audience } } = await send();
  const reviewed = { text: "hello", sendId: "line_123456789012" };
  const line = { ...reviewed, grant: f.approve(audience, reviewed), audience };
  expect((await send({ ...line, text: "other" })).status).toBe(403);
  expect((await send(line)).status).toBe(202);
  expect((await send(line)).status).toBe(403);
  expect(f.acceptDirectSend).toHaveBeenCalledTimes(1);
});

it("reports onlyYou on a single-owner server and invalidates the audience if another user joins", async () => {
  let singleOwner = true;
  const acceptDirectSend = vi.fn(async (input: DirectSendInput) => {
    if (!input.remotePointAllowed?.()) throw new Error("not allowed");
    return { ok: true, threadId: input.threadId, steered: true, message: { id: "sent" } };
  });
  const route = createBotMessageRoutes({
    cloudHome: false,
    ownsPointUpload: () => true,
    store: { bot: () => ({ id: "ada", name: "Ada" }), taskByThread: () => ({}), groupByThread: () => undefined, activePath: () => [] },
    DirectSendRefused: class extends Error {},
    routines: () => null,
    pointEnabled: () => true,
    speechAllowed: () => true,
    speechSingleOwner: () => singleOwner,
    cloudGuestSendRefusal: () => null,
    cloudThreadRefusal: () => "cannot edit",
    acceptDirectSend,
    messageSender: () => undefined,
    usageTriggerFor: () => ({ kind: "owner" }),
  } as unknown as BotMessageRouteDeps);
  const post = async (extra = {}) => {
    const json = vi.fn();
    const body = { threadId: "thread", captureId: "call_123456789012", ...extra };
    await route({
      method: "POST", path: "/api/bots/ada/point-destination",
      auth: { kind: "session", session: { id: "owner" }, via: "cookie" },
      req: { headers: {} }, res: { setHeader: vi.fn() }, json, readBody: async () => body,
    } as unknown as Parameters<typeof route>[0]);
    return { status: json.mock.calls[0]?.[1] ?? 404, data: json.mock.calls[0]?.[2] };
  };
  const sole = await post();
  expect(sole).toMatchObject({ status: 200, data: { people: [], onlyYou: true } });
  const draft = { audience: sole.data.audience, text: "check this", pointed: [], attachments: [] };
  expect((await post(draft)).status).toBe(202);
  singleOwner = false;
  const multi = await post();
  expect(multi.status).toBe(200);
  expect(multi.data.onlyYou).toBeUndefined();
  expect(multi.data.audience).not.toBe(sole.data.audience);
  expect((await post(draft)).status).toBe(409);
  expect(acceptDirectSend.mock.calls[0]![0].remotePointAllowed?.()).toBe(false);
});
