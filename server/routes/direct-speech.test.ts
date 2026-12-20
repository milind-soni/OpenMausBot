import { expect, it, vi } from "vitest";
import type { DirectSendInput } from "../direct-send.ts";
import { createBotMessageRoutes, type BotMessageRouteDeps } from "./bot-messages.ts";

function fixture() {
  const bot = { id: "ada", name: "Ada" };
  const people = [{ key: "key", name: "Pat", email: "pat@example.invalid" }];
  const enabled = vi.fn(() => true);
  const allowed = vi.fn(() => true);
  const acceptDirectSend = vi.fn(async (input: DirectSendInput) => {
    if (!input.remoteSpeechAllowed?.()) throw new Error("not allowed");
    return { ok: true, threadId: input.threadId, steered: true, message: { id: "sent" } };
  });
  const route = createBotMessageRoutes({
    store: { bot: () => bot, taskByThread: () => ({}), groupByThread: () => undefined, activePath: () => [] },
    DirectSendRefused: class extends Error {}, routines: () => null, pointEnabled: enabled, speechAllowed: allowed, speechReaders: () => people,
    cloudGuestSendRefusal: () => null, cloudThreadRefusal: () => "cannot edit", acceptDirectSend,
    messageSender: () => undefined, usageTriggerFor: () => ({ kind: "owner" }),
  } as unknown as BotMessageRouteDeps);
  async function post(extra = {}, id = "session", kind = "session", point = false) {
    const json = vi.fn();
    const body = { threadId: "thread", ...(point ? { captureId: "call_123456789012" } : { callId: "call_123456789012" }), ...extra };
    await route({ method: "POST", path: point ? "/api/bots/ada/point-destination" : "/api/bots/ada/speech", auth: kind === "paired" ? { kind: "loopback", companionDevice: id } : { kind, session: { id } },
      req: { headers: {} }, res: { setHeader: vi.fn() }, json, readBody: async () => body } as unknown as Parameters<typeof route>[0]);
    return { status: json.mock.calls[0]?.[1] ?? 404, data: json.mock.calls[0]?.[2] };
  }
  async function line() {
    const { data, status } = await post();
    expect(status).toBe(200);
    expect(data.people).toEqual([{ name: "Pat", email: "pat@example.invalid" }]);
    return { text: "hello", audience: data.audience, sendId: "line_123456789012" };
  }
  return { post, enabled, line, bot, people, allowed, acceptDirectSend };
}

it("delivers only confirmed speech and rechecks readers at admission", async () => {
  const f = fixture();
  expect((await f.post(await f.line())).status).toBe(202);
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

it("requires a paired session even for the audience", async () => {
  expect((await fixture().post({}, "", "loopback")).status).toBe(403);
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
  const line = { text: "hello", audience: destination.data.audience, sendId: "line_123456789012" };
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
