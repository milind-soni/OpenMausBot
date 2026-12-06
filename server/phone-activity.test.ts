import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { activityRegistrationSchema, cardChoices, FALLBACK_VISUAL, PhoneActivity } from "./phone-activity.ts";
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

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-phone-activity-"));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function harness(options: { enabled?: boolean; available?: boolean; live?: Set<string>; openAsks?: Set<string>; card?: (botId: string) => string | undefined; answers?: Array<{ status: number; error?: string }> } = {}) {
  const calls: Call[] = [];
  const answers = [...(options.answers ?? [])];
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
    log: () => {},
  });
  const openAsks = options.openAsks ?? new Set<string>();
  const bots = new Map<string, { name: string; busy: boolean; threadId: string }>([["bot_1", { name: "Scout", busy: false, threadId: "th_1" }], ["bot_2", { name: "PostHog", busy: false, threadId: "th_2" }]]);
  let clock = 1_000_000;
  const activity = new PhoneActivity({
    dataDir, push, hasOpenAsk: (botId) => openAsks.has(botId), askChoices: (botId) => { const card = options.card?.(botId); return card ? cardChoices(botId === "bot_2" ? "th_2" : "th_ask", card) : undefined; }, bot: (botId) => bots.get(botId), botOfThread: (threadId) => (threadId === "th_2" ? "bot_2" : threadId.startsWith("th_") ? "bot_1" : undefined),
    now: () => clock, log: () => {}, timers: { set: () => ({}), clear: () => {} },
    ...(options.available === undefined ? {} : { available: () => options.available! }),
  });
  const activityCalls = () => calls.filter((call) => call.path.endsWith("/push/activity")).map((call) => call.body);
  /** The bot works (or stops), a frame says so, and its frames settle. */
  const step = async (change: { bot?: string; busy?: boolean; ask?: boolean; name?: string }, payload: Record<string, unknown> = { kind: "bot", bot: { id: change.bot ?? "bot_1" } }, reaches: (key: string) => boolean = () => true) => {
    const botId = change.bot ?? "bot_1";
    const bot = bots.get(botId)!;
    bots.set(botId, { ...bot, ...(change.busy === undefined ? {} : { busy: change.busy }), ...(change.name ? { name: change.name } : {}) });
    if (change.ask === true) openAsks.add(botId);
    if (change.ask === false) openAsks.delete(botId);
    activity.offer(payload, reaches);
    await activity.flushNow();
  };
  return { push, activity, calls, activityCalls, live, openAsks, step, tick: (ms: number) => { clock += ms; } };
}

const registration = (extra: Record<string, unknown> = {}) => activityRegistrationSchema.parse({ scheme: "openmausbot", headlines: HEADLINES, ...extra });
const notify = (kind: string) => ({ kind: "notify", notification: { kind, botId: "bot_1", botName: "Scout", threadId: "th_ask", title: "Scout needs approval", body: "PRIVATE run cat ~/payroll.csv" } });
const runtime = (type: string) => ({ kind: "runtime", event: { type, threadId: "th_1", eventId: "e1", provider: "claudeAgent", createdAt: "" } });
const everyone = () => true;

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
    await step({ ask: true }, notify("approval"), everyone);
    await step({ busy: true }, runtime("turn.started"), everyone);
    await step({ busy: false, ask: false }, runtime("turn.completed"), everyone);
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
    await step({ ask: true }, notify("approval"));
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
    await step({ ask: true }, runtime("request.opened"));
    await step({ ask: false, busy: false }, runtime("turn.completed"));
    expect(activityCalls().map((body) => [body.token === FCM, body.event, (body.activity as { kind: string }).kind, body.alert ?? false])).toEqual([
      [true, "update", "working", false],
      [true, "update", "needsYou", false],
      [true, "end", "needsYou", false],
    ]);
  });

  it("leaves a connected phone to its own app, and a phone that may not see the bot alone", async () => {
    const { activity, activityCalls, live, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    live.add(IPHONE);
    await step({ busy: true });
    live.delete(IPHONE);
    await step({}, undefined, () => false);
    expect(activityCalls()).toEqual([]);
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
    expect(() => activity.offer({ kind: "bot", bot: null }, everyone)).not.toThrow();
    expect(() => activity.offer({ kind: "notify", notification: "x" }, everyone)).not.toThrow();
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
    await step({ ask: true }, notify("approval"));
    expect(activityCalls().map((body) => [body.token === ACT, body.event, (body.activity as { kind: string }).kind, "alert" in body])).toEqual([
      [true, "update", "working", false],
      [true, "update", "needsYou", false],
    ]);
  });

  it("sends content state version 1, in the phone's words for the ask, only to a phone that registered them", async () => {
    const { activity, activityCalls, step } = harness();
    const statuses = { working: "Working", needsYou: { approval: "Needs your approval", question: "Has a question", signIn: "Needs you to sign in", other: "Needs you" } };
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], statuses }));
    await activity.register(ANDROID, registration({ activities: [{ botId: "bot_1", token: START }] }));
    await step({ busy: true });
    await step({ ask: true }, notify("sign-in"));
    const sent = activityCalls().map((body) => [body.token, body.activity as Record<string, unknown>] as const);
    const v1 = sent.filter(([token]) => token === ACT).map(([, body]) => [body.version, body.ask, body.status, body.waiting]);
    expect(v1).toEqual([[1, "other", "Working", 0], [1, "signIn", "Needs you to sign in", 1]]);
    const earlier = sent.filter(([token]) => token === START).map(([, body]) => body);
    expect(earlier).toHaveLength(2);
    for (const body of earlier) expect(["version", "ask", "status", "waiting"].some((field) => field in body)).toBe(false);
    expect(activityRegistrationSchema.safeParse({ scheme: "openmausbot", headlines: HEADLINES, statuses: { ...statuses, working: "Work\ning" } }).success).toBe(false);
  });

  const STATUSES = { working: "Working", needsYou: { approval: "Needs your approval", question: "Has a question", signIn: "Needs you to sign in", other: "Needs you" } };
  const card = (requestId: string, options: string[], extra: Record<string, unknown> = {}) => JSON.stringify({ title: "PRIVATE which file should I delete?", requestId, options, ...extra });

  it.each([
    ["approval", "approval"], ["question", "question"], ["sign-in", "signIn"],
  ] as const)("starts an activity on a closed phone when a bot's %s waits on the person", async (kind, ask) => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES }));
    await step({ ask: true }, notify(kind));
    expect(activityCalls().map((body) => [body.token, body.event, body.alert, (body.activity as { kind: string; ask: string }).kind, (body.activity as { ask: string }).ask])).toEqual([[START, "start", true, "needsYou", ask]]);
  });

  it("starts one for a bot that waits on the person with no notification of its own", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES }));
    await step({ ask: true });
    expect(activityCalls().map((body) => [body.event, (body.activity as { ask: string; status: string }).ask, (body.activity as { status: string }).status])).toEqual([["start", "other", "Needs you"]]);
  });

  it("carries the waiting card's choices to a phone that answers from the activity, and to no other", async () => {
    const { activity, activityCalls, step } = harness({ card: () => card("req_1", ["Option A", "Option B"]) });
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES, answers: true }));
    await activity.register(ANDROID, registration({ startToken: ACT, statuses: STATUSES }));
    await step({ ask: true }, notify("question"));
    const [answering, earlier] = [START, ACT].map((token) => activityCalls().find((body) => body.token === token)!.activity as Record<string, unknown>);
    expect(answering).toMatchObject({
      ask: "question", link: "openmausbot://chat/th_ask",
      request: { threadId: "th_ask", requestId: "req_1", permission: false },
      answers: [{ label: "Option A", refusal: false }, { label: "Option B", refusal: false }],
    });
    expect("answers" in earlier! || "request" in earlier!).toBe(false);
    expect(JSON.stringify(activityCalls())).not.toContain("PRIVATE");
  });

  it("reads an approval's choices as allow and deny, and leaves a card a button cannot answer to the chat", () => {
    expect(cardChoices("th_1", card("req_2", ["Deny", "Allow"], { tool: "Bash" }))).toEqual({
      request: { threadId: "th_1", requestId: "req_2", permission: true },
      answers: [{ label: "Deny", refusal: true }, { label: "Allow", refusal: false }],
    });
    expect(cardChoices("th_1", card("req_2", ["a", "b", "c", "d"]))?.answers).toHaveLength(3);
    for (const unfit of [card("req_2", ["x".repeat(61)]), card("req_2", ["two\nlines"]), card("req_2", []), card("req_2", ["Use"], { detail: { skillRequest: {} } }), JSON.stringify({ options: ["Allow"] }), "not json"]) {
      expect(cardChoices("th_1", unfit), unfit).toBeUndefined();
    }
  });

  it("updates the activity when the bot asks something new while it still waits", async () => {
    let requestId = "req_1";
    const { activity, activityCalls, step } = harness({ card: () => card(requestId, ["Yes", "No"]) });
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], statuses: STATUSES, answers: true }));
    await step({ ask: true }, notify("question"));
    await step({ ask: true }, notify("question"));
    requestId = "req_2";
    await step({ ask: true }, notify("question"));
    expect(activityCalls().map((body) => [body.event, (body.activity as { request: { requestId: string } }).request.requestId])).toEqual([["update", "req_1"], ["update", "req_2"]]);
  });

  it("starts a new activity when the one the phone registered for the bot is gone", async () => {
    const { activity, activityCalls, step } = harness({ answers: [{ status: 410, error: "push_device_unregistered" }] });
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], startToken: START }));
    await step({ ask: true }, notify("approval"));
    expect(activityCalls().map((body) => [body.token, body.event])).toEqual([[ACT, "update"], [START, "start"]]);
  });

  it("still tells the person a bot needs them after an hour of working updates used the lower cap", async () => {
    const { push, activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }] }));
    for (let index = 0; index < PUSH_DEVICE_LOW_MAX; index += 1) await push.callFor(IPHONE, "/v1/installations/self/push/activity", {});
    await step({ busy: true });
    expect(activityCalls()).toHaveLength(PUSH_DEVICE_LOW_MAX);
    await step({ ask: true }, notify("approval"));
    expect(activityCalls()).toHaveLength(PUSH_DEVICE_LOW_MAX + 1);
    expect(activityCalls().at(-1)).toMatchObject({ token: ACT, event: "update", activity: { kind: "needsYou" } });
  });

  it("sends the ask without its choices to a relay that refuses them", async () => {
    const { activity, activityCalls, step } = harness({ card: () => card("req_1", ["Yes", "No"]), answers: [{ status: 400, error: "invalid_request" }] });
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES, answers: true }));
    await step({ ask: true }, notify("question"));
    expect(activityCalls().map((body) => [body.event, "answers" in (body.activity as object), "request" in (body.activity as object)])).toEqual([["start", true, true], ["start", false, false]]);
  });
});

describe("an iPhone's one island", () => {
  const STATUSES = { working: "Working", needsYou: { approval: "Needs your approval", question: "Has a question", signIn: "Needs you to sign in", other: "Needs you" } };
  const card = (requestId: string, options: string[]) => JSON.stringify({ title: "PRIVATE tea or coffee?", requestId, options });
  const shown = (body: Record<string, unknown>) => {
    const activity = body.activity as { botId: string; kind: string; request?: { requestId: string }; answers?: Array<{ label: string }> };
    return [body.token, body.event, activity.botId, activity.kind, activity.request?.requestId, activity.answers?.map((answer) => answer.label)];
  };

  it("shows another bot's new ask on the activity the phone holds, starts none, and goes back when it is answered", async () => {
    const { activity, activityCalls, step, tick } = harness({ card: (botId) => (botId === "bot_1" ? card("req_1", ["Tea", "Coffee"]) : undefined) });
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_2", token: ACT }], statuses: STATUSES, answers: true }));
    await step({ bot: "bot_2", ask: true });
    tick(60_000);
    await step({ ask: true }, notify("question"));
    tick(60_000);
    await step({ ask: false });
    expect(activityCalls().map(shown)).toEqual([
      [ACT, "update", "bot_2", "needsYou", undefined, undefined],
      [ACT, "update", "bot_1", "needsYou", "req_1", ["Tea", "Coffee"]],
      [ACT, "update", "bot_2", "needsYou", undefined, undefined],
    ]);
    expect(JSON.stringify(activityCalls())).not.toContain("PRIVATE");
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
    let posthogCard: string | undefined;
    const { activity, activityCalls, step, tick } = harness({ card: (botId) => (botId === "bot_1" ? card("req_1", ["Yes", "No"]) : posthogCard) });
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }], statuses: STATUSES, answers: true }));
    await step({ ask: true }, notify("question"));
    tick(1_000);
    await step({ bot: "bot_2", ask: true });
    expect(activityCalls()).toHaveLength(1);
    tick(1_000);
    posthogCard = card("req_2", ["Connect", "Skip"]);
    await step({ bot: "bot_2", ask: true });
    await step({ bot: "bot_1", busy: true });
    expect(activityCalls().map(shown).map((row) => row.slice(2, 5))).toEqual([["bot_1", "needsYou", "req_1"], ["bot_2", "needsYou", "req_2"]]);
  });

  it("starts an activity for an ask only while the phone has registered none, once per bot", async () => {
    let requestId = "req_1";
    const { activity, activityCalls, step } = harness({ card: (botId) => (botId === "bot_2" ? card(requestId, ["Yes", "No"]) : undefined) });
    await activity.register(IPHONE, registration({ startToken: START, statuses: STATUSES, answers: true }));
    await step({ bot: "bot_2", ask: true });
    requestId = "req_2";
    await step({ bot: "bot_2", ask: true });
    await activity.register(IPHONE, registration({ startToken: START, activities: [{ botId: "bot_2", token: ACT }], statuses: STATUSES, answers: true }));
    await step({ ask: true }, notify("approval"));
    expect(activityCalls().map(shown).map((row) => row.slice(0, 3))).toEqual([[START, "start", "bot_2"], [ACT, "update", "bot_2"]]);
  });

  it("brings a phone that kept an activity per bot down to the one", async () => {
    const { activity, activityCalls, step } = harness();
    await activity.register(IPHONE, registration({ activities: [{ botId: "bot_1", token: ACT }, { botId: "bot_2", token: ACT_2 }] }));
    await step({ bot: "bot_2", ask: true });
    expect(activityCalls().map(shown).map((row) => row.slice(0, 4))).toEqual([[ACT, "end", "bot_1", "working"], [ACT_2, "update", "bot_2", "needsYou"]]);
    expect(activity.registration(IPHONE)?.activities).toEqual(["bot_2"]);
  });
});
