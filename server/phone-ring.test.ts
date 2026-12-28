import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PUSH_RELAY_ERRORS, RING_MS, type PhoneRing } from "../shared/phone-push.ts";
import { PhonePush } from "./phone-push.ts";
import { PhoneRings, RING_BOT_WINDOW_MS, RING_PHONE_HOUR_MAX, RING_RECORD_MS } from "./phone-ring.ts";

const CREDENTIAL = `omb_install_${"a".repeat(22)}.${"b".repeat(43)}`;
const ACCESS = { controlPlane: "https://accounts.openmausbot.test", credential: CREDENTIAL };
const APNS = "ab".repeat(32);
const VOIP = "ca".repeat(32);
const VOIP_2 = "cb".repeat(32);
const FCM = `fcmInstance_1:APA91b${"x".repeat(140)}`;
const PHONE = "companion:phone-1";
const OTHER = "companion:phone-2";

interface RelayCall { path: string; body: Record<string, unknown> }

function fakeRelay() {
  const calls: RelayCall[] = [];
  const answers: Array<{ status: number; error?: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname.split("/").at(-1)!, body: JSON.parse(String(init?.body)) });
    const answer = answers.shift();
    const status = answer?.status ?? (url.pathname.endsWith("/unregister") ? 204 : url.pathname.endsWith("/register") ? 200 : 202);
    return new Response(answer?.error ? JSON.stringify({ error: answer.error }) : status === 204 ? null : "{}", { status });
  }) as typeof fetch;
  return { calls, answers, fetchImpl };
}

let dataDir: string;
let clock: number;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-phone-ring-"));
  clock = 1_800_000_000_000;
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function pushHarness(access: () => unknown = () => ACCESS) {
  const relay = fakeRelay();
  const push = new PhonePush({
    dataDir, access: access as never, enabled: () => true, live: () => false, room: () => undefined,
    fetchImpl: relay.fetchImpl, now: () => clock, log: () => {},
  });
  return { push, relay };
}

const ring = (overrides: Partial<PhoneRing> = {}): PhoneRing => ({ id: "ring_1", botId: "bot_1", botName: "Scout", threadId: "th_1", expiresAt: clock + RING_MS, ...overrides });

describe("a phone's ring registration", () => {
  it("keeps an iPhone's ring token with call, registers it with the relay as purpose call, and never echoes it", async () => {
    const { push, relay } = pushHarness();
    const answer = await push.register(PHONE, { platform: "apns", token: APNS, pairing: "pair-tag-0001", kinds: ["approval", "call"], ringToken: VOIP });
    expect(answer.device).toMatchObject({ kinds: ["approval", "call"], ring: true });
    expect(JSON.stringify(answer)).not.toContain(VOIP);
    expect(relay.calls).toEqual([
      { path: "register", body: { v: 1, platform: "apns", token: APNS, environment: "production" } },
      { path: "register", body: { v: 1, platform: "apns", purpose: "call", token: VOIP, environment: "production" } },
    ]);
    expect(push.ringable()).toEqual([PHONE]);
    // Kept across a restart.
    const companionDevicesFile = join(dataDir, "devices.json");
    writeFileSync(companionDevicesFile, JSON.stringify({ devices: [{ id: "phone-1", tokenHash: "hash" }] }));
    const restarted = new PhonePush({ dataDir, companionDevicesFile, access: () => ACCESS, enabled: () => true, live: () => false, room: () => undefined, fetchImpl: relay.fetchImpl, log: () => {} });
    expect(restarted.answer(PHONE).device?.ring).toBe(true);
  });

  it("takes no ring without call in kinds, whatever token comes with it; absent kinds mean no ring", async () => {
    const { push, relay } = pushHarness();
    expect((await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["approval"], ringToken: VOIP })).device?.ring).toBe(false);
    expect((await push.register(PHONE, { platform: "apns", token: APNS, ringToken: VOIP })).device).toMatchObject({ ring: false, kinds: ["approval", "question", "sign-in", "done"] });
    // An iPhone without its VoIP token cannot be rung.
    expect((await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["call"] })).device?.ring).toBe(false);
    expect(relay.calls.filter((call) => call.body.purpose === "call")).toEqual([]);
    expect(push.ringable()).toEqual([]);
  });

  it("unregisters the ring token at once when Let bots call me goes off, the token changes, or the phone is removed", async () => {
    const { push, relay } = pushHarness();
    await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["call"], ringToken: VOIP });
    relay.calls.length = 0;
    await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["call"], ringToken: VOIP_2 });
    expect(relay.calls).toContainEqual({ path: "unregister", body: { v: 1, platform: "apns", token: VOIP } });
    relay.calls.length = 0;
    await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["approval"] });
    expect(relay.calls).toContainEqual({ path: "unregister", body: { v: 1, platform: "apns", token: VOIP_2 } });
    await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["call"], ringToken: VOIP });
    relay.calls.length = 0;
    await push.remove(PHONE);
    expect(relay.calls.map((call) => call.body.token).sort()).toEqual([APNS, VOIP].sort());
  });

  it("rings an Android phone on its FCM token once it lists call, with nothing more to register", async () => {
    const { push, relay } = pushHarness();
    expect((await push.register(PHONE, { platform: "fcm", token: FCM, kinds: ["done", "call"] })).device?.ring).toBe(true);
    expect(relay.calls.map((call) => call.path)).toEqual(["register"]);
    expect(await push.sendRing(PHONE, ring())).toBe(true);
    expect(relay.calls.at(-1)).toEqual({ path: "ring", body: { v: 1, token: FCM, platform: "fcm", ring: ring() } });
  });

  it("rings no phone of a Cloud home relayed by its Admin, which has no ring route", async () => {
    const { push, relay } = pushHarness(() => ({ admin: "https://admin.example.test", machineId: "cm_1", secret: "s".repeat(40) }));
    expect((await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["call"], ringToken: VOIP })).device?.ring).toBe(false);
    expect(relay.calls.filter((call) => call.body.purpose === "call")).toEqual([]);
    expect(push.ringable()).toEqual([]);
    expect(await push.sendRing(PHONE, ring())).toBe(false);
  });

  it("sends the ring to the VoIP token with the phone's tag, and registers it again once when the relay does not know it", async () => {
    const { push, relay } = pushHarness();
    await push.register(PHONE, { platform: "apns", token: APNS, pairing: "pair-tag-0001", kinds: ["call"], ringToken: VOIP });
    relay.calls.length = 0;
    relay.answers.push({ status: 404, error: PUSH_RELAY_ERRORS.unknownDevice });
    expect(await push.sendRing(PHONE, ring())).toBe(true);
    expect(relay.calls).toEqual([
      { path: "ring", body: { v: 1, token: VOIP, platform: "apns", ring: { ...ring(), pairing: "pair-tag-0001" } } },
      { path: "register", body: { v: 1, platform: "apns", purpose: "call", token: VOIP, environment: "production" } },
      { path: "ring", body: { v: 1, token: VOIP, platform: "apns", ring: { ...ring(), pairing: "pair-tag-0001" } } },
    ]);
    relay.answers.push({ status: 503, error: PUSH_RELAY_ERRORS.unavailable });
    expect(await push.sendRing(PHONE, ring({ id: "ring_2" }))).toBe(false);
  });
});

function fakePush(keys: string[] = [PHONE]) {
  const sent: Array<{ key: string; ring: PhoneRing }> = [];
  let accept = true;
  return {
    sent,
    refuse: () => { accept = false; },
    push: {
      ringable: () => keys,
      sendRing: async (key: string, value: PhoneRing) => { sent.push({ key, ring: value }); return accept; },
    },
  };
}

function rings(options: { keys?: string[]; owner?: (key: string) => boolean; botMayRing?: (botId: string) => boolean; waitMs?: number } = {}) {
  const fake = fakePush(options.keys);
  let next = 0;
  const manager = new PhoneRings({ push: fake.push, ownerPhone: options.owner ?? (() => true), botMayRing: options.botMayRing ?? (() => true), now: () => clock, waitMs: options.waitMs ?? 50, newId: () => `ring_${++next}` });
  return { manager, ...fake };
}

const bot = (botId = "bot_1") => ({ botId, botName: "Scout", threadId: "th_1" });
/** Lets the ring reach the point where it waits for its answer. */
const settle = () => new Promise((done) => setTimeout(done, 0));

describe("ringing the owner's phone", () => {
  it("rings one phone with names and ids only and hands the bot the phone's answer", async () => {
    const { manager, sent } = rings();
    const pending = manager.ring(bot());
    await settle();
    expect(sent).toEqual([{ key: PHONE, ring: { id: "ring_1", botId: "bot_1", botName: "Scout", threadId: "th_1", expiresAt: clock + RING_MS } }]);
    expect(manager.answer(PHONE, "ring_1", "answered")).toBe(true);
    expect(await pending).toEqual({ id: "ring_1", outcome: "answered" });
    // The phone's retry of the same answer is not a 404, which would end its call; any other answer now is.
    expect(manager.answer(PHONE, "ring_1", "answered")).toBe(true);
    expect(manager.answer(PHONE, "ring_1", "declined")).toBe(false);
  });

  it("is missed when no answer comes in time, and declined when the phone says so", async () => {
    const first = rings();
    expect(await first.manager.ring(bot())).toEqual({ id: "ring_1", outcome: "missed" });
    expect(first.manager.answer(PHONE, "ring_1", "answered")).toBe(false);
    const second = rings();
    const pending = second.manager.ring(bot());
    await settle();
    expect(second.manager.answer(PHONE, "ring_1", "declined")).toBe(true);
    expect((await pending).outcome).toBe("declined");
  });

  it("takes an answer only from the phone it rang, for a ring it knows", async () => {
    const { manager } = rings();
    const pending = manager.ring(bot());
    await settle();
    expect(manager.answer(OTHER, "ring_1", "answered")).toBe(false);
    expect(manager.answer(PHONE, "ring_9", "answered")).toBe(false);
    expect(manager.answer(PHONE, "ring_1", "missed")).toBe(true);
    expect((await pending).outcome).toBe("missed");
  });

  it("forgets a ring two minutes after it began", async () => {
    const { manager } = rings();
    const pending = manager.ring(bot());
    await settle();
    manager.answer(PHONE, "ring_1", "declined");
    await pending;
    clock += RING_RECORD_MS + 1;
    expect(manager.answer(PHONE, "ring_1", "declined")).toBe(false);
  });

  it("is unavailable with no ring-capable phone of the owner's, or when the relay refuses", async () => {
    const none = rings({ keys: [] });
    expect(await none.manager.ring(bot())).toMatchObject({ outcome: "unavailable" });
    expect(none.manager.available()).toBe(false);
    const guest = rings({ owner: () => false });
    expect(await guest.manager.ring(bot())).toMatchObject({ outcome: "unavailable" });
    expect(guest.manager.available()).toBe(false);
    expect([...none.sent, ...guest.sent]).toEqual([]);
    const refused = rings();
    refused.refuse();
    expect(refused.manager.available()).toBe(true);
    expect(await refused.manager.ring(bot())).toMatchObject({ outcome: "unavailable" });
  });

  it("is unavailable to a bot whose May call your phone is off, and lists call_phone for the others only", async () => {
    const { manager, sent } = rings({ botMayRing: (botId) => botId !== "bot_quiet" });
    expect(manager.available()).toBe(true);
    expect(manager.available("bot_quiet")).toBe(false);
    expect(manager.available("bot_1")).toBe(true);
    expect(await manager.ring(bot("bot_quiet"))).toEqual({ outcome: "unavailable", why: "Your owner turned off May call your phone for you." });
    expect(sent).toEqual([]);
    // The refused bot spent none of the phone's limits.
    const pending = manager.ring(bot("bot_1"));
    await settle();
    manager.answer(PHONE, "ring_1", "answered");
    expect((await pending).outcome).toBe("answered");
  });

  it("rings a phone once at a time, a bot once in 10 minutes and a phone 4 times an hour", async () => {
    const { manager, sent } = rings({ waitMs: 10_000 });
    const pending = manager.ring(bot("bot_1"));
    await settle();
    expect(await manager.ring(bot("bot_2"))).toMatchObject({ outcome: "unavailable" });
    manager.answer(PHONE, "ring_1", "declined");
    await pending;
    expect(await manager.ring(bot("bot_1"))).toMatchObject({ outcome: "unavailable" });
    for (let index = 2; index <= RING_PHONE_HOUR_MAX; index += 1) {
      const next = manager.ring(bot(`bot_${index}`));
      await settle();
      manager.answer(PHONE, sent.at(-1)!.ring.id, "declined");
      expect((await next).outcome).toBe("declined");
    }
    expect(await manager.ring(bot("bot_9"))).toMatchObject({ outcome: "unavailable" });
    expect(sent).toHaveLength(RING_PHONE_HOUR_MAX);
    clock += RING_BOT_WINDOW_MS;
    // The bot's own window is over, but the phone's hour is not.
    expect(await manager.ring(bot("bot_1"))).toMatchObject({ outcome: "unavailable" });
    clock += 60 * 60_000;
    const later = manager.ring(bot("bot_1"));
    await settle();
    manager.answer(PHONE, sent.at(-1)!.ring.id, "answered");
    expect((await later).outcome).toBe("answered");
  });
});
