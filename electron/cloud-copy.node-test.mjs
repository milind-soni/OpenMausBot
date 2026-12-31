import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { KNOWS_AGAIN_MS, NAMED_MAX, copyStopped, countCopy, createCloudCopy, onHereOffThere, parseCopyState } from "./cloud-copy.mjs";
import { CloudSendError } from "./cloud-send.mjs";
import { installOneHome } from "./one-home-main.mjs";

const CLOUD = "https://omb-u-1.fly.dev";
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const stored = (value = null) => ({ read: () => value, write(next) { value = structuredClone(next); }, get value() { return value; } });
const mine = (extra = {}) => ({ origin: CLOUD, account: "acct-1", ready: true, ended: false, moves: false, verified: true, ...extra });
const okReport = (automations = []) => ({ ok: true, gaps: {}, chats: [], attachments: [], secrets: [], names: {}, owners: {}, automations });
const sent = (extra = {}) => ({ result: { failed: [], notes: [], ...extra } });

/** A copy over a send that answers from `passes` and `checks` in turn (the last one again once they run out). */
function setup({ store = stored(), cloud = mine(), blocked = false, frozen = false, bots = 2, asks = true, knows = true, passes = [sent()], checks = [okReport()], onStep = () => {} } = {}) {
  const calls = [], changes = [], asked = [];
  const world = { cloud, blocked, frozen, bots, asks, knows, clock: 1_000 };
  const next = (queue) => (queue.length > 1 ? queue.shift() : queue[0]);
  const copy = createCloudCopy({
    store,
    send: {
      copy: async () => { calls.push("copy"); await onStep("copy", world); const answer = next(passes); if (answer instanceof Error) throw answer; return answer; },
      checkCopy: async () => { calls.push("check"); await onStep("check", world); const answer = next(checks); if (answer instanceof Error) throw answer; return answer; },
      snapshot: () => ({ running: null }),
    },
    cloud: () => world.cloud, blocked: () => world.blocked, frozen: async () => world.frozen, bots: async () => world.bots, asks: () => world.asks,
    knows: async () => { asked.push("knows"); if (world.knows instanceof Error) throw world.knows; return world.knows; },
    release: async () => { calls.push("release"); }, onChange: () => changes.push(copy?.view()?.phase ?? null), now: () => ++world.clock,
  });
  return { copy, calls, changes, store, world, asked };
}

test("the offer comes up for someone with a ready Cloud and bots here, whatever the Admin says about moves, and only until it is answered", async () => {
  for (const moves of [false, true]) {
    const { copy } = setup({ cloud: mine({ moves }) });
    assert.equal(copy.view(), null, "nothing before it looked");
    await copy.look();
    assert.deepEqual(copy.view(), { phase: "offer" }, `moves: ${moves}`);
    assert.deepEqual(copy.state(), { available: true, running: false, last: null });
  }
  for (const [why, world] of Object.entries({
    "no Cloud": { cloud: null }, "a Cloud still starting": { cloud: mine({ ready: false }) }, "a Cloud that ended": { cloud: mine({ ended: true }) },
    "a sign-in the Admin did not confirm": { cloud: mine({ verified: false }) }, "a move's journal": { blocked: true }, "a frozen computer": { frozen: true },
    "no bots": { bots: 0 }, "several accounts here": { asks: false },
  })) {
    const { copy } = setup(world);
    await copy.look();
    assert.equal(copy.view(), null, why);
  }
});

test("\"Not now\" is a no that is kept: the offer never comes back for that account, across restarts, and the button still copies", async () => {
  const store = stored();
  const first = setup({ store });
  await first.copy.look();
  first.copy.decline();
  assert.equal(first.copy.view(), null);
  assert.deepEqual(store.value.asked, { "acct-1": "no" });
  assert.deepEqual(first.calls, [], "a no copies nothing");

  const relaunched = setup({ store });
  await relaunched.copy.look();
  await relaunched.copy.look();
  assert.equal(relaunched.copy.view(), null, "not asked again after a restart");
  assert.equal(relaunched.copy.state().available, true, "Settings still has the button");
  await relaunched.copy.start();
  assert.deepEqual(relaunched.calls, ["copy", "check", "release"]);
  assert.deepEqual(store.value.asked, { "acct-1": "copy" });

  const other = setup({ store, cloud: mine({ account: "acct-2" }) });
  await other.copy.look();
  assert.deepEqual(other.copy.view(), { phase: "offer" }, "another account is asked for itself");
});

test("a copy is one pass and one check; its outcome names the automations on here and off there and the sign-ins that stayed, until its line is closed", async () => {
  const automations = [
    { key: "routine:r1", name: "Morning brief", on: true, there: false }, { key: "webhook:w1", name: "Deploy hook", on: true, there: false },
    { key: "routine:r2", name: "Weekly tidy", on: false, there: false }, { key: "call:c1", name: "Standup call", on: true, there: true },
    { key: "app-event:e1", name: "New email", on: true, there: null },
  ];
  const { copy, calls, changes, store } = setup({ passes: [sent({ notes: [{ kind: "sign-in", connection: "linear" }, { kind: "theirs", item: "Nova" }, { kind: "chats", conversations: 1 }], files: { sent: 4, kept: 2 } })],
    checks: [{ ...okReport(automations), secrets: { equal: [], differs: [], missing: [], theirs: ["key:openrouter", "mcp:docs"] } }] });
  await copy.look();
  const running = copy.start();
  assert.equal(copy.start(), running, "a second press is the same copy");
  assert.equal(copy.view().phase, "copying");
  assert.deepEqual(store.value.started, { account: "acct-1", at: 1_002 });
  await running;
  assert.deepEqual(calls, ["copy", "check", "release"]);
  assert.deepEqual(copy.view(), { phase: "done", at: 1_003, wereOn: ["Morning brief", "Deploy hook"], wereOnMore: 0, signIns: ["linear"], theirs: ["Nova", "openrouter", "docs"], filesKept: 2, left: [] });
  assert.equal(store.value.started, null);
  assert.ok(changes.includes("copying") && changes.at(-1) === "done", changes.join(","));
  assert.deepEqual(Object.keys(store.value).sort(), ["asked", "last", "started", "v"], "its own file holds nothing of a move");
  copy.seen();
  assert.equal(copy.view(), null, "closed, the line is gone");
  assert.deepEqual(copy.state().last?.wereOn, ["Morning brief", "Deploy hook"], "and Settings still says it");
  assert.equal(copy.state().last.account, undefined);
});

test("a check that finds something missing gets one more pass and check, never a loop; what is still missing is named and the copy still ends", async () => {
  const short = { ...okReport(), ok: false, gaps: { missing: ["bot:juno"], differing: [], memory: [], journal: [], learned: [], teams: [], rooms: [], conversations: [], files: [], runs: [], connections: [] }, names: { juno: "Juno" } };
  const healed = setup({ checks: [short, okReport()] });
  await healed.copy.start();
  assert.deepEqual(healed.calls, ["copy", "check", "copy", "check", "release"]);
  assert.deepEqual(healed.copy.view().left, []);

  const twice = setup({ passes: [sent({ notes: [{ kind: "theirs", item: "Nova" }, { kind: "sign-in", connection: "linear" }], files: { sent: 1, kept: 2 } }), sent({ notes: [{ kind: "sign-in", connection: "linear" }], files: { sent: 0, kept: 1 } })], checks: [short, okReport()] });
  await twice.copy.start();
  assert.deepEqual([twice.copy.view().theirs, twice.copy.view().filesKept, twice.copy.view().signIns], [["Nova"], 3, ["linear"]], "what My Cloud kept is counted over both passes, each name once");

  const stuck = setup({ passes: [sent({ failed: [{ key: "bot:juno", kind: "bot", label: "Juno", error: "My Cloud said: no room" }] })], checks: [short] });
  await stuck.copy.start();
  assert.deepEqual(stuck.calls, ["copy", "check", "copy", "check", "release"], "twice, then it stops");
  const done = stuck.copy.view();
  assert.equal(done.phase, "done");
  assert.deepEqual(done.left[0], { label: "Juno", error: "My Cloud said: no room" });
});

test("a copy that fails says why, leaves its answer and what it sent, and the next press runs it again", async () => {
  // It stopped after it began writing to My Cloud: that copy was the person's answer.
  const { copy, calls, store } = setup({ passes: [Object.assign(new Error("My Cloud did not answer."), { began: true }), sent()] });
  await copy.look();
  calls.length = 0;
  await copy.start();
  assert.deepEqual(calls, ["copy", "release"]);
  assert.deepEqual(copy.view(), { phase: "failed", at: 1_003, error: "My Cloud did not answer." });
  assert.equal(store.value.started, null);
  assert.deepEqual(store.value.asked, { "acct-1": "copy" });
  await copy.look();
  assert.equal(copy.view().phase, "failed", "the offer does not come back over it");
  await copy.start();
  assert.equal(copy.view().phase, "done");
});

const UNREACHED = "My Cloud can't be reached right now. Try again in a moment.";
const OUTDATED = "My Cloud needs an update before it can receive bots from this computer. It updates by itself; try again later.";

test("a copy that stopped never shows an exception's own text: My Cloud not answering is said as not reached, the app's own sentences stay as they are", async () => {
  const fetchFailed = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:18401"), { code: "ECONNREFUSED" }) });
  const timedOut = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  for (const [why, error, said] of [
    ["My Cloud stopped mid-copy (undici's own words)", fetchFailed(), UNREACHED],
    ["no answer in time", timedOut(), UNREACHED],
    ["a gateway error", Object.assign(new CloudSendError("unreachable", "My Cloud did not answer. Try again."), { status: 503 }), UNREACHED],
    ["a check that stood still, its words carrying the raw text", new CloudSendError("unreachable", "My Cloud did not answer for 5 min (fetch failed).", { cause: fetchFailed() }), UNREACHED],
    ["a sign-in that could not reach My Cloud", new CloudSendError("session", "fetch failed", { cause: fetchFailed() }), UNREACHED],
    ["My Cloud too old for a copy", new CloudSendError("outdated", OUTDATED), OUTDATED],
    ["My Cloud's own refusal", new CloudSendError("refused", "My Cloud said: no room"), "My Cloud said: no room"],
    ["the copy's own words", new Error("Another account signed in, so the copy stopped."), "Another account signed in, so the copy stopped."],
    ["a bug's TypeError", new TypeError("Cannot read properties of undefined (reading 'items')"), "The copy to My Cloud stopped. Try again."],
    ["a system error", Object.assign(new Error("EACCES: permission denied, open '/x/cloud-send.json'"), { code: "EACCES" }), "The copy to My Cloud stopped. Try again."],
    ["a sentence made of another error's text", new Error("Unexpected token < in JSON at position 0", { cause: new SyntaxError("Unexpected token < in JSON at position 0") }), "The copy to My Cloud stopped. Try again."],
    ["network words passed along as a plain error", new Error("fetch failed"), "The copy to My Cloud stopped. Try again."],
    ["not an error at all", "boom", "The copy to My Cloud stopped. Try again."],
  ]) assert.equal(copyStopped(error), said, why);

  // As the person sees it: My Cloud stops mid-copy, and the copy stops on a read that never got an answer.
  const { copy } = setup({ passes: [fetchFailed(), sent()] });
  await copy.start();
  assert.deepEqual(copy.view(), { phase: "failed", at: 1_002, error: UNREACHED });
  assert.equal(copy.state().last.error, UNREACHED, "Settings says the same");
  const outdated = setup({ passes: [new CloudSendError("outdated", OUTDATED)] });
  await outdated.copy.start();
  assert.deepEqual(outdated.copy.view(), { phase: "failed", at: 1_002, error: OUTDATED }, "an older My Cloud is said to need its update");
});

test("what a pass named is not said again by the check, by its key: a key held back is one line, not three; a network error in a pass's line is said as not reached", async () => {
  const held = "My Cloud needs an update before it can take this computer's apps and keys. It updates by itself.";
  const report = { ok: false, gaps: { connections: ["key:openrouter", "mcp:linear"] }, chats: [], attachments: [], secrets: { differs: [], missing: ["key:openrouter", "login:bob"] }, names: {}, owners: {}, automations: [] };
  const { copy } = setup({ passes: [sent({ failed: [{ key: "key:openrouter", kind: "connection", label: "OpenRouter", error: held }, { key: "bot:juno", kind: "bot", label: "Juno", error: "fetch failed" }] })], checks: [report] });
  await copy.start();
  assert.deepEqual(copy.view().left, [
    { label: "OpenRouter", error: held },
    { label: "Juno", error: UNREACHED },
    { label: "linear", error: "It didn't reach My Cloud. Add it there again if a bot needs it." },
    { label: "A sign-in or key", error: "It didn't reach My Cloud. Add it there again if a bot needs it." },
  ], "the key the pass held is named once; the app and the login the pass did not name are still said by the check");

  // A pass's line with no label says nothing, so the check still says what it missed.
  const unlabeled = setup({ passes: [sent({ failed: [{ key: "login:x", kind: "connection", label: "", error: "held" }] })],
    checks: [{ ...report, gaps: { connections: [] }, secrets: { differs: [], missing: ["login:x"] } }] });
  await unlabeled.copy.start();
  assert.deepEqual(unlabeled.copy.view().left, [{ label: "A sign-in or key", error: "It didn't reach My Cloud. Add it there again if a bot needs it." }]);
});

test("the offer comes up only when My Cloud says it knows a copy, and it is asked only when the offer would come up otherwise", async () => {
  for (const [why, knows] of [["a Cloud from before copies", false], ["asleep (not asked) or not answering", null], ["the question failed", new TypeError("fetch failed")]]) {
    const { copy } = setup({ knows });
    await copy.look();
    assert.equal(copy.view(), null, why);
    assert.equal(copy.state().available, true, `${why}: the button in Settings is still there`);
  }
  const answered = setup({ store: stored({ v: 1, asked: { "acct-1": "no" }, started: null, last: null }) });
  await answered.copy.look();
  const none = setup({ bots: 0 });
  await none.copy.look();
  assert.deepEqual([...answered.asked, ...none.asked], [], "never asked once answered, nor with no bots here");
  const later = setup({ knows: false });
  await later.copy.look();
  later.world.knows = true; // My Cloud updated
  await later.copy.look();
  assert.equal(later.copy.view(), null, "a no is kept for an hour");
  later.world.clock += KNOWS_AGAIN_MS;
  await later.copy.look();
  assert.deepEqual(later.copy.view(), { phase: "offer" }, "then asked again");
});

test("My Cloud is asked whether it knows a copy at most once an hour until it says yes, and never again in this run once it does", async () => {
  for (const [why, knows] of [["a no", false], ["a failed question", new TypeError("fetch failed")]]) {
    const { copy, world, asked } = setup({ knows });
    for (let look = 0; look < 50; look++) {
      await copy.look();
      world.clock += 60_000; // the account is read about once a minute
    }
    await Promise.all([copy.look(), copy.look(), copy.look()]);
    assert.deepEqual(asked, ["knows"], `${why}: one question within the hour, however often it looks`);
    world.clock = 1_000 + KNOWS_AGAIN_MS;
    await copy.look();
    assert.deepEqual(asked, ["knows", "knows"], `${why}: asked again after an hour`);
    assert.equal(copy.view(), null);
  }

  const yes = setup();
  await Promise.all([yes.copy.look(), yes.copy.look()]);
  assert.deepEqual(yes.asked, ["knows"], "looks that overlap share one question");
  for (const step of [60_000, KNOWS_AGAIN_MS, 10 * KNOWS_AGAIN_MS]) {
    yes.world.clock += step;
    await yes.copy.look();
  }
  assert.deepEqual(yes.asked, ["knows"], "a yes is never asked again in this run");
  assert.deepEqual(yes.copy.view(), { phase: "offer" });

  const asleep = setup({ knows: null });
  await asleep.copy.look();
  asleep.world.knows = true; // awake now
  await asleep.copy.look();
  assert.deepEqual(asleep.copy.view(), { phase: "offer" }, "a question left unasked while My Cloud sleeps keeps nothing: asked once it is awake");

  const other = setup({ knows: false });
  await other.copy.look();
  other.world.cloud = mine({ origin: "https://omb-u-2.fly.dev" });
  other.world.knows = true;
  await other.copy.look();
  assert.deepEqual(other.copy.view(), { phase: "offer" }, "another Cloud is asked for itself");
});

test("a copy refused before it wrote anything (My Cloud too old, or not reached) is not the person's answer: the offer comes back once its line is closed, and \"Not now\" stays", async () => {
  const refused = () => Object.assign(new CloudSendError("outdated", OUTDATED), { began: false });
  const unreached = () => Object.assign(new TypeError("fetch failed"), { began: false });
  for (const [why, error, said] of [["too old", refused(), OUTDATED], ["not reached", unreached(), UNREACHED]]) {
    const { copy, store, world } = setup({ passes: [error, sent()] });
    await copy.look();
    assert.deepEqual(copy.view(), { phase: "offer" });
    await copy.start();
    assert.deepEqual(copy.view(), { phase: "failed", at: 1_003, error: said }, why);
    assert.deepEqual(store.value.asked, {}, `${why}: no answer kept`);
    assert.equal(store.value.started, null);
    world.clock += KNOWS_AGAIN_MS;
    await copy.look();
    assert.equal(copy.view().phase, "failed", `${why}: the line says why, and no offer over it`);
    assert.deepEqual(store.value.asked, {});
    copy.seen();
    await copy.look();
    assert.deepEqual(copy.view(), { phase: "offer" }, `${why}: closed, the offer comes back by itself`);
    await copy.start();
    assert.equal(copy.view().phase, "done");
    assert.deepEqual(store.value.asked, { "acct-1": "copy" }, "a copy that went is the answer");
  }

  // "Not now", then the button in Settings, refused: still "Not now".
  const no = setup({ passes: [refused()] });
  await no.copy.look();
  no.copy.decline();
  await no.copy.start();
  assert.deepEqual(no.store.value.asked, { "acct-1": "no" });
  await no.copy.look();
  assert.equal(no.copy.view().phase, "failed");

  // One that began writing and then stopped stays answered, and so does one whose check failed after its pass.
  for (const passes of [[Object.assign(new TypeError("fetch failed"), { began: true })], [sent()]]) {
    const began = setup({ passes, checks: [Object.assign(new TypeError("fetch failed"), { began: true })] });
    await began.copy.start();
    assert.equal(began.copy.view().phase, "failed");
    assert.deepEqual(began.store.value.asked, { "acct-1": "copy" });
    await began.copy.look();
    assert.equal(began.copy.view().phase, "failed", "no offer over it");
    began.copy.seen();
    await began.copy.look();
    assert.equal(began.copy.view(), null, "nor once it is closed: that copy was the answer");
  }

  // A first pass wrote, its check found something missing, and the second pass was refused before it wrote: the copy
  // still wrote to My Cloud, so it stays the person's answer.
  const short = { ...okReport(), ok: false, gaps: { missing: ["bot:juno"] }, names: { juno: "Juno" } };
  const second = setup({ passes: [sent(), refused()], checks: [short] });
  await second.copy.start();
  assert.deepEqual(second.calls, ["copy", "check", "copy", "release"]);
  assert.deepEqual(second.copy.view(), { phase: "failed", at: 1_002, error: OUTDATED });
  assert.deepEqual(second.store.value.asked, { "acct-1": "copy" }, "the first pass wrote: answered");
  second.copy.seen();
  await second.copy.look();
  assert.equal(second.copy.view(), null, "and the offer does not come back");
});

test("a copy refused before it wrote, on a Cloud that knows a copy, keeps its line until it is closed or another copy starts: the offer never covers why", async () => {
  const signIn = () => Object.assign(new CloudSendError("session", "My Cloud refused this app's sign-in. Sign in to My Cloud again."), { began: false });
  const { copy, store, world, asked } = setup({ passes: [signIn(), signIn(), sent()] });
  await copy.look();
  assert.deepEqual(copy.view(), { phase: "offer" });
  await copy.start();
  const failed = copy.view();
  assert.deepEqual(failed, { phase: "failed", at: 1_003, error: "My Cloud refused this app's sign-in. Sign in to My Cloud again." });
  assert.deepEqual(store.value.asked, {}, "not the person's answer");
  for (let look = 0; look < 5; look++) {
    world.clock += 60_000;
    await copy.look();
    assert.deepEqual(copy.view(), failed, "the account is read again: the line still says why");
  }
  world.clock += KNOWS_AGAIN_MS;
  await copy.look();
  assert.deepEqual(copy.view(), failed, "however long it stays open");
  assert.deepEqual(asked, ["knows"], "and My Cloud is not asked meanwhile");

  // Another copy starts from Settings: refused again, its line is the new one.
  await copy.start();
  assert.equal(copy.view().phase, "failed");
  assert.notEqual(copy.view().at, failed.at);
  await copy.look();
  assert.equal(copy.view().phase, "failed");

  // Closed: the offer may come back.
  copy.seen();
  assert.equal(copy.view(), null);
  await copy.look();
  assert.deepEqual(copy.view(), { phase: "offer" });
  await copy.start();
  assert.equal(copy.view().phase, "done");
});

test("a copy the app closed on is said as stopped at the next launch, and nothing resumes by itself", async () => {
  const store = stored({ v: 1, asked: { "acct-1": "copy" }, started: { account: "acct-1", at: 5 }, last: null });
  const { copy, calls } = setup({ store });
  await copy.look();
  assert.deepEqual(calls, []);
  assert.deepEqual(copy.view(), { phase: "failed", at: 1_001, error: "The app closed before the copy finished. Copy again to send the rest." });
  assert.equal(store.value.started, null);
});

test("a copy goes only to the Cloud the person said yes for: it stops when another account's Cloud is there, and never starts over a move or a frozen computer", async () => {
  const switched = setup({ onStep: (step, world) => { if (step === "copy") world.cloud = mine({ account: "acct-2", origin: "https://omb-u-2.fly.dev" }); } });
  await switched.copy.start();
  assert.deepEqual(switched.calls, ["copy", "release"], "no check, no second pass, on the other Cloud");
  assert.deepEqual(switched.store.value.last, { account: "acct-1", at: 1_002, ok: false, error: "Another account signed in, so the copy stopped." });
  assert.equal(switched.copy.view(), null, "the other account sees nothing of it");

  const overtaken = setup({ onStep: (step, world) => { if (step === "copy") world.blocked = true; } });
  await overtaken.copy.start();
  assert.deepEqual(overtaken.calls, ["copy", "release"], "a move that began meanwhile stops the copy before its next step");
  assert.equal(overtaken.copy.state().last.ok, false);

  const moving = setup({ blocked: true });
  assert.throws(() => moving.copy.start(), { message: "This computer's bots can't be copied to My Cloud right now. Check that My Cloud is ready, then try again." });
  assert.equal(moving.copy.state().available, false);
  assert.equal(moving.store.value, null, "nothing written");

  const frozen = setup({ frozen: true });
  await frozen.copy.start();
  assert.deepEqual(frozen.calls, ["release"], "nothing is sent from a frozen computer");
  assert.equal(frozen.copy.view().phase, "failed");
});

test("what the copy keeps is read back to its known shape, and at most 50 automations are kept by name", async () => {
  assert.deepEqual(parseCopyState(null), { v: 1, asked: {}, started: null, last: null });
  assert.deepEqual(parseCopyState({ asked: { "acct-1": "no", "acct 2": "no", "acct-3": "maybe" }, started: { account: "acct-1" }, last: { account: "acct-1", at: 3, ok: true, wereOn: ["A", 5, " "], left: [{ label: "L", error: "E", more: 1 }, "x"] } }),
    { v: 1, asked: { "acct-1": "no" }, started: null, last: { account: "acct-1", at: 3, ok: true, wereOn: ["A"], wereOnMore: 0, signIns: [], theirs: [], filesKept: 0, left: [{ label: "L", error: "E" }] } });
  assert.deepEqual(onHereOffThere([{ name: "A", on: true, there: false }, { name: "B", on: true, there: true }, { name: "C", on: false, there: false }, { name: "", on: true, there: false }, null]), ["A"]);
  const many = Array.from({ length: NAMED_MAX + 7 }, (_, i) => ({ key: `routine:r${i}`, name: `Routine ${i}`, on: true, there: false }));
  const { copy } = setup({ checks: [okReport(many)] });
  await copy.start();
  assert.equal(copy.view().wereOn.length, NAMED_MAX);
  assert.equal(copy.view().wereOnMore, 7);
});

test("the offer's one line counts what a copy would carry now, and says nothing when this computer can't", async () => {
  const make = (counts) => createCloudCopy({ store: stored(), send: { copy: async () => sent(), checkCopy: async () => okReport() }, cloud: () => mine(), blocked: () => false, frozen: async () => false, bots: async () => 1, counts });
  assert.deepEqual(await make(async () => ({ bots: 3, chats: 41, automations: 5, more: "x" })).preview(), { bots: 3, chats: 41, automations: 5 });
  assert.equal(await make(async () => { throw new Error("no answer"); }).preview(), null);
  assert.equal(await make(undefined).preview(), null);
});

test("the count leaves out what a copy leaves: a bot switched off under \"Also on My Cloud\" or removed there, with its chats and automations", () => {
  const items = [{ key: "bot:ember", kind: "bot" }, { key: "bot:juno", kind: "bot" }, { key: "bot:gone", kind: "bot" }, { key: "skill:ember:notes", kind: "skill", bot: "ember" },
    { key: "routine:r1", kind: "routine", bot: "ember" }, { key: "routine:r2", kind: "routine", bot: "juno" }, { key: "webhook:w1", kind: "webhook", bot: "ember" },
    { key: "call:c1", kind: "call", bot: "gone" }, { key: "app-event:a1", kind: "app-event", bot: "ember" }, { key: "setting:profile", kind: "setting" }, null, { kind: "bot" }];
  const chats = [{ threadId: "t1", bot: "ember" }, { threadId: "t2", bot: "juno" }, { threadId: "t3", bot: "gone" }, { threadId: "t4" }, "x", { threadId: "t5", bot: "never-used" }];
  assert.deepEqual(countCopy(items, chats), { bots: 3, chats: 4, automations: 5 });
  assert.deepEqual(countCopy(items, chats, { off: { "bot:juno": "you", "bot:gone": "removed", "webhook:w1": "you" } }), { bots: 1, chats: 2, automations: 2 },
    "an off bot's chats and automations stay with it, an automation switched off by itself stays too, and so does the chat of a bot that is not going");
  assert.deepEqual(countCopy(null, undefined), { bots: 0, chats: 0, automations: 0 });
  // A later copy brings what is new: a bot and an automation My Cloud is not known to hold, and a chat with rows since it last went.
  const heads = [{ threadId: "t1", bot: "ember", last: 4, lastId: "m4" }, { threadId: "t2", bot: "juno", last: 2, lastId: "m2" }, { threadId: "t3", bot: "gone", last: 1, lastId: "m1" }, { threadId: "t6", bot: "ember", last: 1, lastId: "n1" }];
  assert.deepEqual(countCopy(items, heads, { sent: ["bot:ember", "bot:juno", "routine:r1", "webhook:w1", "skill:ember:notes"],
    chats: { t1: { after: 4, id: "m4" }, t2: { after: 1, id: "m1" }, t3: "removed" } }), { bots: 1, chats: 2, automations: 3 }, "t1 went whole, t3 was removed there; t2 has a new row and t6 never went");
});

test("in the app: the copy is there with moves off, only on this computer's page, and never for a computer with a move's journal in any phase", async () => {
  const handlers = new Map();
  let state = null, kept = null, asleep = false, carried = [];
  const described = [];
  const account = { id: "acct-1", email: "person@example.test" };
  const machine = { status: "ready", origin: CLOUD, moves: false };
  const main = installOneHome({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => null,
    cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => asleep }, file: () => "/nonexistent/cloud-send.json", window: () => null,
    localOrigin: () => "http://127.0.0.1:4100",
    fetch: async (url, init) => {
      if (String(url) !== `${CLOUD}/.well-known/openmausbot/environment`) return json({}, 404);
      described.push({ credentials: init?.credentials, background: init?.headers?.["x-omb-background"] });
      return json({ capabilities: { cloudHome: true, move: 1, copyChief: 1 } });
    },
    localRequest: async (route) => (route === "/api/bots?messages=0" ? json({ bots: [{ id: "maus", threadId: "t-maus", name: "MausBot", defaultBot: {}, messages: 3 }] }) : route === "/api/cloud-send?move=1" ? json({ items: carried }) : json({ frozen: false })),
    account: () => (state ? { state: () => state } : null),
    journalFile: () => "/nonexistent/one-home.json", tempRoot: () => "/nonexistent", journal: { read: () => kept, write: (value) => { kept = value; } },
    keep: { read: () => null, write: () => {} },
  });
  const ask = (channel, page, ...args) => handlers.get(channel)({ page }, ...args);
  try {
    for (const channel of ["cloud-copy:state", "cloud-copy:start", "cloud-copy:preview", "cloud-copy:decline", "cloud-copy:seen"]) {
      for (const page of [null, "cloud"]) assert.throws(() => ask(channel, page), /only available/u, `${channel} from ${page}`);
    }
    assert.deepEqual(ask("cloud-copy:state", "local"), { available: false, running: false, last: null }, "signed out");
    state = { status: "connected", account, entitlement: { plan: "pro", tier: "personal", status: "active" }, machine };
    assert.deepEqual(ask("cloud-copy:state", "local"), { available: true, running: false, last: null }, "a Cloud the move does not apply to");
    for (const phase of ["copy", "wait", "freeze", "final", "check", "switch", "done", "keeping", "home-again", "back"]) {
      kept = { v: 1, phase, cloud: { origin: CLOUD, account: "acct-1" } };
      assert.equal(ask("cloud-copy:state", "local").available, false, phase);
      assert.throws(() => ask("cloud-copy:start", "local"), { message: "This computer's bots can't be copied to My Cloud right now. Check that My Cloud is ready, then try again." }, phase);
      await main.copy.look();
      assert.equal(main.copy.view(), null, `no offer in ${phase}`);
    }
    assert.equal(kept.phase, "back", "the journal is never written by a copy");

    // A move the Admin paused before its switch froze nothing and switched nothing: that computer never moved, and copies.
    kept = { v: 1, phase: "copy", paused: true, cloud: { origin: CLOUD, account: "acct-1" } };
    assert.equal(ask("cloud-copy:state", "local").available, true, "paused before anything froze");
    // Asleep, My Cloud is not asked (that would start it), and the offer waits.
    asleep = true;
    await main.copy.look();
    assert.equal(main.copy.view(), null, "asleep: no offer yet");
    assert.deepEqual(described, [], "and not asked");
    asleep = false;
    await main.copy.look();
    assert.equal(main.copy.view(), null, "nothing a copy would carry: a MausBot nobody used stays out of it");
    assert.deepEqual(described, []);
    carried = [{ kind: "bot", key: "bot:maus", id: "maus", unspoken: true }];
    await main.copy.look();
    assert.equal(main.copy.view(), null, "nor for a MausBot the person was only introduced to");
    carried = [{ kind: "bot", key: "bot:maus", id: "maus" }, { kind: "skill", key: "skill:maus:notes", bot: "maus" }];
    await main.copy.look();
    assert.deepEqual(main.copy.view(), { phase: "offer" }, "MausBot alone, once it was used, is worth a copy");
    assert.deepEqual(described, [{ credentials: "omit", background: "1" }], "My Cloud's description was read once, as background work, signed out");
    await main.copy.look();
    await main.copy.look();
    assert.equal(described.length, 1, "and once it said yes, not again");
    // Asleep after its yes: still not asked, and the offer stays: pressing it is the person's own, as the button in Settings is.
    asleep = true;
    await main.copy.look();
    assert.deepEqual(main.copy.view(), { phase: "offer" });
    assert.equal(described.length, 1);
    asleep = false;
    kept = { v: 1, phase: "copy", paused: true, thaw: true, cloud: { origin: CLOUD, account: "acct-1" } };
    assert.equal(ask("cloud-copy:state", "local").available, false, "its freeze is not lifted yet");
    assert.equal(main.copy.view(), null, "and the offer is gone with it");
    kept = { v: 1, phase: "copy", cloud: { origin: CLOUD, account: "acct-1" } };
    assert.equal(ask("cloud-copy:state", "local").available, false, "going on again, the move holds this computer");
    for (const phase of ["wait", "freeze", "final", "check", "switch", "done"]) {
      kept = { v: 1, phase, paused: true, cloud: { origin: CLOUD, account: "acct-1" } };
      assert.equal(ask("cloud-copy:state", "local").available, false, `${phase} is never a paused move`);
    }
    // Paused after it froze this computer: the pause lifted the freeze and went back to "copy", but the move ran its
    // final pass, so it holds.
    kept = { v: 1, phase: "copy", paused: true, frozenAt: 5_000, startedAt: 4_000, cloud: { origin: CLOUD, account: "acct-1" } };
    assert.equal(ask("cloud-copy:state", "local").available, false, "paused after its final pass");
    assert.throws(() => ask("cloud-copy:start", "local"), /can't be copied to My Cloud right now/u);
    await main.copy.look();
    assert.equal(main.copy.view(), null, "and no offer");
  } finally { main.close(); }
});

test("in the app: My Cloud is asked at most once an hour until it says it knows a copy, and its answer that it is going to sleep holds background work", async () => {
  let clock = 1_000, answer = "asleep", asleep = false, holds = 0;
  const described = [];
  const state = { status: "connected", account: { id: "acct-1", email: "person@example.test" }, entitlement: { plan: "pro", tier: "personal", status: "active" }, machine: { status: "ready", origin: CLOUD, moves: false } };
  const main = installOneHome({
    ipcMain: { handle: () => {} }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => null,
    cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => asleep, hold: () => { holds++; asleep = true; } }, file: () => "/nonexistent/cloud-send.json", window: () => null,
    localOrigin: () => "http://127.0.0.1:4100", now: () => clock,
    fetch: async (url) => {
      if (String(url) !== `${CLOUD}/.well-known/openmausbot/environment`) return json({}, 404);
      described.push(answer);
      if (answer === "asleep") return new Response("", { status: 503, headers: { "x-omb-cloud-power": "asleep" } });
      return json({ capabilities: { cloudHome: true, move: 1, ...(answer === "yes" ? { copyChief: 1 } : {}) } });
    },
    localRequest: async (route) => (route === "/api/bots?messages=0" ? json({ bots: [{ id: "ember", threadId: "t-ember", name: "Ember", messages: 3 }] }) : route === "/api/cloud-send?move=1" ? json({ items: [{ kind: "bot", key: "bot:ember", id: "ember" }] }) : json({ frozen: false })),
    account: () => ({ state: () => state }),
    journalFile: () => "/nonexistent/one-home.json", tempRoot: () => "/nonexistent", journal: { read: () => null, write: () => {} },
    keep: { read: () => null, write: () => {} },
  });
  try {
    await main.copy.look();
    assert.equal(main.copy.view(), null);
    assert.deepEqual(described, ["asleep"]);
    assert.equal(holds, 1, "going to sleep: held, as the other background work is");
    asleep = false; answer = "no";
    for (let look = 0; look < 50; look++) {
      clock += 60_000;
      await main.copy.look();
    }
    assert.deepEqual(described, ["asleep"], "not asked again within the hour, however often the account is read");
    clock += KNOWS_AGAIN_MS;
    await main.copy.look();
    assert.deepEqual(described, ["asleep", "no"], "asked again after it");
    assert.equal(main.copy.view(), null, "a Cloud from before copies is not offered one");
    answer = "yes";
    clock += KNOWS_AGAIN_MS;
    await main.copy.look();
    assert.deepEqual(main.copy.view(), { phase: "offer" }, "updated, it is");
    clock += 10 * KNOWS_AGAIN_MS;
    await main.copy.look();
    assert.deepEqual(described, ["asleep", "no", "yes"], "and a yes is never asked again in this run");
    assert.equal(holds, 1);
  } finally { main.close(); }
});

test("in the app: a paused move that sent anything holds this computer; one paused before its first pass does not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-paused-"));
  const file = join(dir, "cloud-send.json");
  let home = { origin: CLOUD };
  const stateOf = (sendState, journal) => {
    if (sendState) writeFileSync(file, JSON.stringify(sendState)); else rmSync(file, { force: true });
    const handlers = new Map();
    const main = installOneHome({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => home,
      cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => file, window: () => null,
      localOrigin: () => "http://127.0.0.1:4100", fetch: async () => json({}, 404),
      localRequest: async (route) => (route === "/api/bots?messages=0" ? json({ bots: [{ id: "ember", threadId: "t-ember", name: "Ember", messages: 3 }] }) : route === "/api/cloud-send?move=1" ? json({ items: [{ kind: "bot", key: "bot:ember", id: "ember" }] }) : json({ frozen: false })),
      account: () => ({ state: () => ({ status: "connected", account: { id: "acct-1", email: "person@example.test" }, entitlement: { plan: "pro", tier: "personal", status: "active" }, machine: { status: "ready", origin: CLOUD, moves: false } }) }),
      journalFile: () => "/nonexistent/one-home.json", tempRoot: () => "/nonexistent", journal: { read: () => journal, write: () => {} }, keep: { read: () => null, write: () => {} },
    });
    try { return handlers.get("cloud-copy:state")({ page: "local" }); } finally { main.close(); }
  };
  const available = (sendState, journal) => stateOf(sendState, journal).available;
  const paused = { v: 1, phase: "copy", paused: true, startedAt: 4_000, cloud: { origin: CLOUD, account: "acct-1" } };
  try {
    assert.equal(available(null, paused), true, "paused before any pass");
    assert.equal(available({ v: 1, clouds: { [CLOUD]: { moved: 3_000 } } }, paused), true, "an earlier move's pass is not this move's");
    assert.equal(available({ v: 1, clouds: { [CLOUD]: { moved: 4_500 } } }, paused), false, "this move planned a pass: what differed is settled as My Cloud's");
    assert.equal(available({ v: 1, clouds: { "https://omb-u-2.fly.dev": { moved: 4_500 } } }, paused), true, "another Cloud's record says nothing of this one");
    assert.equal(available({ v: 1, clouds: { [CLOUD]: { moved: 4_500 } } }, null), true, "with no journal there is no move to hold it");
    // Settings is told when what holds the copy is a move that waits, which has no line of its own.
    assert.equal(stateOf({ v: 1, clouds: { [CLOUD]: { moved: 4_500 } } }, paused).held, true, "a paused move that sent");
    assert.equal(stateOf({ v: 1, clouds: { [CLOUD]: { moved: 4_500 } } }, { ...paused, frozenAt: 5_000 }).held, true, "a move paused after it froze");
    assert.equal(stateOf(null, paused).held, undefined, "a paused move that never sent holds nothing");
    assert.equal(stateOf({ v: 1, clouds: { [CLOUD]: { moved: 4_500 } } }, { ...paused, paused: undefined }).held, undefined, "a move going on says so in its own line");
    assert.equal(stateOf({ v: 1, clouds: { [CLOUD]: { moved: 4_500 } } }, null).held, undefined, "and with the journal gone nothing is held");
    // A record kept before the send wrote `moved`: a move's last whole pass, or the switches only a move records, say one ran.
    assert.equal(available({ v: 1, clouds: { [CLOUD]: { whole: { at: 4_200, reason: "move", result: {} } } } }, paused), false, "an older record whose last whole pass was the move's");
    assert.equal(available({ v: 1, clouds: { [CLOUD]: { whole: { at: 4_800, reason: "button", result: {} }, on: { "routine:r1": true } } } }, paused), false, "an older record with a move's switches");
    assert.equal(available({ v: 1, clouds: { [CLOUD]: { whole: { at: 4_800, reason: "button", result: {} }, sent: { "bot:ember": { soul: ["a", "a"] } } } } }, paused), true, "a send by the button is not a move");
    // The journal names its Cloud: the record is read for that one, whatever the window's home is just now.
    home = null;
    assert.equal(available({ v: 1, clouds: { [CLOUD]: { moved: 4_500 } } }, paused), false, "read by the journal's Cloud");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("with one bot and moves on the old move starts by itself, and the offer never comes up beside it", async () => {
  const handlers = new Map(), said = [];
  let kept = null;
  const state = { status: "connected", account: { id: "acct-1", email: "person@example.test" }, entitlement: { plan: "pro", tier: "personal", status: "active" }, machine: { status: "ready", origin: CLOUD, moves: true } };
  const main = installOneHome({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, cloudPage: (event) => event.page ?? null, server: () => null, home: () => null,
    cookieFetch: async () => json({}, 401), reconnect: async () => false, power: { asleep: () => false }, file: () => "/nonexistent/cloud-send.json",
    window: () => ({ isDestroyed: () => false, webContents: { on: () => {}, send: (channel, value) => { if (channel === "cloud-send:notice-changed") said.push(value?.copy?.phase ?? null); }, get mainFrame() { return { url: "http://127.0.0.1:4100/" }; } } }),
    localOrigin: () => "http://127.0.0.1:4100", fetch: async () => json({}, 404),
    localRequest: async (route) => (route === "/api/bots?messages=0" ? json({ bots: [{ id: "ember", threadId: "t-ember", name: "Ember", messages: 3 }] }) : route === "/api/cloud-send?move=1" ? json({ items: [{ kind: "bot", key: "bot:ember", id: "ember" }] }) : json({ frozen: false })),
    account: () => ({ state: () => state }),
    journalFile: () => "/nonexistent/one-home.json", tempRoot: () => "/nonexistent", journal: { read: () => kept, write: (value) => { kept = value; } },
    keep: { read: () => null, write: () => {} }, chooses: true,
  });
  try {
    const seen = () => { said.push(handlers.get("cloud-send:notice")({ page: "local" })?.copy?.phase ?? null); };
    const kicked = main.kick();
    for (let turn = 0; turn < 50; turn++) { seen(); await new Promise((resolve) => setImmediate(resolve)); }
    await kicked;
    await main.copy.look();
    seen();
    assert.equal(kept?.phase, "copy", "the move began");
    assert.ok(!said.includes("offer"), `the offer never showed: ${said.join(", ")}`);
    assert.equal(handlers.get("cloud-copy:state")({ page: "local" }).available, false);
  } finally { main.close(); }
});

test("the offer goes when a move's journal appears while it is being decided, or after it came up", async () => {
  const racing = setup({ onStep: () => {} });
  const bots = racing.world.bots;
  Object.defineProperty(racing.world, "bots", { get() { racing.world.blocked = true; return bots; } });
  await racing.copy.look();
  assert.equal(racing.copy.view(), null, "a move began while this computer was asked for its bots");

  const later = setup();
  await later.copy.look();
  assert.deepEqual(later.copy.view(), { phase: "offer" });
  later.world.blocked = true;
  assert.equal(later.copy.view(), null, "the move's own line says what happens now");

  const starts = createCloudCopy({ store: stored(), send: { copy: async () => sent(), checkCopy: async () => okReport() }, cloud: () => mine({ moves: true }), blocked: () => false, moveStarts: async () => true, frozen: async () => false, bots: async () => 1 });
  await starts.look();
  assert.equal(starts.view(), null, "the move is about to start by itself");
  assert.equal(starts.state().available, true, "the button is there until it has");
});
