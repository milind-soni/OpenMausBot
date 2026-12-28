import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { activityRegistrationSchema, cardChoices, FALLBACK_VISUAL, PhoneActivity, START_WAIT_MS, type PhoneAsk } from "./phone-activity.ts";
import { PhonePush, PUSH_DEVICE_LOW_MAX } from "./phone-push.ts";

const CREDENTIAL = `omb_install_${"a".repeat(22)}.${"b".repeat(43)}`;
const START = "5a".repeat(40);
const ACT = "ac".repeat(40);
const ACT_2 = "ad".repeat(40);
const FCM = `fcmInstance_1:APA91b${"x".repeat(140)}`;
const IPHONE = "session:iphone";
const ANDROID = "companion:android";
const VISUAL = { color: "#7C5CFF", gradient: ["#B9A9FF", "#7C5CFF", "#48369A"], body: "round" };
const HEADLINES = { needsYou: "{name} needs you", working: "{name} is working" };

interface Call { path: string; body: Record<string, unknown> }

const waits = (id: string, extra: Partial<PhoneAsk> = {}): PhoneAsk => ({ id, kind: "other", threadId: "th_ask", at: 1_000_000, ...extra });
const asks = (requestId: string, options: string[], extra: Partial<PhoneAsk> = {}): PhoneAsk =>
  waits(requestId, { kind: "question", choices: cardChoices(extra.threadId ?? "th_ask", { requestId, options }), ...extra });

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-phone-activity-"));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function harness(options: { enabled?: boolean; available?: boolean; live?: Set<string>; sees?: (key: string, botId: string, threadId?: string) => boolean; answers?: Array<{ status: number; error?: string }> } = {}) {
  const calls: Call[] = [];
  const answers = [...(options.answers ?? [])];
  let clock = 1_000_000;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    const answer = path.endsWith("/activity") ? answers.shift() : undefined;
    const status = answer?.status ?? (path.endsWith("/unregister") ? 204 : path.endsWith("/register") ? 200 : 202);
    return new Response(answer?.error ? JSON.stringify({ error: answer.error }) : status === 204 ? null : "{}", { status });
  }) as typeof fetch;
  const live = options.live ?? new Set<string>();
  const push = new PhonePush({
    dataDir,
    access: () => ({ controlPlane: "https://accounts.openmausbot.test", credential: CREDENTIAL }),
    enabled: () => options.enabled ?? true,
    live: (key) => live.has(key),
    room: () => undefined,
    fetchImpl,
    now: () => clock,
    log: () => {},
  });
  const open = new Map<string, PhoneAsk>();
  const bots = new Map<string, { name: string; busy: boolean; threadId: string }>([["bot_1", { name: "Scout", busy: false, threadId: "th_1" }], ["bot_2", { name: "PostHog", busy: false, threadId: "th_2" }]]);
  const activity = new PhoneActivity({
    dataDir, push, ask: (botId) => open.get(botId), botIds: () => [...bots.keys()], sees: options.sees ?? (() => true),
    bot: (botId) => bots.get(botId), botOfThread: (threadId) => (threadId === "th_2" ? "bot_2" : threadId.startsWith("th_") ? "bot_1" : undefined),
    now: () => clock, log: () => {}, timers: { set: () => ({}), clear: () => {} },
    ...(options.available === undefined ? {} : { available: () => options.available! }),
  });
  const activityCalls = () => calls.filter((call) => call.path.endsWith("/push/activity")).map((call) => call.body);
  const change = (to: { bot?: string; busy?: boolean; ask?: PhoneAsk | null; name?: string }) => {
    const botId = to.bot ?? "bot_1";
    const bot = bots.get(botId)!;
    bots.set(botId, { ...bot, ...(to.busy === undefined ? {} : { busy: to.busy }), ...(to.name ? { name: to.name } : {}) });
    if (to.ask) open.set(botId, to.ask);
    else if (to.ask === null) open.delete(botId);
  };
  /** The bot works, waits or stops, a frame says so, and its frames settle. */
  const step = async (to: Parameters<typeof change>[0], payload: Record<string, unknown> = { kind: "bot", bot: { id: to.bot ?? "bot_1" } }) => {
    change(to);
    activity.offer(payload);
    await activity.flushNow();
  };
  return { push, activity, calls, activityCalls, live, change, step, remove: (botId: string) => bots.delete(botId), tick: (ms: number) => { clock += ms; } };
}

const registration = (extra: Record<string, unknown> = {}) => activityRegistrationSchema.parse({ scheme: "openmausbot", headlines: HEADLINES, ...extra });
const notify = (kind: string) => ({ kind: "notify", notification: { kind, botId: "bot_1", botName: "Scout", threadId: "th_ask", title: "Scout needs approval", body: "PRIVATE run cat ~/payroll.csv" } });
const runtime = (type: string) => ({ kind: "runtime", event: { type, threadId: "th_1", eventId: "e1", provider: "claudeAgent", createdAt: "" } });
const everyone = () => true;
const STATUSES = { working: "Working", needsYou: { approval: "Needs your approval", question: "Has a question", signIn: "Needs you to sign in", other: "Needs you" } };

describe("registering a phone's activities", () => {
  it("keeps nothing while phone push is off", async () => {
    const { activity, calls, step } = harness({ enabled: false });
    expect(await activity.register(IPHONE, registration({ startToken: START }))).toBe("off");
    expect(activity.registration(IPHONE)).toBeNull();
    await step({ busy: true });
    expect(calls).toEqual([]);
  });

  it("is not offered where a bot's state is everyone's (a Team Cloud): keeps nothing, registers nothing, pushes nothing", async () => {
    const { activity, calls, step } = harness({ available: false, live: new Set() });
    expect(await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_1", token: ACT }] }))).toBe("off");
    expect(activity.registration(IPHONE)).toBeNull();
    await step({ ask: waits("w1") }, notify("approval"));
    await step({ busy: true }, runtime("turn.started"));
    await step({ busy: false, ask: null }, runtime("turn.completed"));
    expect(calls).toEqual([]);
  });

  it("registers the push-to-start and activity tokens with their purpose, never echoes them, and drops replaced ones", async () => {
    const { activity, calls } = harness();
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_1", token: ACT }], visuals: { bot_1: VISUAL } }));
    expect(calls.map((call) => call.body)).toEqual([
      { v: 1, platform: "apns", purpose: "activity-start", token: START, environment: "production" },
      { v: 1, platform: "apns", purpose: "activity", token: ACT, environment: "production" },
    ]);
    expect(activity.registration(IPHONE)).toEqual({ scheme: "openmausbot", headlines: HEADLINES, ongoing: false, kinds: ["needsYou", "working"], activities: ["bot_1"], canStart: true, answers: false });
    expect(JSON.stringify(activity.registration(IPHONE))).not.toContain(ACT);
    await activity.register(IPHONE, registration({ startToken: START }));
    expect(calls.at(-1)).toEqual({ path: "/v1/installations/self/push/unregister", body: { v: 1, platform: "apns", token: ACT } });
  });

  it("takes only its own words with a place for the name, and well-formed tokens and colours", () => {
    for (const bad of [
      { headlines: { needsYou: "needs you", working: "{name} is working" } },
      { headlines: { needsYou: "{name}\nneeds you", working: "{name} is working" } },
      { startToken: FCM },
      { visuals: { bot_1: { ...VISUAL, color: "purple" } } },
      { scheme: "https" },
      { activities: Array.from({ length: 11 }, (_, index) => ({ botId: `b${index}`, token: ACT })) },
      { line: "text" },
    ]) expect(activityRegistrationSchema.safeParse({ scheme: "openmausbot", headlines: HEADLINES, ...bad }).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("pushing a bot's activity while the app is closed", () => {
  it("updates a running activity as the bot starts and stops working, once per change, then forgets its token", async () => {
    const { activity, activityCalls, calls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], visuals: { bot_1: VISUAL } }));
    await step({ busy: true }, runtime("turn.started"));
    await step({}, runtime("turn.started"));
    await step({ busy: false }, runtime("turn.completed"));
    expect(activityCalls()).toEqual([
      { v: 1, token: ACT, event: "update", activity: { botId: "bot_1", botName: "Scout", kind: "working", headline: "Scout is working", since: 1_000_000, link: "openmausbot://chat/th_1", ...VISUAL } },
      { v: 1, token: ACT, event: "end", activity: { botId: "bot_1", botName: "Scout", kind: "working", headline: "Scout is working", since: 1_000_000, link: "openmausbot://chat/th_1", ...VISUAL } },
    ]);
    expect(calls.at(-1)).toMatchObject({ path: "/v1/installations/self/push/unregister", body: { token: ACT } });
    expect(activity.registration(IPHONE)?.activities).toEqual([]);
  });

  it("rings when a bot starts needing the person, and starts an activity remotely only then", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START }));
    await step({ busy: true });
    await step({ ask: waits("w1", { kind: "approval" }) }, notify("approval"));
    await step({}, notify("done"));
    expect(activityCalls()).toEqual([
      { v: 1, token: START, event: "start", alert: true, activity: { botId: "bot_1", botName: "Scout", kind: "needsYou", headline: "Scout needs you", since: 1_000_000, link: "openmausbot://chat/th_ask", ...FALLBACK_VISUAL } },
    ]);
    expect(JSON.stringify(activityCalls())).not.toContain("payroll");
  });

  it("drives Android's ongoing notification through the phone's FCM token", async () => {
    const { push, activity, activityCalls, step } = harness();
    await push.register(ANDROID, { platform: "fcm", token: FCM });
    await activity.register(ANDROID, registration({ ongoing: true }));
    await step({ busy: true });
    await step({ ask: waits("w1") }, runtime("request.opened"));
    await step({ ask: null, busy: false }, runtime("turn.completed"));
    expect(activityCalls().map((body) => [body.token === FCM, body.event, (body.activity as { kind: string }).kind, body.alert ?? false])).toEqual([
      [true, "update", "working", false],
      [true, "update", "needsYou", false],
      [true, "end", "needsYou", false],
    ]);
  });

  it("leaves a connected phone to its own app, and a phone that may not see the bot alone", async () => {
    let shownTo = false;
    const { activity, activityCalls, live, step } = harness({ sees: () => shownTo });
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    live.add(IPHONE);
    await step({ busy: true });
    live.delete(IPHONE);
    await step({});
    expect(activityCalls()).toEqual([]);
    shownTo = true;
    await step({});
    expect(activityCalls()).toHaveLength(1);
    await step({}, { kind: "runtime", event: { type: "content.delta", threadId: "th_1" } });
    await step({}, { kind: "message", threadId: "th_1" });
    expect(activityCalls()).toHaveLength(1);
  });

  it("honours the kinds the phone asked for", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ kinds: ["needsYou"], activities: [{ botId: "bot_1", token: ACT }] }));
    await step({ busy: true });
    await step({ busy: true }, runtime("turn.started"));
    // Never an update for a kind the phone did not ask for; only the one end for what its app may have drawn.
    expect(activityCalls().map((body) => body.event)).toEqual(["end"]);
  });

  it("counts its pushes against the phone's hourly cap, at the lower priority, leaving the rest for its alerts", async () => {
    const { push, activity, activityCalls, calls, step } = harness();
    await push.register(ANDROID, { platform: "fcm", token: FCM });
    await activity.register(ANDROID, registration({ ongoing: true }));
    for (let change = 0; change < PUSH_DEVICE_LOW_MAX + 5; change += 1) await step({ busy: change % 2 === 0 }, runtime(change % 2 === 0 ? "turn.started" : "turn.completed"));
    expect(activityCalls()).toHaveLength(PUSH_DEVICE_LOW_MAX);
    // An approval still reaches the phone.
    push.offer({ notification: { kind: "approval", botId: "bot_1", botName: "Scout", threadId: "th_1" }, seq: 1 }, everyone);
    await push.flush();
    expect(calls.filter((call) => call.path.endsWith("/push/send"))).toHaveLength(1);
  });

  it("drops an activity token the provider calls dead", async () => {
    const { activity, step } = harness({ answers: [{ status: 410, error: "push_device_unregistered" }] });
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    await step({ busy: true });
    expect(activity.registration(IPHONE)?.activities).toEqual([]);
  });

  it("forgets a phone and its tokens when it is unpaired", async () => {
    const { activity, calls } = harness();
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_1", token: ACT }] }));
    await activity.remove(IPHONE);
    expect(calls.filter((call) => call.path.endsWith("/unregister")).map((call) => call.body.token)).toEqual([START, ACT]);
    expect(activity.registration(IPHONE)).toBeNull();
  });

  it("never throws into the server", () => {
    const { activity } = harness();
    expect(() => activity.offer({ kind: "bot", bot: null })).not.toThrow();
    expect(() => activity.offer({ kind: "notify", notification: "x" })).not.toThrow();
  });

  it("ends what the app drew for a bot that went quiet after the phone's stream closed, once", async () => {
    const { push, activity, activityCalls, live, step } = harness();
    await push.register(ANDROID, { platform: "fcm", token: FCM });
    await activity.register(ANDROID, registration({ ongoing: true }));
    await activity.register(IPHONE, registration({}));
    live.add(ANDROID);
    await step({ busy: true });
    live.delete(ANDROID);
    await step({ busy: false });
    await step({ busy: false });
    expect(activityCalls().map((body) => [body.token === FCM, body.event])).toEqual([[true, "end"]]);
  });

  it("never alerts a running activity's update, only a remote start", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], startToken: START }));
    await step({ busy: true });
    await step({ ask: waits("w1") }, notify("approval"));
    expect(activityCalls().map((body) => [body.token === ACT, body.event, (body.activity as { kind: string }).kind, "alert" in body])).toEqual([
      [true, "update", "working", false],
      [true, "update", "needsYou", false],
    ]);
  });

  it("sends content state version 1, in the phone's words for the ask, only to a phone that registered them", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], statuses: STATUSES }));
    await activity.register(ANDROID, registration({ activities: [{ botId: "bot_1", token: START }] }));
    await step({ busy: true });
    await step({ ask: waits("w1", { kind: "signIn" }) }, notify("sign-in"));
    const sent = activityCalls().map((body) => [body.token, body.activity as Record<string, unknown>] as const);
    const v1 = sent.filter(([token]) => token === ACT).map(([, body]) => [body.version, body.ask, body.status, body.waiting]);
    expect(v1).toEqual([[1, "other", "Working", 0], [1, "signIn", "Needs you to sign in", 1]]);
    const earlier = sent.filter(([token]) => token === START).map(([, body]) => body);
    expect(earlier).toHaveLength(2);
    for (const body of earlier) expect(["version", "ask", "status", "waiting"].some((field) => field in body)).toBe(false);
    expect(activityRegistrationSchema.safeParse({ scheme: "openmausbot", headlines: HEADLINES, statuses: { ...STATUSES, working: "Work\ning" } }).success).toBe(false);
  });

  it.each(["approval", "question", "signIn", "other"] as const)("starts an activity on a closed phone when a bot waits on the person (%s), in the phone's words for it", async (kind) => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES }));
    await step({ ask: waits("w1", { kind }) });
    expect(activityCalls().map((body) => [body.token, body.event, body.alert, (body.activity as { ask: string }).ask, (body.activity as { status: string }).status]))
      .toEqual([[START, "start", true, kind, STATUSES.needsYou[kind]]]);
  });

  it("carries the waiting card's choices to a phone that answers from the activity, and to no other", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES, answers: true }));
    await activity.register(ANDROID, registration({ startToken: ACT, statuses: STATUSES }));
    await step({ ask: asks("req_1", ["Option A", "Option B"]) }, notify("question"));
    const [answering, earlier] = [START, ACT].map((token) => activityCalls().find((body) => body.token === token)!.activity as Record<string, unknown>);
    expect(answering).toMatchObject({
      ask: "question", link: "openmausbot://chat/th_ask",
      request: { threadId: "th_ask", requestId: "req_1", permission: false },
      answers: [{ label: "Option A", refusal: false }, { label: "Option B", refusal: false }],
    });
    expect("answers" in earlier! || "request" in earlier!).toBe(false);
  });

  it("reads an approval's choices as allow and deny, and leaves a card a button cannot answer to the chat", () => {
    const card = (options: string[], extra: Record<string, unknown> = {}) => ({ title: "Which file should I delete?", requestId: "req_2", options, ...extra });
    expect(cardChoices("th_1", card(["Deny", "Allow"], { tool: "Bash" }))).toEqual({
      request: { threadId: "th_1", requestId: "req_2", permission: true },
      answers: [{ label: "Deny", refusal: true }, { label: "Allow", refusal: false }],
    });
    expect(cardChoices("th_1", card(["a", "b", "c", "d"]))?.answers.map((answer) => answer.label)).toEqual(["a", "b", "c"]);
    for (const unfit of [card(["x".repeat(61)]), card(["a", "b", "c", "x".repeat(61)]), card(["two\nlines"]), card([]), card(["Use"], { skillRequest: {} }), { options: ["Allow"] }, undefined]) {
      expect(cardChoices("th_1", unfit), JSON.stringify(unfit)).toBeUndefined();
    }
  });

  it("updates the activity when the bot asks something new while it still waits", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], statuses: STATUSES, answers: true }));
    await step({ ask: asks("req_1", ["Yes", "No"]) }, notify("question"));
    await step({}, notify("question"));
    await step({ ask: asks("req_2", ["Yes", "No"]) }, notify("question"));
    expect(activityCalls().map((body) => [body.event, (body.activity as { request: { requestId: string } }).request.requestId])).toEqual([["update", "req_1"], ["update", "req_2"]]);
  });

  it("starts a new activity when the one the phone registered for the bot is gone", async () => {
    const { activity, activityCalls, step } = harness({ answers: [{ status: 410, error: "push_device_unregistered" }] });
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], startToken: START }));
    await step({ ask: waits("w1") }, notify("approval"));
    expect(activityCalls().map((body) => [body.token, body.event])).toEqual([[ACT, "update"], [START, "start"]]);
  });

  it("starts another for a bot's next ask when its activity died meanwhile, and none for the ask that activity already showed", async () => {
    const { activity, activityCalls, step } = harness({ answers: [{ status: 202 }, { status: 410, error: "push_device_unregistered" }] });
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], startToken: START, statuses: STATUSES }));
    await step({ ask: waits("w1") });
    await step({ bot: "bot_2", ask: waits("w0", { at: 1 }) });
    expect(activityCalls().map((body) => [body.token, body.event])).toEqual([[ACT, "update"], [ACT, "update"]]);
    await step({ ask: waits("w2", { at: 2_000_000 }) });
    expect(activityCalls().slice(2).map((body) => [body.token, body.event])).toEqual([[START, "start"]]);
  });

  it("still tells the person a bot needs them after an hour of working updates used the lower cap", async () => {
    const { push, activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    for (let index = 0; index < PUSH_DEVICE_LOW_MAX; index += 1) await push.callFor(IPHONE, "/v1/installations/self/push/activity", {});
    await step({ busy: true });
    expect(activityCalls()).toHaveLength(PUSH_DEVICE_LOW_MAX);
    await step({ ask: waits("w1") }, notify("approval"));
    expect(activityCalls()).toHaveLength(PUSH_DEVICE_LOW_MAX + 1);
    expect(activityCalls().at(-1)).toMatchObject({ token: ACT, event: "update", activity: { kind: "needsYou" } });
  });

  it("sends the ask without its choices to a relay that refuses them", async () => {
    const { activity, activityCalls, step } = harness({ answers: [{ status: 400, error: "invalid_request" }] });
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES, answers: true }));
    await step({ ask: asks("req_1", ["Yes", "No"]) }, notify("question"));
    expect(activityCalls().map((body) => [body.event, "answers" in (body.activity as object), "request" in (body.activity as object)])).toEqual([["start", true, true], ["start", false, false]]);
  });
});

describe("an iPhone's one island", () => {
  const shown = (body: Record<string, unknown>) => {
    const activity = body.activity as { botId: string; kind: string; request?: { requestId: string }; answers?: Array<{ label: string }> };
    return [body.token, body.event, activity.botId, activity.kind, activity.request?.requestId, activity.answers?.map((answer) => answer.label)];
  };

  it("shows another bot's new ask on the activity the phone holds, starts none, and goes back when it is answered", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_2", token: ACT }], statuses: STATUSES, answers: true }));
    await step({ bot: "bot_2", ask: waits("w1") });
    await step({ ask: asks("req_1", ["Tea", "Coffee"]) }, notify("question"));
    await step({ ask: null });
    expect(activityCalls().map(shown)).toEqual([
      [ACT, "update", "bot_2", "needsYou", undefined, undefined],
      [ACT, "update", "bot_1", "needsYou", "req_1", ["Tea", "Coffee"]],
      [ACT, "update", "bot_2", "needsYou", undefined, undefined],
    ]);
  });

  it("moves to a bot still working when the one it shows stops, and ends only when none is left", async () => {
    const { activity, activityCalls, step, tick } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    await step({ busy: true });
    tick(1_000);
    await step({ bot: "bot_2", busy: true });
    await step({ busy: false });
    await step({ bot: "bot_2", busy: false });
    expect(activityCalls().map(shown).map((row) => row.slice(0, 4))).toEqual([
      [ACT, "update", "bot_1", "working"],
      [ACT, "update", "bot_2", "working"],
      [ACT, "end", "bot_2", "working"],
    ]);
    expect(activity.registration(IPHONE)?.activities).toEqual([]);
  });

  it("puts a card to answer over a newer wait without one, and the newest card first", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], answers: true }));
    await step({ ask: asks("req_1", ["Yes", "No"], { at: 1 }) }, notify("question"));
    await step({ bot: "bot_2", ask: waits("w1", { at: 2 }) });
    await step({ bot: "bot_2", ask: asks("req_2", ["Connect", "Skip"], { at: 3 }) });
    await step({ busy: true });
    expect(activityCalls().map(shown).map((row) => row.slice(2, 4))).toEqual([["bot_1", "needsYou"], ["bot_2", "needsYou"]]);
  });

  it("puts the newest ask first where no button can answer any of them", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    await step({ ask: waits("w1", { at: 1 }) });
    await step({ bot: "bot_2", ask: waits("w2", { at: 2 }) });
    await step({ ask: waits("w3", { at: 3 }) });
    expect(activityCalls().map(shown).map((row) => row[2])).toEqual(["bot_1", "bot_2", "bot_1"]);
  });

  it("keeps the number of bots that wait up to date while it shows the same one, at the lower priority", async () => {
    const { push, activity, activityCalls, step } = harness();
    const counts = () => activityCalls().map((body) => (body.activity as { waiting?: number } | undefined)?.waiting);
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], statuses: STATUSES, answers: true }));
    await step({ ask: asks("req_1", ["Yes", "No"]) });
    await step({ bot: "bot_2", ask: waits("w1", { at: 2_000_000 }) });
    await step({ bot: "bot_2", ask: null });
    expect(counts()).toEqual([1, 2, 1]);
    for (let index = 0; index < PUSH_DEVICE_LOW_MAX; index += 1) await push.callFor(IPHONE, "/v1/installations/self/push/activity", {});
    const sent = activityCalls().length;
    await step({ bot: "bot_2", ask: waits("w2", { at: 2_000_000 }) });
    expect(activityCalls()).toHaveLength(sent);
  });

  it("reads every bot before it takes the phone's activity for one nobody needs", async () => {
    const waiting = harness();
    waiting.change({ bot: "bot_2", ask: waits("w1") });
    waiting.activity.offer({ kind: "bot", bot: { id: "bot_2" } });
    await waiting.activity.register(IPHONE, registration({ activities: [{ botId: "bot_2", token: ACT }] }));
    await waiting.step({});
    expect(waiting.activityCalls().map(shown).map((row) => row.slice(0, 4))).toEqual([[ACT, "update", "bot_2", "needsYou"]]);

    const hidden = harness({ sees: (_key, botId) => botId !== "bot_2" });
    hidden.change({ bot: "bot_2", ask: waits("w1") });
    await hidden.activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    await hidden.step({});
    expect(hidden.activityCalls().map(shown).map((row) => row.slice(0, 3))).toEqual([[ACT, "end", "bot_1"]]);
  });

  it("shows nothing of a conversation the phone's person isn't shown, though they see the bot", async () => {
    const { push, activity, activityCalls, step } = harness({ sees: (_key, _botId, threadId) => threadId !== "room_1" });
    await push.register(ANDROID, { platform: "fcm", token: FCM });
    await activity.register(ANDROID, registration({ ongoing: true }));
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_1", token: ACT }], statuses: STATUSES, answers: true }));
    await step({ busy: true });
    await step({ ask: asks("req_1", ["Pay it", "Wait"], { threadId: "room_1" }) }, notify("question"));
    expect(activityCalls().map(shown).map((row) => row.slice(0, 4))).toEqual([
      [FCM, "update", "bot_1", "working"], [ACT, "update", "bot_1", "working"],
      [FCM, "end", "bot_1", "working"], [ACT, "end", "bot_1", "working"],
    ]);
  });

  it("shows no bot that is gone", async () => {
    const { activity, activityCalls, remove, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    await step({ bot: "bot_2", ask: waits("w1") });
    remove("bot_2");
    await step({ busy: true });
    expect(activityCalls().map(shown).map((row) => row.slice(1, 4))).toEqual([["update", "bot_2", "needsYou"], ["update", "bot_1", "working"]]);
  });

  it("moves on when an ask in a room is answered, though a room is no bot's own", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    await step({ ask: waits("w1", { threadId: "room_1" }) }, notify("approval"));
    await step({ ask: null }, { kind: "runtime", event: { type: "request.resolved", threadId: "room_1" } });
    expect(activityCalls().map((body) => body.event)).toEqual(["update", "end"]);
  });

  it("starts one activity while the phone has yet to register the first, then brings that one up to date", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES, answers: true }));
    await step({ bot: "bot_2", ask: asks("req_1", ["Yes", "No"]) });
    await step({ bot: "bot_2", ask: asks("req_2", ["Yes", "No"], { at: 2_000_000 }) });
    expect(activityCalls().map(shown).map((row) => [row[0], row[1], row[4]])).toEqual([[START, "start", "req_1"]]);
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_2", token: ACT }], statuses: STATUSES, answers: true }));
    await activity.flush();
    expect(activityCalls().map(shown).map((row) => [row[0], row[1], row[4]])).toEqual([[START, "start", "req_1"], [ACT, "update", "req_2"]]);
  });

  it("sends nothing more to an activity whose start already showed what is so", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START }));
    await step({ ask: waits("w1") });
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_1", token: ACT }] }));
    await step({});
    expect(activityCalls().map((body) => body.event)).toEqual(["start"]);
  });

  it("starts again for a newer ask when the phone never registered the first, and tries a failed start again", async () => {
    const { activity, activityCalls, step, tick } = harness({ answers: [{ status: 500 }] });
    await activity.register(IPHONE, registration({ startToken: START }));
    await step({ ask: waits("w1") });
    await step({});
    expect(activityCalls().map((body) => body.event)).toEqual(["start", "start"]);
    tick(START_WAIT_MS);
    await step({});
    expect(activityCalls()).toHaveLength(2);
    await step({ ask: waits("w2", { at: 2_000_000 }) });
    expect(activityCalls().map((body) => body.event)).toEqual(["start", "start", "start"]);
  });

  it("does not bring back an activity the person put away for the same ask", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START }));
    await step({ ask: waits("w1") });
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_1", token: ACT }] }));
    await activity.register(IPHONE, registration({ startToken: START }));
    await step({});
    expect(activityCalls().map((body) => body.event)).toEqual(["start"]);
    await step({ ask: waits("w2", { at: 2_000_000 }) });
    expect(activityCalls().map((body) => body.event)).toEqual(["start", "start"]);
  });

  it.each([
    ["the relay fails", { answers: [{ status: 202 }, { status: 500 }], capped: false }],
    ["the phone's hour is full", { answers: [], capped: true }],
  ])("keeps the token of an activity it could not end while %s, and ends it later", async (_why, { answers, capped }) => {
    const { push, activity, activityCalls, step, tick } = harness({ answers });
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    await step({ busy: true });
    if (capped) for (let index = 1; index < PUSH_DEVICE_LOW_MAX; index += 1) await push.callFor(IPHONE, "/v1/installations/self/push/activity", {});
    await step({ busy: false });
    expect(activity.registration(IPHONE)?.activities).toEqual(["bot_1"]);
    tick(60 * 60_000);
    await step({});
    expect(activityCalls().at(-1)).toMatchObject({ token: ACT, event: "end" });
    expect(activity.registration(IPHONE)?.activities).toEqual([]);
  });

  it("leaves the island to the app when it is back before a push goes out", async () => {
    const { activity, activityCalls, live, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    const settled = step({ busy: true });
    live.add(IPHONE);
    await settled;
    expect(activityCalls()).toEqual([]);
    live.delete(IPHONE);
    await step({});
    expect(activityCalls().map((body) => body.event)).toEqual(["update"]);
  });

  it("brings a phone that kept an activity per bot down to the one", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }, { botId: "bot_2", token: ACT_2 }] }));
    await step({ bot: "bot_2", ask: waits("w1") });
    expect(activityCalls().map(shown).map((row) => row.slice(0, 4))).toEqual([[ACT, "end", "bot_1", "working"], [ACT_2, "update", "bot_2", "needsYou"]]);
    expect(activity.registration(IPHONE)?.activities).toEqual(["bot_2"]);
  });
});
