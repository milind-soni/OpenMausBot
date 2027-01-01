import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PUSH_KINDS, PUSH_RELAY_ERRORS, phonePushCollapseId } from "../shared/phone-push.ts";
import {
  MAX_PUSH_DEVICES,
  PHONE_PUSH_DESKTOP_MESSAGE,
  PHONE_PUSH_FILE,
  PUSH_COALESCE_MS,
  PUSH_DEVICE_LOW_MAX,
  PUSH_DEVICE_WINDOW_MAX,
  PUSH_DEVICE_WINDOW_MS,
  PUSH_MAX_AGE_MS,
  PUSH_RETRY_MS,
  PhonePush,
  PhonePushAccessSource,
  RELAY_UNAVAILABLE_PAUSE_MS,
  phonePushEnabled,
  phonePushNotification,
  registrationSchema,
  type PhonePushOptions,
} from "./phone-push.ts";

const CREDENTIAL = `omb_install_${"a".repeat(22)}.${"b".repeat(43)}`;
const ACCESS = { controlPlane: "https://accounts.openmausbot.test", credential: CREDENTIAL };
const APNS = "ab".repeat(32);
const APNS_2 = "cd".repeat(32);
const FCM = `fcmInstance_1:APA91b${"x".repeat(140)}`;
const PHONE = "session:phone-1";
const OTHER = "companion:device-2";

interface RelayCall { direct?: string; preview?: string; path: string; body: Record<string, unknown>; authorization: string | null }

function fakeRelay() {
  const calls: RelayCall[] = [];
  const answers: Array<{ status: number; error?: string; retryAfter?: number } | "unreachable"> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ direct: new Headers(init?.headers).get("x-omb-direct-reply") ?? undefined, preview: new Headers(init?.headers).get("x-omb-reply-preview") ?? undefined, path: url.pathname, body: JSON.parse(String(init?.body)), authorization: new Headers(init?.headers).get("authorization") });
    const answer = answers.shift();
    if (answer === "unreachable") throw new TypeError("fetch failed");
    const status = answer?.status ?? (url.pathname.endsWith("/send") ? 202 : url.pathname.endsWith("/unregister") ? 204 : 200);
    return new Response(answer?.error ? JSON.stringify({ error: answer.error }) : status === 204 ? null : "{}", {
      status,
      headers: answer?.retryAfter ? { "retry-after": String(answer.retryAfter) } : {},
    });
  }) as typeof fetch;
  return { calls, answers, fetchImpl, sends: () => calls.filter((call) => call.path.endsWith("/send")) };
}

let dataDir: string;
let clock: number;
let timers: Array<{ run: () => void; at: number }>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-phone-push-"));
  clock = 1_000_000;
  timers = [];
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function harness(options: Partial<PhonePushOptions> & { liveKeys?: Set<string> } = {}) {
  const relay = fakeRelay();
  const liveKeys = options.liveKeys ?? new Set<string>();
  let enabled = true;
  const push = new PhonePush({
    dataDir,
    access: () => ACCESS,
    enabled: () => enabled,
    live: (key) => liveKeys.has(key),
    room: () => undefined,
    fetchImpl: relay.fetchImpl,
    now: () => clock,
    log: () => {},
    timers: {
      set: (run, ms) => {
        const timer = { run, at: clock + ms };
        timers.push(timer);
        return timer;
      },
      clear: (handle) => {
        timers = timers.filter((timer) => timer !== handle);
      },
    },
    ...options,
  });
  return { push, relay, liveKeys, setEnabled: (on: boolean) => { enabled = on; } };
}

/** Moves the clock and runs the timers that came due. */
async function advance(push: PhonePush, ms: number) {
  clock += ms;
  for (const timer of timers.filter((one) => one.at <= clock)) {
    timers = timers.filter((one) => one !== timer);
    timer.run();
  }
  await push.flush();
}

const notification = (overrides: Record<string, unknown> = {}) => ({
  kind: "approval",
  botId: "bot_1",
  botName: "Scout",
  threadId: "th_1",
  title: "Scout needs approval",
  body: "PRIVATE: run `cat ~/payroll.csv` with API_KEY=sk-live-123",
  ...overrides,
});
const everyone = () => true;

describe("phone push switch", () => {
  it("is on unless config or OMB_PHONE_PUSH turns it off, and the variable wins both ways", () => {
    expect(phonePushEnabled({}, {})).toBe(true);
    expect(phonePushEnabled({ features: {} }, {})).toBe(true);
    expect(phonePushEnabled({ features: { phonePush: true } }, {})).toBe(true);
    expect(phonePushEnabled({ features: { phonePush: false } }, {})).toBe(false);
    expect(phonePushEnabled({}, { OMB_PHONE_PUSH: "0" })).toBe(false);
    expect(phonePushEnabled({ features: { phonePush: true } }, { OMB_PHONE_PUSH: "0" })).toBe(false);
    expect(phonePushEnabled({ features: { phonePush: false } }, { OMB_PHONE_PUSH: "1" })).toBe(true);
    // Only an exact 0 or 1 is the variable's word; anything else leaves config.json's.
    expect(phonePushEnabled({ features: { phonePush: false } }, { OMB_PHONE_PUSH: "yes" })).toBe(false);
    expect(phonePushEnabled({}, { OMB_PHONE_PUSH: "off" })).toBe(true);
  });

  it("with no paired phone, makes no relay call, sets no timer and reads no access, however many alerts go by", async () => {
    let accessReads = 0;
    const { push, relay } = harness({ access: () => { accessReads += 1; return ACCESS; } });
    expect(push.status()).toBe("on");
    accessReads = 0;
    for (const kind of PUSH_KINDS) push.offer({ notification: notification({ kind }), seq: 1 }, everyone);
    await advance(push, 60 * 60_000);
    expect(relay.calls).toEqual([]);
    expect(timers).toEqual([]);
    expect(accessReads).toBe(0);
    expect(push.pending()).toBe(0);
    expect(() => readFileSync(join(dataDir, PHONE_PUSH_FILE))).toThrow();
  });

  it("explains a missing relay account once until push recovers, without logging phone or chat data", async () => {
    let access: typeof ACCESS | null = null;
    const lines: string[] = [];
    const { push, setEnabled, liveKeys } = harness({ access: () => access, log: (line) => lines.push(line) });
    const offer = () => push.offer({ notification: notification(), seq: 1 }, everyone);
    offer();
    await push.register(PHONE, { platform: "apns", token: APNS });
    setEnabled(false);
    offer();
    expect(lines).toEqual([]);

    setEnabled(true);
    liveKeys.add(PHONE);
    offer();
    liveKeys.delete(PHONE);
    push.offer({ notification: notification(), seq: 1 }, () => false);
    expect(lines).toEqual([]);
    offer();
    offer();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("serve --relay, run openmausbot account login --relay");
    expect(lines[0]).toContain("For other serve modes, run openmausbot account login.");
    expect(lines[0]).not.toContain(APNS);
    expect(lines[0]).not.toContain(PHONE);
    expect(lines[0]).not.toContain(notification().body);
    expect(lines[0]).not.toContain(notification().botName);
    expect(lines[0]).not.toContain(notification().threadId);

    access = ACCESS;
    offer();
    await push.flush();
    access = null;
    offer();
    expect(lines).toHaveLength(1);
    clock += PUSH_COALESCE_MS;
    offer();
    expect(lines).toEqual([lines[0], lines[0]]);

    access = ACCESS;
    expect(await push.register(PHONE, { platform: "apns", token: APNS })).toMatchObject({ push: "on", relay: "registered" });
    access = null;
    offer();
    offer();
    expect(lines).toHaveLength(3);
  });

  it.each([["done", PUSH_DEVICE_LOW_MAX], ["approval", PUSH_DEVICE_WINDOW_MAX]] as const)(
    "waits for room under the hourly %s limit before warning about a missing account", async (kind, limit) => {
      let access: typeof ACCESS | null = ACCESS;
      const lines: string[] = [];
      const { push, relay } = harness({ access: () => access, log: (line) => lines.push(line) });
      await push.register(PHONE, { platform: "apns", token: APNS });
      for (let seq = 0; seq < limit; seq++) {
        push.offer({ notification: notification({ kind, threadId: `th_sent_${seq}` }), seq }, everyone);
      }
      await push.flush();
      expect(relay.sends()).toHaveLength(limit);
      access = null;
      push.offer({ notification: notification({ kind }), seq: limit }, everyone);
      expect(lines).toEqual([]);
      clock += PUSH_DEVICE_WINDOW_MS;
      push.offer({ notification: notification({ kind }), seq: limit + 1 }, everyone);
      expect(lines).toHaveLength(1);
      expect(push.pending()).toBe(0);
    },
  );

  it("with no account to push as, keeps a phone's registration and queues nothing, then pushes once there is one", async () => {
    let access: typeof ACCESS | null = null;
    const { push, relay } = harness({ access: () => access });
    expect(await push.register(PHONE, { platform: "apns", token: APNS })).toMatchObject({ push: "no-account", relay: "off", device: { platform: "apns" } });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await advance(push, 5 * 60_000);
    expect(relay.calls).toEqual([]);
    expect(timers).toEqual([]);
    expect(push.pending()).toBe(0);
    // The person signs in ("Anywhere, through MausBot", or `openmausbot account login`): the kept phone is registered with
    // the relay at its first push, which the relay did not know yet.
    access = ACCESS;
    relay.answers.push({ status: 404, error: PUSH_RELAY_ERRORS.unknownDevice });
    push.offer({ notification: notification({ threadId: "th_2" }), seq: 2 }, everyone);
    await push.flush();
    expect(relay.calls.map((call) => call.path.split("/").at(-1))).toEqual(["send", "register", "send"]);
    expect(relay.calls[1]!.body).toEqual({ v: 1, platform: "apns", token: APNS, environment: "production" });
  });

  it("a phone that registered while push was off is kept and used once an update turns it on by default", async () => {
    const { push, relay, setEnabled } = harness();
    setEnabled(false);
    expect(await push.register(PHONE, { platform: "fcm", token: FCM, pairing: "pair-tag-0001" })).toEqual({ push: "off", device: null, relay: "off" });
    // The update: a new process on the same data folder, with no switch in config.json.
    const relayAfter = fakeRelay();
    const upgraded = new PhonePush({ dataDir, access: () => ACCESS, enabled: () => phonePushEnabled({}, {}), live: () => false, room: () => undefined, fetchImpl: relayAfter.fetchImpl, now: () => clock, log: () => {} });
    expect(upgraded.answer(PHONE)).toEqual({ push: "on", device: null });
    // The phone app registers again at its next connect, because the last answer was off.
    expect(await upgraded.register(PHONE, { platform: "fcm", token: FCM, pairing: "pair-tag-0001" })).toMatchObject({ push: "on", relay: "registered", device: { platform: "fcm" } });
    const restarted = new PhonePush({ dataDir, access: () => ACCESS, enabled: () => phonePushEnabled({}, {}), live: () => false, room: () => undefined, fetchImpl: relayAfter.fetchImpl, now: () => clock, log: () => {} });
    restarted.offer({ notification: notification({ kind: "done" }), seq: 4 }, everyone);
    await restarted.flush();
    expect(relayAfter.sends().map((call) => call.body)).toEqual([
      { v: 1, token: FCM, pairing: "pair-tag-0001", collapseId: "openmaus.th_1.4", notification: { kind: "done", title: "Scout finished", botId: "bot_1", botName: "Scout", threadId: "th_1" } },
    ]);
    expect(relay.calls).toEqual([]);
  });

  it("switched off, keeps nothing, sends nothing and says so", async () => {
    const { push, relay, setEnabled } = harness();
    setEnabled(false);
    const answer = await push.register(PHONE, { platform: "apns", token: APNS, environment: "production" });
    expect(answer).toEqual({ push: "off", device: null, relay: "off" });
    push.offer({ notification: notification(), seq: 7 }, everyone);
    await push.flush();
    expect(relay.calls).toEqual([]);
    expect(() => readFileSync(join(dataDir, PHONE_PUSH_FILE))).toThrow();
  });
});

describe("registering a phone", () => {
  it("keeps the token on this computer only (0600), registers it at the relay and never echoes it", async () => {
    const { push, relay } = harness();
    const answer = await push.register(PHONE, { platform: "apns", token: APNS, environment: "sandbox", pairing: "pair-tag-0001" });
    expect(answer).toEqual({ push: "on", relay: "registered", device: { platform: "apns", environment: "sandbox", pairing: "pair-tag-0001", kinds: [...PUSH_KINDS], mutedBots: [], routineReports: true, suggestions: true, watch: true, reportsWithoutChat: false, ring: false, updatedAt: clock } });
    expect(JSON.stringify(answer)).not.toContain(APNS);
    expect(relay.calls).toEqual([{ path: "/v1/installations/self/push/register", body: { v: 1, platform: "apns", token: APNS, environment: "sandbox" }, authorization: `Bearer ${CREDENTIAL}` }]);
    const file = join(dataDir, PHONE_PUSH_FILE);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new PhonePush({ dataDir, access: () => ACCESS, enabled: () => true, live: () => false, room: () => undefined, fetchImpl: relay.fetchImpl, log: () => {} }).answer(PHONE).device?.environment).toBe("sandbox");
  });

  it("registers an FCM token with no environment, and says when there is no account to push with", async () => {
    const { push, relay } = harness({ access: () => null });
    expect(await push.register(OTHER, { platform: "fcm", token: FCM, kinds: ["approval"] })).toMatchObject({ push: "no-account", relay: "off", device: { platform: "fcm", environment: "production", kinds: ["approval"] } });
    expect(relay.calls).toEqual([]);
  });

  it("moves a token to the newest pairing of the same phone, and unregisters a replaced token no one else uses", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    await push.register(OTHER, { platform: "apns", token: APNS });
    expect(push.answer(PHONE).device).toBeNull();
    expect(push.answer(OTHER).device).not.toBeNull();
    await push.register(OTHER, { platform: "apns", token: APNS_2 });
    expect(relay.calls.map((call) => [call.path.split("/").at(-1), call.body.token])).toEqual([
      ["register", APNS], ["register", APNS], ["unregister", APNS], ["register", APNS_2],
    ]);
  });

  it("forgets a phone here and at the relay when it is unpaired or removes itself", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "fcm", token: FCM });
    push.forget(PHONE);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(push.answer(PHONE).device).toBeNull();
    expect(relay.calls.at(-1)).toMatchObject({ path: "/v1/installations/self/push/unregister", body: { v: 1, platform: "fcm", token: FCM } });
    expect(await push.remove(PHONE)).toBe(false);
  });

  it("stops queued and future reports for an unpaired phone even when saving fails", async () => {
    const { push, relay } = harness();
    await push.register(OTHER, { platform: "apns", token: APNS, kinds: [], reportsWithoutChat: true });
    const report = notification({ kind: "done", routine: true });
    relay.answers.push({ status: 503 });
    push.offer({ notification: report, seq: 1 }, everyone);
    await push.flush();
    expect(push.pending()).toBe(1);
    const saved = join(dataDir, PHONE_PUSH_FILE);
    renameSync(saved, saved + ".bak");
    mkdirSync(saved);
    push.forget(OTHER);
    expect(push.pending()).toBe(0);
    expect(push.answer(OTHER).device).toBeNull();
    push.offer({ notification: report, seq: 2 }, everyone);
    await advance(push, PUSH_RETRY_MS[0]);
    expect(relay.sends()).toHaveLength(1);
    expect(relay.calls.at(-1)).toMatchObject({ path: "/v1/installations/self/push/unregister", body: { token: APNS } });
  });

  it("only restores companion registrations still admitted after a restart", async () => {
    const { push } = harness();
    const file = join(dataDir, "devices.json");
    await push.register(OTHER, { platform: "apns", token: APNS, kinds: [], reportsWithoutChat: true });
    const paired = { id: "device-2", tokenHash: "hash" };
    writeFileSync(file, JSON.stringify({ devices: [paired] }));
    const restart = () => harness({ companionDevicesFile: file });
    expect(restart().push.answer(OTHER).device).not.toBeNull();
    writeFileSync(file, JSON.stringify({ devices: [] }));
    const after = restart();
    after.push.offer({ notification: notification({ kind: "done", routine: true }), seq: 1 }, everyone);
    await after.push.flush();
    expect(after.relay.calls).toHaveLength(0);
    writeFileSync(file, "{");
    const unavailable = restart();
    expect(unavailable.push.answer(OTHER).device).toBeNull();
    expect(unavailable.push.deviceOf(OTHER)).toBeUndefined();
    await unavailable.push.register(PHONE, { platform: "apns", token: APNS_2 });
    unavailable.push.offer({ notification: notification({ kind: "done", routine: true }), seq: 2 }, key => key === OTHER);
    await unavailable.push.flush();
    expect(unavailable.relay.calls).toHaveLength(1);
    writeFileSync(file, JSON.stringify({ devices: [paired] }));
    expect(restart().push.answer(OTHER).device?.reportsWithoutChat).toBe(true);
  });

  it("keeps a companion phone across a restart when there is no pairing list at that place", async () => {
    await harness().push.register(OTHER, { platform: "apns", token: APNS });
    const { push, relay } = harness({ companionDevicesFile: join(dataDir, "elsewhere", "devices.json") });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => call.body.token)).toEqual([APNS]);
  });

  it.each(["remove", "forget", "dead"])("stops an active push on %s despite a failed save", async (reason) => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    const file = join(dataDir, PHONE_PUSH_FILE);
    renameSync(file, file + ".bak");
    mkdirSync(file);
    relay.answers.push({ status: reason === "dead" ? 410 : 503 });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    if (reason === "remove") await expect(push.remove(PHONE)).rejects.toThrow();
    if (reason === "forget") push.forget(PHONE);
    await push.flush();
    expect(push.answer(PHONE).device).toBeNull();
    expect(push.pending()).toBe(0);
    rmSync(file, { recursive: true });
    renameSync(file + ".bak", file);
    if (reason === "remove") {
      await push.remove(PHONE);
      expect(harness().push.answer(PHONE).device).toBeNull();
    }
  });

  it.each([410, 429])("ignores a stale %s after re-registration", async (status) => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push({ status });
    push.offer({ notification: notification({ kind: "done", routine: true }), seq: 1 }, everyone);
    const token = status === 410 ? APNS : APNS_2;
    await push.register(PHONE, { platform: "apns", token });
    push.offer({ notification: notification(), seq: 2 }, everyone);
    await push.flush();
    expect(push.answer(PHONE).device).not.toBeNull();
    expect(relay.sends()).toHaveLength(2);
    expect(relay.sends()[1]?.body.token).toBe(token);
  });

  it("keeps other phones delivering when one lost registration cannot recover", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    await push.register(OTHER, { platform: "fcm", token: FCM });
    relay.answers.push({ status: 404, error: PUSH_RELAY_ERRORS.unknownDevice }, { status: 503 });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => call.body.token)).toEqual([APNS, FCM]);
  });

  it("caps the phones one computer keeps", async () => {
    const { push } = harness();
    for (let index = 0; index < MAX_PUSH_DEVICES; index += 1) {
      await push.register(`session:p${index}`, { platform: "apns", token: index.toString(16).padStart(2, "0").repeat(32) });
    }
    await expect(push.register("session:one-more", { platform: "apns", token: "ef".repeat(32) })).rejects.toMatchObject({ status: 409 });
  });

  it("takes only a well-formed registration", () => {
    expect(registrationSchema.safeParse({ platform: "apns", token: APNS.toUpperCase() }).data).toEqual({ platform: "apns", token: APNS, environment: "production" });
    for (const platform of ["apns", "fcm"] as const) {
      expect(registrationSchema.safeParse({ platform, token: platform === "apns" ? APNS : FCM, mutedBots: ["bot_1"] }).data?.mutedBots).toEqual(["bot_1"]);
      expect(registrationSchema.safeParse({ platform, token: platform === "apns" ? APNS : FCM, routineReports: false }).data?.routineReports).toBe(false);
      for (const suggestions of [true, false]) expect(registrationSchema.safeParse({ platform, token: platform === "apns" ? APNS : FCM, suggestions }).data?.suggestions).toBe(suggestions);
      for (const watch of [true, false]) expect(registrationSchema.safeParse({ platform, token: platform === "apns" ? APNS : FCM, watch }).data?.watch).toBe(watch);
    }
    for (const body of [
      { platform: "apns", token: FCM },
      { platform: "fcm", token: "short" },
      { platform: "fcm", token: FCM, environment: "sandbox" },
      { platform: "apns", token: APNS, kinds: ["routine-failed"] },
      { platform: "apns", token: APNS, pairing: "no spaces allowed" },
      { platform: "apns", token: APNS, pushToken: APNS },
      { platform: "webpush", token: FCM },
      { platform: "apns", token: APNS, botChannels: ["bot_1"] },
      { platform: "fcm", token: FCM, botChannels: ["not a bot id"] },
      { platform: "apns", token: APNS, mutedBots: ["not a bot id"] },
      { platform: "fcm", token: FCM, mutedBots: Array.from({ length: 201 }, (_, index) => `bot_${index}`) },
      { platform: "apns", token: APNS, routineReports: "off" },
      { platform: "apns", token: APNS, suggestions: "off" },
      { platform: "apns", token: APNS, watch: "off" },
    ]) expect(registrationSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
  });
});

describe("offering a notify frame", () => {
  it("shows the line the person wrote for a routine after the bot's name, and only when its run finished", () => {
    const title = (over: Parameters<typeof notification>[0]) => phonePushNotification(notification(over))?.title;
    const usual = title({ kind: "done" });
    expect(title({ kind: "done", pushLine: "Morning brief is ready" })).toBe("Scout: Morning brief is ready");
    for (const pushLine of ["", "   ", "\n\t", "\uFEFF", "\u200B\u200D"]) expect(title({ kind: "done", pushLine }), JSON.stringify(pushLine)).toBe(usual);
    for (const kind of ["approval", "question"] as const) expect(title({ kind, pushLine: "Morning brief is ready" })).toBe(title({ kind }));
    expect(title({ kind: "done", pushLine: " Brief\r\nis\u2028ready " })).toBe("Scout: Brief is ready");
    expect(title({ kind: "done", pushLine: "\u{1F426}".repeat(150) })).toBe(`Scout: ${"\u{1F426}".repeat(100)}`);
  });

  it("sends the relay the routine's line as the title and nothing else of the report", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, routineReports: false });
    await push.register(OTHER, { platform: "fcm", token: FCM });
    push.offer({ notification: notification({ kind: "done", routine: true, body: "Revenue fell 12%", pushLine: "Morning brief is ready" }), seq: 1 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => call.body.token)).toEqual([FCM]);
    expect(relay.sends()[0]!.body.notification).toMatchObject({ kind: "done", title: "Scout: Morning brief is ready" });
    expect(relay.sends()[0]!.body.notification).not.toHaveProperty("pushLine");
    expect(JSON.stringify(relay.sends())).not.toContain("Revenue");
  });

  it("sends no routine report to a phone that turned them off, while its chat replies and other phones still get theirs", async () => {
    const { push, relay } = harness();
    const routineReport = (threadId: string, seq: number) => push.offer({ notification: notification({ kind: "done", routine: true, threadId }), seq }, everyone);
    expect((await push.register(PHONE, { platform: "apns", token: APNS, routineReports: false })).device?.routineReports).toBe(false);
    expect((await push.register(OTHER, { platform: "fcm", token: FCM })).device?.routineReports).toBe(true);
    routineReport("th_routine", 1);
    push.offer({ notification: notification({ kind: "done", threadId: "th_chat" }), seq: 2 }, everyone);
    await push.flush();
    const sent = () => relay.sends().map((call) => [call.body.token, (call.body.notification as { threadId: string }).threadId]);
    expect(sent()).toEqual([[FCM, "th_routine"], [APNS, "th_chat"], [FCM, "th_chat"]]);
    expect(relay.sends().every((call) => !("routine" in (call.body.notification as object)))).toBe(true);
    const restarted = new PhonePush({ dataDir, access: () => ACCESS, enabled: () => true, live: () => false, room: () => undefined, fetchImpl: relay.fetchImpl, log: () => {} });
    expect(restarted.answer(PHONE).device?.routineReports).toBe(false);
    await push.register(PHONE, { platform: "apns", token: APNS });
    routineReport("th_routine_2", 3);
    await push.flush();
    expect(sent().slice(3)).toEqual([[FCM, "th_routine_2"], [APNS, "th_routine_2"]]);
  });

  it("wakes a chat-muted phone only for explicitly enabled reports from unmuted bots", async () => {
    const { push, relay } = harness();
    const phone = { platform: "apns" as const, token: APNS, kinds: [], routineReports: true };
    await push.register(OTHER, { platform: "fcm", token: FCM, kinds: [], routineReports: true });
    await push.register(PHONE, { ...phone, reportsWithoutChat: true, mutedBots: ["bot_2"] });
    const offer = (seq: number, routine: boolean, botId = "bot_1") =>
      push.offer({ notification: notification({ kind: "done", routine, botId, threadId: `th_${seq}` }), seq }, everyone);
    offer(1, false);
    offer(2, true, "bot_2");
    offer(3, true);
    await push.flush();
    expect(relay.sends().map(({ body }) => [body.token, (body.notification as { threadId: string }).threadId])).toEqual([[APNS, "th_3"]]);
    relay.answers.push("unreachable");
    offer(4, true);
    await push.flush();
    expect(push.pending()).toBe(1);
    await push.register(PHONE, phone);
    expect(push.pending()).toBe(0);
    offer(5, true);
    await push.flush();
    expect(relay.sends()).toHaveLength(2);
  });

  it.each([{ status: 503 }, { status: 404, error: PUSH_RELAY_ERRORS.unknownDevice }])(
    "discards an in-flight report on withdrawal even if the phone opts back in after $status",
    async (answer) => {
      const { push, relay } = harness();
      const phone = { platform: "apns" as const, token: APNS, kinds: [] };
      const optedIn = { ...phone, reportsWithoutChat: true };
      await push.register(PHONE, optedIn);
      relay.answers.push(answer);
      push.offer({ notification: notification({ kind: "done", routine: true }), seq: 1 }, everyone);
      expect(relay.sends()).toHaveLength(1);
      await push.register(PHONE, phone);
      await push.flush();
      await push.register(PHONE, optedIn);
      await advance(push, PUSH_RETRY_MS[0]);
      expect(relay.sends()).toHaveLength(1);
    },
  );

  it("checks current bot access again before retrying a report", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, kinds: [], reportsWithoutChat: true });
    let allowed = true;
    relay.answers.push({ status: 503 });
    push.offer({ notification: notification({ kind: "done", routine: true }), seq: 1 }, () => allowed);
    await push.flush();
    expect(push.pending()).toBe(1);
    allowed = false;
    await advance(push, PUSH_RETRY_MS[0]);
    expect(relay.sends()).toHaveLength(1);
    expect(push.pending()).toBe(0);
  });

  it("honours a withdrawal at once even when it cannot be saved", async () => {
    const { push, relay } = harness();
    const phone = { platform: "apns" as const, token: APNS, kinds: [] };
    await push.register(PHONE, { ...phone, reportsWithoutChat: true });
    const saved = join(dataDir, PHONE_PUSH_FILE);
    renameSync(saved, saved + ".bak");
    mkdirSync(saved);
    await expect(push.register(PHONE, phone)).rejects.toThrow();
    push.offer({ notification: notification({ kind: "done", routine: true }), seq: 1 }, everyone);
    await push.flush();
    expect(relay.sends()).toHaveLength(0);
    rmSync(saved, { recursive: true });
    renameSync(saved + ".bak", saved);
    await push.register(PHONE, phone);
    expect(harness().push.answer(PHONE).device?.reportsWithoutChat).toBe(false);
  });

  it("negotiates reports without chat on both platforms and respects an explicit report mute", async () => {
    const { push, relay } = harness();
    for (const [platform, token] of [["apns", APNS], ["fcm", FCM]] as const) {
      const input = registrationSchema.parse({ platform, token, kinds: [], reportsWithoutChat: true });
      expect((await push.register(PHONE, input)).device?.reportsWithoutChat).toBe(true);
      expect((await push.register(PHONE, { ...input, routineReports: false })).device?.reportsWithoutChat).toBe(false);
    }
    push.offer({ notification: notification({ kind: "done", routine: true }), seq: 1 }, everyone);
    await push.flush();
    expect(relay.sends()).toHaveLength(0);
  });

  it("drops a routine report still waiting for a retry once the phone turns routine reports off", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push("unreachable", "unreachable");
    push.offer({ notification: notification({ kind: "done", routine: true, threadId: "th_routine" }), seq: 1 }, everyone);
    push.offer({ notification: notification({ kind: "done", threadId: "th_chat" }), seq: 2 }, everyone);
    await push.flush();
    expect(push.pending()).toBe(2);
    await push.register(PHONE, { platform: "apns", token: APNS, routineReports: false });
    expect(push.pending()).toBe(1);
    for (const wait of PUSH_RETRY_MS) await advance(push, wait);
    expect(relay.sends().map((call) => (call.body.notification as { threadId: string }).threadId)).toEqual(["th_routine", "th_chat", "th_chat"]);
  });

  it("sends no push for a bot muted on that phone, while its other bots and other phones still get theirs", async () => {
    const { push, relay } = harness();
    expect((await push.register(PHONE, { platform: "apns", token: APNS, mutedBots: ["bot_1", "bot_1"] })).device?.mutedBots).toEqual(["bot_1"]);
    expect((await push.register(OTHER, { platform: "fcm", token: FCM })).device?.mutedBots).toEqual([]);
    push.offer({ notification: notification({ threadId: "th_a" }), seq: 1 }, everyone);
    push.offer({ notification: notification({ botId: "bot_2", botName: "Atlas", threadId: "th_b" }), seq: 2 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => [call.body.token, (call.body.notification as { botId: string }).botId])).toEqual([
      [FCM, "bot_1"],
      [APNS, "bot_2"],
      [FCM, "bot_2"],
    ]);
    const restarted = new PhonePush({ dataDir, access: () => ACCESS, enabled: () => true, live: () => false, room: () => undefined, fetchImpl: relay.fetchImpl, log: () => {} });
    expect(restarted.answer(PHONE).device?.mutedBots).toEqual(["bot_1"]);
    expect((await push.register(PHONE, { platform: "apns", token: APNS })).device?.mutedBots).toEqual([]);
    push.offer({ notification: notification({ threadId: "th_c" }), seq: 3 }, everyone);
    await push.flush();
    expect(relay.sends().filter((call) => call.body.token === APNS).map((call) => (call.body.notification as { botId: string }).botId)).toEqual(["bot_2", "bot_1"]);
  });

  it("drops a push still waiting for a retry once the person mutes its bot", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push("unreachable");
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    expect(push.pending()).toBe(1);
    await push.register(PHONE, { platform: "apns", token: APNS, mutedBots: ["bot_1"] });
    for (const wait of PUSH_RETRY_MS) await advance(push, wait);
    expect(relay.sends()).toHaveLength(1);
    expect(push.pending()).toBe(0);
  });

  it("drops a bot's waiting pushes when the phone mutes it, so unmuting before the retry does not send the old one", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push("unreachable", "unreachable");
    push.offer({ notification: notification({ threadId: "th_a" }), seq: 1 }, everyone);
    push.offer({ notification: notification({ botId: "bot_2", botName: "Atlas", threadId: "th_b" }), seq: 2 }, everyone);
    await push.flush();
    expect(push.pending()).toBe(2);
    await push.register(PHONE, { platform: "apns", token: APNS, mutedBots: ["bot_1"] });
    expect(push.pending()).toBe(1);
    await push.register(PHONE, { platform: "apns", token: APNS });
    for (const wait of PUSH_RETRY_MS) await advance(push, wait);
    expect(relay.sends().map((call) => (call.body.notification as { botId: string }).botId)).toEqual(["bot_1", "bot_2", "bot_2"]);
    expect(push.pending()).toBe(0);
  });

  it("does not resend after an unknown-device recovery when the phone muted the bot while it registered again", async () => {
    const relay = fakeRelay();
    let muted = false;
    const { push } = harness({
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const answer = await relay.fetchImpl(input, init);
        if (!muted && String(input).endsWith("/register") && relay.sends().length === 1) {
          muted = true;
          await push.register(PHONE, { platform: "apns", token: APNS, mutedBots: ["bot_1"] });
        }
        return answer;
      }) as typeof fetch,
    });
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push({ status: 404, error: PUSH_RELAY_ERRORS.unknownDevice });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    expect(muted).toBe(true);
    expect(relay.calls.map((call) => call.path.split("/").at(-1))).toEqual(["register", "send", "register", "register"]);
    expect(push.pending()).toBe(0);
  });

  it("tells the relay a bot's push may use the bot's own Android channel, only for bots the phone made one for", async () => {
    const { push, relay } = harness();
    expect((await push.register(OTHER, { platform: "fcm", token: FCM, botChannels: ["bot_1", "bot_1"] })).device?.botChannels).toEqual(["bot_1"]);
    push.offer({ notification: notification({ kind: "done", threadId: "th_a" }), seq: 1 }, everyone);
    push.offer({ notification: notification({ kind: "done", botId: "bot_2", botName: "Atlas", threadId: "th_b" }), seq: 2 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => [call.body.notification, call.body.botChannel])).toEqual([
      [expect.objectContaining({ botId: "bot_1" }), true],
      [expect.objectContaining({ botId: "bot_2" }), undefined],
    ]);
    expect((await push.register(OTHER, { platform: "fcm", token: FCM })).device?.botChannels).toEqual([]);
    push.offer({ notification: notification({ kind: "done", threadId: "th_c" }), seq: 3 }, everyone);
    await push.flush();
    expect(relay.sends().at(-1)?.body).not.toHaveProperty("botChannel");
  });

  it("leaves the bot's own channel out through a Cloud home's Admin, which takes the earlier send body", async () => {
    const { push, relay } = harness({ access: () => ({ admin: "https://admin.openmausbot.test", machineId: "machine-1", secret: "s".repeat(43) }) });
    await push.register(OTHER, { platform: "fcm", token: FCM, botChannels: ["bot_1"] });
    push.offer({ notification: notification({ kind: "done" }), seq: 1 }, everyone);
    await push.flush();
    expect(relay.sends()).toHaveLength(1);
    expect(relay.sends()[0]?.body).not.toHaveProperty("botChannel");
  });

  it("pushes only to a phone with no live stream that would have seen it, content-free, with the stream's identifier", async () => {
    const { push, relay, liveKeys } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, pairing: "pair-tag-0001" });
    await push.register(OTHER, { platform: "fcm", token: FCM });
    await push.register("session:hidden", { platform: "apns", token: APNS_2 });
    liveKeys.add(OTHER);
    push.offer({ notification: notification(), seq: 42 }, (key) => key !== "session:hidden");
    await push.flush();
    expect(relay.sends()).toEqual([{
      path: "/v1/installations/self/push/send",
      authorization: `Bearer ${CREDENTIAL}`,
      body: { v: 1, token: APNS, pairing: "pair-tag-0001", collapseId: "openmaus.th_1.42", notification: { kind: "approval", title: "Scout needs approval", botId: "bot_1", botName: "Scout", threadId: "th_1" } },
    }]);
    const raw = JSON.stringify(relay.calls);
    for (const secret of ["PRIVATE", "payroll", "sk-live", "API_KEY"]) expect(raw).not.toContain(secret);
  });

  it("wakes the phone for approvals, questions, sign-ins and finished replies only, as the phone chose", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["question", "sign-in", "done"] });
    for (const [seq, kind] of ["approval", "question", "sign-in", "done", "mention", "routine-failed", "spend", "secret"].entries()) {
      push.offer({ notification: notification({ kind, threadId: `th_${kind}` }), seq }, everyone);
    }
    await push.flush();
    expect(relay.sends().map((call) => (call.body.notification as { kind: string; title: string }).title)).toEqual([
      "Scout has a question", "Scout needs you to sign in to a website", "Scout finished",
    ]);
  });

  it("names the room beside the push but never in the lock screen's title, and leaves a frame alone that is not a notification", async () => {
    const { push, relay } = harness({ room: () => ({ id: "grp_1", name: "Launch\nteam" }) });
    await push.register(PHONE, { platform: "apns", token: APNS });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    push.offer({ notification: { kind: "approval" }, seq: 2 }, everyone);
    push.offer({ notification: "approval", seq: 3 }, everyone);
    push.offer({ notification: notification({ botId: "bad id" }), seq: 4 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => call.body.notification)).toEqual([
      { kind: "approval", title: "Scout needs approval", botId: "bot_1", botName: "Scout", threadId: "th_1", roomId: "grp_1", roomName: "Launch team" },
    ]);
  });

  it("sends one push per kind and conversation in ten seconds, then the next", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    push.offer({ notification: notification(), seq: 2 }, everyone);
    push.offer({ notification: notification({ kind: "question" }), seq: 3 }, everyone);
    await push.flush();
    clock += PUSH_COALESCE_MS;
    push.offer({ notification: notification(), seq: 4 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => call.body.collapseId)).toEqual(["openmaus.th_1.1", "openmaus.th_1.3", "openmaus.th_1.4"]);
  });

  it("stops a looping bot buzzing a pocket: 60 an hour, as the relay allows a phone", async () => {
    expect([PUSH_DEVICE_WINDOW_MAX, PUSH_DEVICE_WINDOW_MS]).toEqual([60, 60 * 60_000]);
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    for (let seq = 0; seq < PUSH_DEVICE_WINDOW_MAX + 5; seq += 1) push.offer({ notification: notification({ threadId: `th_${seq}` }), seq }, everyone);
    await push.flush();
    expect(relay.sends()).toHaveLength(PUSH_DEVICE_WINDOW_MAX);
    await advance(push, PUSH_DEVICE_WINDOW_MS);
    push.offer({ notification: notification({ threadId: "th_later" }), seq: 99 }, everyone);
    await push.flush();
    expect(relay.sends()).toHaveLength(PUSH_DEVICE_WINDOW_MAX + 1);
  });

  it("near the cap, a finished reply gives way so approvals, questions and sign-ins still get through", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    for (let seq = 0; seq < PUSH_DEVICE_WINDOW_MAX; seq += 1) push.offer({ notification: notification({ kind: "done", threadId: `th_${seq}` }), seq }, everyone);
    await push.flush();
    expect(relay.sends()).toHaveLength(PUSH_DEVICE_LOW_MAX);
    const asks = ["approval", "question", "sign-in"] as const;
    for (let seq = 0; seq < PUSH_DEVICE_WINDOW_MAX; seq += 1) push.offer({ notification: notification({ kind: asks[seq % 3], threadId: `ask_${seq}` }), seq: 100 + seq }, everyone);
    await push.flush();
    expect(relay.sends()).toHaveLength(PUSH_DEVICE_WINDOW_MAX);
    expect(relay.sends().slice(PUSH_DEVICE_LOW_MAX).every((call) => (call.body.notification as { kind: string }).kind !== "done")).toBe(true);
  });

  it("a Live Activity change counts against the same hour, at the lower priority", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    for (let index = 0; index < PUSH_DEVICE_LOW_MAX; index += 1) expect(await push.callFor(PHONE, "/v1/installations/self/push/activity", { v: 1 })).toMatchObject({ status: 200 });
    expect(await push.callFor(PHONE, "/v1/installations/self/push/activity", { v: 1 })).toBe("capped");
    push.offer({ notification: notification({ kind: "done" }), seq: 1 }, everyone);
    push.offer({ notification: notification({ kind: "approval", threadId: "th_2" }), seq: 2 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => (call.body.notification as { kind: string }).kind)).toEqual(["approval"]);
  });
});

describe("suggestions and briefs", () => {
  const suggestion = (over: Record<string, unknown> = {}) => notification({ kind: "suggestion", ...over });
  const titles = (relay: ReturnType<typeof fakeRelay>) => relay.sends().map((call) => (call.body.notification as { title: string }).title);
  const tokens = (relay: ReturnType<typeof fakeRelay>) => relay.sends().map((call) => call.body.token);

  it("reach the relay as a finished reply titled from names alone, with nothing else of the alert", async () => {
    const lines: string[] = [];
    const { push, relay } = harness({ log: (line) => lines.push(line) });
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push("unreachable");
    push.offer({ notification: suggestion({ title: "PRIVATE title" }), seq: 1 }, everyone);
    push.offer({ notification: notification({ kind: "brief", title: "PRIVATE title", pushLine: "PRIVATE line" }), seq: 2 }, everyone);
    push.offer({ notification: suggestion({ urgent: "today" }), seq: 3 }, everyone);
    await push.flush();
    const sent = (title: string, seq: number) => ({ v: 1, token: APNS, collapseId: `openmaus.th_1.${seq}`, notification: { kind: "done", title, botId: "bot_1", botName: "Scout", threadId: "th_1" } });
    expect(relay.sends().map((call) => call.body)).toEqual([sent("Scout has a suggestion", 1), sent("Scout has something for you", 2), sent("Scout: due today", 3)]);
    expect(lines).toHaveLength(1);
    for (const secret of ["PRIVATE", "payroll", "sk-live"]) expect(JSON.stringify([relay.calls, lines])).not.toContain(secret);
  });

  it("send a Cloud home's Admin the same body and no new field", async () => {
    const { push, relay } = harness({ access: () => ({ admin: "https://admin.openmausbot.test", machineId: "machine-1", secret: "s".repeat(43) }) });
    await push.register(PHONE, { platform: "apns", token: APNS, suggestions: true });
    push.offer({ notification: suggestion({ urgent: "clash" }), seq: 1 }, everyone);
    await push.flush();
    expect(relay.calls.map((call) => call.body)).toEqual([
      { v: 1, platform: "apns", token: APNS, environment: "production" },
      { v: 1, token: APNS, collapseId: "openmaus.th_1.1", notification: { kind: "done", title: "Scout: two plans clash", botId: "bot_1", botName: "Scout", threadId: "th_1" } },
    ]);
  });

  it("name what is urgent, and read any other word, or one on another kind, as ordinary", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    for (const [seq, frame] of [
      suggestion({ urgent: "today" }), suggestion({ urgent: "tomorrow" }), suggestion({ urgent: "clash" }), suggestion({ urgent: "PRIVATE" }), suggestion({ urgent: true }), notification({ kind: "done", urgent: "today" }),
    ].entries()) push.offer({ notification: { ...frame, threadId: `th_${seq}` }, seq }, everyone);
    await push.flush();
    expect(titles(relay)).toEqual(["Scout: due today", "Scout: due tomorrow", "Scout: two plans clash", "Scout has a suggestion", "Scout has a suggestion", "Scout finished"]);
  });

  it("push an urgent one beside a finished reply in the same chat, whichever came first, waiting or sent", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    const done = (threadId: string) => notification({ kind: "done", threadId });
    push.offer({ notification: done("th_a"), seq: 1 }, everyone);
    await push.flush();
    push.offer({ notification: suggestion({ threadId: "th_a", urgent: "today" }), seq: 2 }, everyone);
    await push.flush();
    push.offer({ notification: suggestion({ threadId: "th_b", urgent: "today" }), seq: 3 }, everyone);
    push.offer({ notification: done("th_b"), seq: 4 }, everyone);
    await push.flush();
    expect(titles(relay)).toEqual(["Scout finished", "Scout: due today", "Scout: due today", "Scout finished"]);
    expect(push.pending()).toBe(0);
  });

  it("push an urgent one right after an ordinary one in the same chat", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    push.offer({ notification: suggestion(), seq: 1 }, everyone);
    await push.flush();
    push.offer({ notification: suggestion({ urgent: "tomorrow" }), seq: 2 }, everyone);
    await push.flush();
    expect(titles(relay)).toEqual(["Scout has a suggestion", "Scout: due tomorrow"]);
  });

  it("near the hour's cap, an ordinary one and a brief give way and an urgent one still goes out", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    for (let seq = 0; seq < PUSH_DEVICE_LOW_MAX; seq += 1) push.offer({ notification: notification({ kind: "done", threadId: `th_${seq}` }), seq }, everyone);
    push.offer({ notification: suggestion({ threadId: "th_s" }), seq: 50 }, everyone);
    push.offer({ notification: notification({ kind: "brief", threadId: "th_b" }), seq: 51 }, everyone);
    push.offer({ notification: suggestion({ threadId: "th_u", urgent: "today" }), seq: 52 }, everyone);
    await push.flush();
    expect(titles(relay).slice(PUSH_DEVICE_LOW_MAX)).toEqual(["Scout: due today"]);
    expect(push.pending()).toBe(0);
  });

  it("are the phone's own switch: suggestions off keeps finished replies and briefs", async () => {
    const { push, relay } = harness();
    expect((await push.register(PHONE, { platform: "apns", token: APNS, suggestions: false })).device?.suggestions).toBe(false);
    push.offer({ notification: suggestion(), seq: 1 }, everyone);
    push.offer({ notification: suggestion({ urgent: "today" }), seq: 2 }, everyone);
    push.offer({ notification: notification({ kind: "done" }), seq: 3 }, everyone);
    push.offer({ notification: notification({ kind: "brief" }), seq: 4 }, everyone);
    await push.flush();
    expect(titles(relay)).toEqual(["Scout finished", "Scout has something for you"]);
  });

  it("without finished replies, only an urgent one reaches a phone, and only one that sent suggestions: true itself", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["approval"] });
    await push.register(OTHER, { platform: "fcm", token: FCM, kinds: ["approval"], suggestions: true });
    await push.register("session:off", { platform: "apns", token: APNS_2, kinds: ["approval"], suggestions: false });
    expect([PHONE, OTHER, "session:off"].map((key) => push.answer(key).device?.suggestions)).toEqual([true, true, false]);
    // What each phone sent is kept across a restart: absent is not the same as true.
    const restarted = harness();
    for (const [seq, frame] of [suggestion(), notification({ kind: "brief" }), suggestion({ urgent: "today" })].entries()) restarted.push.offer({ notification: frame, seq }, everyone);
    await restarted.push.flush();
    expect(tokens(restarted.relay)).toEqual([FCM]);
    expect(titles(restarted.relay)).toEqual(["Scout: due today"]);
    expect(relay.sends()).toEqual([]);
  });

  it("never come from a bot muted on that phone, urgent or not", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, mutedBots: ["bot_1"], suggestions: true });
    push.offer({ notification: suggestion(), seq: 1 }, everyone);
    push.offer({ notification: suggestion({ urgent: "today" }), seq: 2 }, everyone);
    await push.flush();
    expect(relay.sends()).toEqual([]);
  });

  it("waiting for a retry are dropped once the phone turns suggestions off, and the finished reply beside them is not", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push("unreachable", "unreachable", "unreachable");
    push.offer({ notification: notification({ kind: "done" }), seq: 1 }, everyone);
    push.offer({ notification: suggestion(), seq: 2 }, everyone);
    push.offer({ notification: suggestion({ urgent: "today" }), seq: 3 }, everyone);
    await push.flush();
    expect(push.pending()).toBe(3);
    await push.register(PHONE, { platform: "apns", token: APNS, suggestions: false });
    expect(push.pending()).toBe(1);
    await advance(push, PUSH_RETRY_MS[0]);
    expect(titles(relay).slice(3)).toEqual(["Scout finished"]);
  });
});

describe("what a bot watches", () => {
  const watch = (over: Record<string, unknown> = {}) => notification({ kind: "watch", title: "PRIVATE title", ...over });
  const titles = (relay: ReturnType<typeof fakeRelay>) => relay.sends().map((call) => (call.body.notification as { title: string }).title);
  const NEWS = "Scout has news for you";

  it("a phone app that does not know the kind gets it as a finished reply, titled from names alone", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    push.offer({ notification: watch({ id: "0b0e7f0a-7d0e-4c39-9b0a-2f6f3c1d5a11" }), seq: 1 }, everyone);
    push.offer({ notification: watch({ urgent: true }), seq: 2 }, everyone);
    await push.flush();
    const sent = (seq: number) => ({ v: 1, token: APNS, collapseId: `openmaus.th_1.${seq}`, notification: { kind: "done", title: NEWS, botId: "bot_1", botName: "Scout", threadId: "th_1" } });
    expect(relay.sends().map((call) => call.body)).toEqual([sent(1), sent(2)]);
    expect(relay.sends().map((call) => call.preview)).toEqual([undefined, undefined]);
    for (const secret of ["PRIVATE", "payroll", "sk-live"]) expect(JSON.stringify(relay.calls)).not.toContain(secret);
  });

  it("a phone with suggestions off still gets a watch alert, and one with watch off its suggestions", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, suggestions: false });
    await push.register(OTHER, { platform: "fcm", token: FCM, watch: false });
    push.offer({ notification: watch({ threadId: "th_w" }), seq: 1 }, everyone);
    push.offer({ notification: watch({ threadId: "th_u", urgent: true }), seq: 2 }, everyone);
    push.offer({ notification: notification({ kind: "suggestion", urgent: "today" }), seq: 3 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => [call.body.token, (call.body.notification as { title: string }).title])).toEqual([[APNS, NEWS], [APNS, NEWS], [FCM, "Scout: due today"]]);
  });

  it("a phone with watch off gets none, and keeps its finished replies and briefs", async () => {
    const { push, relay } = harness();
    expect((await push.register(PHONE, { platform: "apns", token: APNS, watch: false })).device?.watch).toBe(false);
    for (const [seq, frame] of [watch(), watch({ urgent: true }), notification({ kind: "done" }), notification({ kind: "brief" })].entries()) push.offer({ notification: frame, seq }, everyone);
    await push.flush();
    expect(titles(relay)).toEqual(["Scout finished", "Scout has something for you"]);
  });

  it("without finished replies, only an urgent one reaches a phone, and only one that sent watch: true itself", async () => {
    const { push } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, kinds: ["approval"], suggestions: true });
    await push.register(OTHER, { platform: "fcm", token: FCM, kinds: ["approval"], watch: true });
    await push.register("session:off", { platform: "apns", token: APNS_2, kinds: ["approval"], watch: false });
    expect([PHONE, OTHER, "session:off"].map((key) => push.answer(key).device?.watch)).toEqual([true, true, false]);
    const restarted = harness();
    for (const [seq, frame] of [watch(), watch({ threadId: "th_2", urgent: true }), watch({ threadId: "th_3", urgent: "today" }), notification({ kind: "suggestion", urgent: "today" })].entries()) restarted.push.offer({ notification: frame, seq }, everyone);
    await restarted.push.flush();
    expect(restarted.relay.sends().map((call) => [call.body.token, call.body.collapseId])).toEqual([[FCM, "openmaus.th_2.1"], [APNS, "openmaus.th_1.3"]]);
  });

  it("a muted bot stays muted on that phone, urgent or not", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, mutedBots: ["bot_1"], watch: true });
    for (const [seq, frame] of [watch(), watch({ urgent: true })].entries()) push.offer({ notification: frame, seq }, everyone);
    await push.flush();
    expect(relay.sends()).toEqual([]);
  });

  it("an urgent one neither replaces nor holds back an urgent suggestion in the same chat", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    const suggestion = (threadId: string) => notification({ kind: "suggestion", threadId, urgent: "today" });
    push.offer({ notification: suggestion("th_1"), seq: 1 }, everyone);
    push.offer({ notification: watch({ urgent: true }), seq: 2 }, everyone);
    await push.flush();
    push.offer({ notification: watch({ threadId: "th_2", urgent: true }), seq: 3 }, everyone);
    await push.flush();
    push.offer({ notification: suggestion("th_2"), seq: 4 }, everyone);
    await push.flush();
    expect(titles(relay)).toEqual(["Scout: due today", NEWS, NEWS, "Scout: due today"]);
  });

  it("says what it is about only to a phone that registered watch: true, and nothing to one that said no", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, watch: true });
    await push.register(OTHER, { platform: "fcm", token: FCM });
    await push.register("session:off", { platform: "apns", token: APNS_2, watch: false });
    push.offer({ notification: watch({ urgent: true, pushLine: "Priya replied about the video" }), seq: 1 }, everyone);
    push.offer({ notification: watch({ threadId: "th_2", pushLine: "New in your Gmail" }), seq: 2 }, everyone);
    await push.flush();
    const sent = (token: string, title: string, seq: number) => ({ v: 1, token, collapseId: `openmaus.th_${seq}.${seq}`, notification: { kind: "done", title, botId: "bot_1", botName: "Scout", threadId: `th_${seq}` } });
    expect(relay.sends().map((call) => call.body)).toEqual([
      sent(APNS, "Scout: Priya replied about the video", 1), sent(FCM, NEWS, 1), sent(APNS, "Scout: New in your Gmail", 2), sent(FCM, NEWS, 2),
    ]);
    expect(relay.sends().map((call) => call.preview)).toEqual([undefined, undefined, undefined, undefined]);
    for (const secret of ["PRIVATE", "payroll", "sk-live"]) expect(JSON.stringify(relay.calls)).not.toContain(secret);
  });

  it("keeps its line to one readable, clipped line, and falls back to the usual words", () => {
    const title = (pushLine: string, urgent?: true) => phonePushNotification(watch({ pushLine, urgent }) as Parameters<typeof phonePushNotification>[0])?.title;
    expect(title(" Priya\u0000replied\r\nabout\u2028the video\t")).toBe("Scout: Priya replied about the video");
    expect(title("x".repeat(500), true)).toBe(`Scout: ${"x".repeat(100)}`);
    for (const nothing of ["", "   ", "\n\t", "\u200B\u200D"]) expect(title(nothing, true), JSON.stringify(nothing)).toBe(NEWS);
    for (const kind of ["suggestion", "brief"]) expect(phonePushNotification(notification({ kind, pushLine: "PRIVATE line" }))?.title).not.toContain("PRIVATE");
  });

  it("goes by the phone's switch as it is when the push leaves, not when it was queued", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS, watch: true });
    relay.answers.push("unreachable");
    push.offer({ notification: watch({ pushLine: "Priya replied about the video" }), seq: 1 }, everyone);
    await push.flush();
    await push.register(PHONE, { platform: "apns", token: APNS });
    await advance(push, PUSH_RETRY_MS[0]);
    expect(titles(relay)).toEqual(["Scout: Priya replied about the video", NEWS]);
  });

  it("goes to a connected phone as a finished reply until its app registers the field, on or off", async () => {
    const { push } = harness();
    const frame = { kind: "notify", notification: watch({ body: "Dana answered", pushLine: "Dana answered", urgent: true, id: "n1" }) };
    const { urgent: _urgent, pushLine: _pushLine, ...plain } = frame.notification as Record<string, unknown>;
    const asDone = { kind: "notify", notification: { ...plain, kind: "done" } };
    expect(push.frameFor(PHONE, frame)).toEqual(asDone);
    await push.register(PHONE, { platform: "apns", token: APNS, suggestions: true });
    expect(push.frameFor(PHONE, frame)).toEqual(asDone);
    for (const value of [true, false]) {
      await push.register(PHONE, { platform: "apns", token: APNS, watch: value });
      expect(push.frameFor(PHONE, frame)).toBe(frame);
    }
    expect(push.frameFor(OTHER, frame)).toEqual(asDone);
    expect(push.frameFor(undefined, frame)).toBe(frame);
    for (const other of [{ kind: "notify", notification: notification({ kind: "suggestion", urgent: "today" }) }, { kind: "bot", notification: { kind: "watch" } }]) expect(push.frameFor(OTHER, other)).toBe(other);
    expect(push.frameFor(OTHER, null)).toBeNull();
  });

  it("near the hour's cap a roundup gives way and an urgent one still goes out", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    for (let seq = 0; seq < PUSH_DEVICE_LOW_MAX; seq += 1) push.offer({ notification: notification({ kind: "done", threadId: `th_${seq}` }), seq }, everyone);
    push.offer({ notification: watch({ threadId: "th_r" }), seq: 50 }, everyone);
    push.offer({ notification: watch({ threadId: "th_u", urgent: true }), seq: 51 }, everyone);
    await push.flush();
    expect(relay.sends().slice(PUSH_DEVICE_LOW_MAX).map((call) => call.body.collapseId)).toEqual(["openmaus.th_u.51"]);
  });
});

describe("the outbox", () => {
  it("retries a push the relay could not take, newest content winning, and gives up after the last wait", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push("unreachable", { status: 502, error: "push_failed" }, { status: 503 }, "unreachable");
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    expect(push.pending()).toBe(1);
    push.offer({ notification: notification(), seq: 2 }, everyone);
    await push.flush();
    for (const wait of PUSH_RETRY_MS) await advance(push, wait);
    expect(relay.sends().map((call) => call.body.collapseId)).toEqual(["openmaus.th_1.1", "openmaus.th_1.2", "openmaus.th_1.2", "openmaus.th_1.2"]);
    expect(push.pending()).toBe(0);
  });

  it("drops a waiting push once the phone connects, or once it is too old to matter", async () => {
    const { push, relay, liveKeys } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    await push.register(OTHER, { platform: "apns", token: APNS_2 });
    relay.answers.push("unreachable", "unreachable");
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    liveKeys.add(PHONE);
    clock += PUSH_MAX_AGE_MS - PUSH_RETRY_MS[0] + 1;
    await advance(push, PUSH_RETRY_MS[0]);
    expect(relay.sends()).toHaveLength(2);
    expect(push.pending()).toBe(0);
  });

  it("registers again and retries once when the relay has lost the token", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "fcm", token: FCM });
    relay.answers.push({ status: 404, error: "push_device_unknown" });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    expect(relay.calls.slice(1).map((call) => call.path.split("/").at(-1))).toEqual(["send", "register", "send"]);
    expect(relay.calls[2]!.body).toEqual({ v: 1, platform: "fcm", token: FCM });
  });

  it("drops a token the provider calls dead", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push({ status: 410, error: "push_device_unregistered" });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    expect(push.answer(PHONE).device).toBeNull();
    expect(JSON.parse(readFileSync(join(dataDir, PHONE_PUSH_FILE), "utf8")).devices).toEqual([]);
  });

  it("leaves the relay alone for an hour when it cannot push at all, and honours Retry-After", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    relay.answers.push({ status: 503, error: "push_unavailable" });
    push.offer({ notification: notification(), seq: 1 }, everyone);
    await push.flush();
    push.offer({ notification: notification({ threadId: "th_2" }), seq: 2 }, everyone);
    await advance(push, RELAY_UNAVAILABLE_PAUSE_MS - 1);
    expect(relay.sends()).toHaveLength(1);
    await advance(push, 1);
    expect(relay.sends()).toHaveLength(1);
  });

  it("over a limit, leaves only that phone alone for the relay's wait, and keeps every other phone's pushes", async () => {
    const { push, relay } = harness();
    await push.register(PHONE, { platform: "apns", token: APNS });
    await push.register(OTHER, { platform: "fcm", token: FCM });
    relay.answers.push({ status: 429, error: "rate_limited", retryAfter: 120 });
    // The first send (PHONE's) is refused; OTHER's, waiting behind it, still goes.
    push.offer({ notification: notification({ threadId: "th_3" }), seq: 3 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => call.body.token)).toEqual([APNS, FCM]);
    push.offer({ notification: notification({ threadId: "th_4" }), seq: 4 }, everyone);
    await push.flush();
    expect(relay.sends().map((call) => call.body.token)).toEqual([APNS, FCM, FCM]);
    expect(push.pending()).toBe(0);
    await advance(push, 120_000);
    push.offer({ notification: notification({ threadId: "th_5" }), seq: 5 }, everyone);
    await push.flush();
    expect(relay.sends().slice(3).map((call) => [call.body.token, call.body.collapseId])).toEqual([[APNS, "openmaus.th_5.5"], [FCM, "openmaus.th_5.5"]]);
  });

  it("never throws into the server", async () => {
    const { push } = harness({ live: () => { throw new Error("boom"); } });
    await push.register(PHONE, { platform: "apns", token: APNS });
    expect(() => push.offer({ notification: notification(), seq: 1 }, everyone)).not.toThrow();
  });
});

describe("the push's identifier and title", () => {
  it("is the stream notification's own identifier when it fits APNs' 64 bytes", () => {
    expect(phonePushCollapseId("th_1", 9)).toBe("openmaus.th_1.9");
    expect(phonePushCollapseId("t".repeat(60), 9)).toBeUndefined();
    expect(phonePushCollapseId("th_1", -1)).toBeUndefined();
  });

  it("is built from names alone, clipped, never from the notification's text", () => {
    expect(phonePushNotification({ kind: "done", botId: "b", botName: `  ${"N".repeat(100)}\u0007`, threadId: "t" })?.botName).toHaveLength(80);
    expect(phonePushNotification({ kind: "mention", botId: "b", botName: "Scout", threadId: "t" })).toBeNull();
  });
});

describe("where the relay credential comes from", () => {
  const tunnelFile = () => join(dataDir, "tunnel-account.json");

  it("prefers the desktop app's message, including its 'none'", () => {
    writeFileSync(tunnelFile(), JSON.stringify({ companionInstallationCredential: CREDENTIAL }));
    const source = new PhonePushAccessSource({ env: { OMB_PUSH_CREDENTIAL: CREDENTIAL }, tunnelFile: tunnelFile(), defaultControlPlane: "https://accounts.openmausbot.com" });
    expect(source.receive({ type: "something-else" })).toBe(false);
    expect(source.receive({ type: PHONE_PUSH_DESKTOP_MESSAGE, access: { controlPlane: "https://accounts.openmausbot.com/", credential: CREDENTIAL } })).toBe(true);
    expect(source.current()).toEqual({ controlPlane: "https://accounts.openmausbot.com", credential: CREDENTIAL });
    source.receive({ type: PHONE_PUSH_DESKTOP_MESSAGE, access: null });
    expect(source.current()).toBeNull();
    source.receive({ type: PHONE_PUSH_DESKTOP_MESSAGE, access: { controlPlane: "http://evil.example", credential: CREDENTIAL } });
    expect(source.current()).toBeNull();
  });

  it("then OMB_PUSH_CREDENTIAL, a fleet's credential, then `openmausbot login`'s file", () => {
    const at = (env: NodeJS.ProcessEnv) => new PhonePushAccessSource({ env, tunnelFile: tunnelFile(), defaultControlPlane: "https://accounts.openmausbot.com" }).current();
    expect(at({})).toBeNull();
    writeFileSync(tunnelFile(), JSON.stringify({ companionInstallationCredential: CREDENTIAL }));
    expect(at({})).toEqual({ controlPlane: "https://accounts.openmausbot.com", credential: CREDENTIAL });
    expect(at({ OMB_PUSH_CREDENTIAL: "not-a-credential" })).toBeNull();
    expect(at({ OMB_INSTALLATION_CREDENTIAL: CREDENTIAL, OMB_CONTROL_PLANE_URL: "http://127.0.0.1:8787" })).toEqual({ controlPlane: "http://127.0.0.1:8787", credential: CREDENTIAL });
  });
});

it("marks only confirmed direct replies for a paired iPhone", async () => {
  const { push, relay } = harness({ room: n => n.threadId === "room" ? { id: "grp", name: "" } : undefined });
  await push.register(PHONE, { platform: "apns", token: APNS, pairing: "pair-tag-0001" });
  await push.register(OTHER, { platform: "fcm", token: FCM, pairing: "pair-tag-0002" });
  for (const [seq, threadId] of ["direct", "notice", "room", "scheduled", "group"].entries()) {
    const item = notification({ kind: "done", id: crypto.randomUUID(), threadId,
      routine: threadId === "scheduled", groupId: threadId === "group" ? "grp" : undefined });
    push.offer({ notification: item, seq: seq + 1, directReply: threadId !== "notice" }, everyone);
    await push.flush();
  }
  expect(relay.sends().filter(call => call.direct === "1").map(call => call.body.pairing)).toEqual(["pair-tag-0001"]);
  expect(relay.sends().find(call => call.direct)?.body.notification).toMatchObject({ threadId: "direct" });
});

it("identifies an ordinary completed iPhone reply without relaying text", async () => {
  const { push, relay } = harness();
  const id = "499ef901-cdb0-432a-b032-8db07899d321";
  await push.register(PHONE, { platform: "apns", token: APNS, pairing: "pair-tag-0001" });
  await push.register(OTHER, { platform: "fcm", token: FCM, pairing: "pair-tag-0002" });
  push.offer({ notification: notification({ kind: "done", id }), seq: 10 }, everyone);
  await push.flush();
  expect(relay.sends().map(call => call.body.collapseId)).toEqual(["openmaus.th_1.10", "openmaus.th_1.10"]);
  expect(relay.sends().map(call => call.preview)).toEqual([id, undefined]);
  expect(JSON.stringify(relay.sends())).not.toContain("PRIVATE");
});

it("keeps the reply preview id when a paired iPhone must register again", async () => {
  const { push, relay } = harness();
  const id = "499ef901-cdb0-432a-b032-8db07899d321";
  await push.register(PHONE, { platform: "apns", token: APNS, pairing: "pair-tag-0001" });
  await push.register(OTHER, { platform: "apns", token: APNS_2 });
  relay.answers.push({ status: 404, error: "push_device_unknown" });
  push.offer({ notification: notification({ kind: "done", id }), seq: 1 }, everyone);
  await push.flush();
  expect(relay.sends().map(call => [call.body.token, call.preview])).toEqual([
    [APNS, id], [APNS, id], [APNS_2, undefined],
  ]);
});

it.each([undefined, "pair-tag-0002"])("does not transfer direct reply eligibility during relay recovery to %s", async (pairing) => {
  const relay = fakeRelay();
  const id = "499ef901-cdb0-432a-b032-8db07899d321";
  let updated = false;
  const { push } = harness({
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const answer = await relay.fetchImpl(input, init);
      if (!updated && String(input).endsWith("/register") && relay.sends().length === 1) {
        updated = true;
        await push.register(PHONE, { platform: "apns", token: APNS, ...(pairing ? { pairing } : {}) });
      }
      return answer;
    }) as typeof fetch,
  });
  await push.register(PHONE, { platform: "apns", token: APNS, pairing: "pair-tag-0001" });
  relay.answers.push({ status: 404, error: PUSH_RELAY_ERRORS.unknownDevice });
  push.offer({ notification: notification({ kind: "done", id }), seq: 1, directReply: true }, everyone);
  await push.flush();
  expect(relay.sends().map(call => [call.body.pairing, call.preview, call.direct])).toEqual([
    ["pair-tag-0001", id, "1"], [pairing, pairing ? id : undefined, undefined],
  ]);
});

it("uses the latest reply preview when a newer reply replaces a queued retry", async () => {
  const { push, relay } = harness();
  const first = "499ef901-cdb0-432a-b032-8db07899d321";
  const latest = "7eaea276-d791-4908-8951-e85918948351";
  await push.register(PHONE, { platform: "apns", token: APNS, pairing: "pair-tag-0001" });
  relay.answers.push("unreachable");
  push.offer({ notification: notification({ kind: "done", id: first }), seq: 1 }, everyone);
  await push.flush();
  expect(push.pending()).toBe(1);
  push.offer({ notification: notification({ kind: "done", id: latest }), seq: 2 }, everyone);
  await push.flush();
  await advance(push, PUSH_RETRY_MS[0]);
  expect(relay.sends().map(call => [call.body.collapseId, call.preview])).toEqual([
    ["openmaus.th_1.1", first], ["openmaus.th_1.2", latest],
  ]);
});

it.each(["token", "kind", "live"] as const)("rechecks %s changes during relay recovery", async (change) => {
  const relay = fakeRelay();
  const liveKeys = new Set<string>();
  let updated = false;
  const { push } = harness({
    liveKeys,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const answer = await relay.fetchImpl(input, init);
      if (!updated && String(input).endsWith("/register") && relay.sends().length === 1) {
        updated = true;
        if (change === "live") liveKeys.add(PHONE);
        else if (change === "kind") await push.register(PHONE, { platform: "apns", token: APNS, kinds: [] });
        else await push.register(PHONE, { platform: "apns", token: APNS_2 });
      }
      return answer;
    }) as typeof fetch,
  });
  await push.register(PHONE, { platform: "apns", token: APNS });
  relay.answers.push({ status: 404, error: PUSH_RELAY_ERRORS.unknownDevice });
  push.offer({ notification: notification({ kind: "done" }), seq: 1 }, everyone);
  await push.flush();
  expect(updated).toBe(true);
  expect(relay.sends().map(call => call.body.token)).toEqual([APNS]);
  await advance(push, PUSH_RETRY_MS[0]);
  expect(relay.sends().map(call => call.body.token)).toEqual(change === "token" ? [APNS, APNS_2] : [APNS]);
});

it("drops a queued retry when the phone disables that kind", async () => {
  const { push, relay } = harness();
  await push.register(PHONE, { platform: "apns", token: APNS });
  relay.answers.push("unreachable");
  push.offer({ notification: notification({ kind: "done" }), seq: 1 }, everyone);
  await push.flush();
  expect(push.pending()).toBe(1);
  await push.register(PHONE, { platform: "apns", token: APNS, kinds: [] });
  await advance(push, PUSH_RETRY_MS[0]);
  expect(relay.sends()).toHaveLength(1);
});

it.each([true, false])("ties a direct reply retry to the original registration (removed: %s)", async (removed) => {
  const relay = fakeRelay();
  const registration = { platform: "apns", token: APNS, pairing: "pair-tag-0001" } as const;
  const { push } = harness({
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const answer = await relay.fetchImpl(input, init);
      if (String(input).endsWith("/send") && answer.status === 503) {
        if (removed) await push.remove(PHONE);
        await push.register(PHONE, registration);
      }
      return answer;
    }) as typeof fetch,
  });
  await push.register(PHONE, registration);
  relay.answers.push({ status: 503 });
  const id = "499ef901-cdb0-432a-b032-8db07899d321";
  push.offer({ notification: notification({ kind: "done", id }), seq: 1, directReply: true }, everyone);
  await push.flush();
  await advance(push, PUSH_RETRY_MS[0]);
  // An unpaired phone's push is not tried again, even when the phone is back by then.
  expect(relay.sends().map(call => call.direct)).toEqual(removed ? ["1"] : ["1", "1"]);
});
