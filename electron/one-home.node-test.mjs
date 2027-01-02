import assert from "node:assert/strict";
import test from "node:test";

import { arrivedCounts, CHECK_PASSES, COPY_RETRY_MS, createOneHome, FAILING_LINE_MS, FROZEN_RETRY_MAX_MS, FROZEN_RETRY_MS, HOME_RETRY_MS, INCOMPLETE, missingOf, QUIET_MS, switchOn } from "./one-home.mjs";
import { oneHomeCloud } from "./one-home-main.mjs";
import nativeText from "./native-text.cjs";

const CLOUD = "https://omb-t-1.fly.dev";
const HOUR = 60 * 60_000, DAY = 24 * HOUR;
/** How long after the move an older app deleted this computer's copy. */
const KEPT_MS = 30 * DAY;
const reply = (status, body = {}) => ({ ok: status < 400, status, body });

/**
 * One home with fakes on every side: the journal on disk (kept across "relaunches"), this computer's server (frozen or
 * not, and who is busy), the send (each pass and check, and which fail), My Cloud's owner sessions (every call it got),
 * the clock and its timers. `relaunch()` makes a new one-home over the same journal and server, as the app does after a
 * crash.
 */
function world({ cloud = {}, switches = { "routine:r1": true, "routine:r2": false, "webhook:w1": true, "call:c1": true }, checks = [], moves = [], busy = [], installation } = {}) {
  let journal = null, clock = 1_000_000, typedAt = 0;
  const timers = [];
  const w = {
    cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD, ready: true, moves: true, ended: false, paid: false, ...cloud },
    server: { frozen: false, freezes: 0, unfreezes: 0, forgot: 0 },
    passes: [], leaving: [], taken: null, moveAsks: [], checked: 0, cloudCalls: [], localCalls: [], lent: [], phone: { paired: true, stopped: 0, started: 0 }, opened: [], restarted: 0, brought: [],
    again: null, version: "0.1.121",
    get journal() { return journal; },
    set journal(value) { journal = value; },
    now: () => clock,
    advance(ms) { clock += ms; },
    type() { typedAt = clock; },
    async tick() {
      const due = timers.splice(0);
      for (const timer of due) timer.work();
      await w.home.kick();
    },
    make() {
      return createOneHome({
        journal: { read: () => structuredClone(journal), write: (value) => { journal = structuredClone(value); } },
        cloud: () => (w.cloud ? { ...w.cloud } : null),
        send: {
          async move(options) {
            w.passes.push(options?.final ? "final" : "copy");
            w.moveAsks.push(options ?? {});
            const failure = moves.shift();
            if (failure) throw failure;
          },
          // A check answers `true`/`false`, or a whole report (cloud-send.mjs `check`).
          async check() { w.checked++; const next = checks.shift(); return next && typeof next === "object" ? next : { ok: next ?? true }; },
          switches: () => switches,
          snapshot: () => ({ running: w.running ?? null, whole: { result: { notes: w.notes ?? [{ kind: "held", connection: "OpenRouter" }], failed: w.failed ?? [] } } }),
        },
        local: {
          async freeze() {
            const who = busy.shift();
            if (typeof who === "string") return { busy: who };
            if (who && typeof who === "object") return who;
            if (!w.server.frozen) w.server.freezes++;
            w.server.frozen = true;
            return { frozen: true };
          },
          async unfreeze() { if (w.server.frozen) w.server.unfreezes++; w.server.frozen = false; },
          frozen: async () => w.server.frozen,
          async leave(on) { w.leaving.push([on, w.passes.length]); return on && w.taken ? { busy: w.taken } : null; },
          async json(route) {
            if (route === "/api/cloud-connections") return { computer: { label: "MacBook Air" } };
            if (route.startsWith("/api/bots")) return { bots: [{ id: "b1", cwd: "/Users/p/code/shop" }, { id: "b2" }] };
            if (route === "/api/cloud-send/manifest") return { items: [{ key: "bot:b1", kind: "bot" }, { key: "bot:b2", kind: "bot" }, { key: "login:l1", kind: "login" }], conversations: [{ threadId: "t1" }], automations: [{ key: "routine:r1" }] };
            return {};
          },
          async call(method, route, body) { w.localCalls.push([method, route, body]); return reply(200); },
          async forget() { w.server.forgot++; },
        },
        async session() {
          return {
            async call(method, route, body) {
              w.cloudCalls.push([method, route, body]);
              if (route === "/api/cloud-send/manifest") return reply(200, { items: [{ key: "bot:b1", kind: "bot" }, { key: "bot:b2", kind: "bot" }, { key: "login:l1", kind: "login" }], conversations: [{ threadId: "t1" }], automations: [{ key: "routine:r1" }] });
              return w.cloudAnswer?.(method, route) ?? reply(200, { v: 1 });
            },
            async close() {},
          };
        },
        lend: async (projects) => { w.lent.push(projects); },
        phone: { paired: () => w.phone.paired, stop: async () => { w.phone.stopped++; }, start: async () => { w.phone.started++; } },
        openHome: () => w.opened.push("cloud"),
        openLocal: () => w.opened.push("local"),
        lastInput: () => typedAt,
        again: { bring: async () => { const next = w.again?.() ?? { later: 60_000 }; w.brought.push(next); return next; } },
        restart: () => { w.restarted++; },
        ...(installation ? { installation: async () => installation } : {}),
        version: w.version,
        now: () => clock,
        timers: { set: (work, ms) => { const timer = { work, ms }; timers.push(timer); return timer; }, clear: (timer) => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); } },
      });
    },
    failNext(error) { moves.push(error); },
    relaunch() { w.home?.close(); timers.splice(0); w.home = w.make(); return w.home; },
    switchedOn: () => w.cloudCalls.filter(([method]) => method === "PATCH").map(([, route]) => route),
  };
  w.advance(QUIET_MS + 1);
  w.home = w.make();
  return w;
}

test("a new buyer's move runs every phase and ends with home on My Cloud, this computer lent and its phone link left on", async () => {
  const w = world();
  await w.home.kick();
  assert.equal(w.journal.phase, "done");
  assert.deepEqual(w.passes, ["copy", "final"]);
  assert.equal(w.checked, 1);
  assert.equal(w.server.frozen, true, "this computer's copy stays frozen for good");
  assert.deepEqual(w.switchedOn().sort(), ["/api/calendar-calls/c1", "/api/routines/r1", "/api/webhooks/w1"], "only what was on here, and nothing off");
  assert.deepEqual(w.cloudCalls.find(([, route]) => route === "/api/cloud-send/arrived")?.[2], { v: 1, computer: "MacBook Air", webhooks: ["w1"], bots: ["b1", "b2"] });
  assert.deepEqual(w.lent, [["/Users/p/code/shop"]], "lent once, with each bot's own project folder");
  assert.equal(w.phone.stopped, 0, "a phone paired here hears from the frozen copy where its bots went, and reaches a workspace of this computer's own once one is open");
  assert.deepEqual(w.opened, ["cloud"]);
  assert.equal(w.home.away(), true);
  assert.deepEqual(w.home.view(), { phase: "done", at: w.journal.doneAt, counts: { bots: 2, skills: 0, logins: 1, onePassword: false, chats: 1, routines: 1 }, phone: true, held: ["OpenRouter"] });
  assert.equal(w.home.seen(), null, "the done line shows until it is closed");

  await w.relaunch().kick();
  assert.equal(w.lent.length, 1, "a relaunch lends nothing again");
  assert.equal(w.phone.stopped, 0);
  assert.equal(w.server.unfreezes, 0);
});

test("a bot another computer's move holds is waited for before anything is copied; then none may take one from here until this computer is home again", async () => {
  const w = world();
  w.taken = "Rover";
  await w.home.kick();
  assert.deepEqual([w.journal.phase, w.passes, w.server.freezes], ["copy", [], 0]);
  w.taken = null;
  await w.tick();
  assert.equal(w.journal.phase, "done");
  assert.deepEqual(w.leaving, [[true, 0], [true, 0], [true, 1]], "asked again just before this computer stops, and never taken back while home is My Cloud");
  w.cloud.ended = true;
  w.again = () => ({ deleted: true });
  await w.tick();
  assert.deepEqual([w.journal.phase, w.leaving.at(-1)[0]], ["back", false]);
  // One held when the last copy is done waits too: it was on its way here, and goes with the rest.
  const late = world({ busy: ["Scout"] });
  await late.home.kick();
  assert.equal(late.journal.phase, "wait");
  late.taken = "Rover";
  await late.tick();
  assert.deepEqual([late.journal.phase, late.server.freezes, late.home.view().waitingFor], ["wait", 0, "Rover"]);
  late.taken = null;
  await late.tick();
  assert.equal(late.journal.phase, "done");
});

test("a Cloud too old to take a move says My Cloud is updating, never that the move fails, and the move starts once it has", async () => {
  // Seen in the real app on Oct 22: a new app with a Cloud still on the older image, and the line said "Moving your bots to
  // My Cloud…" for good.
  const outdated = () => Object.assign(new Error("My Cloud is updating. Your bots move there by themselves when it's done."), { code: "outdated" });
  const w = world({ moves: [outdated(), outdated(), new Error("My Cloud did not answer.")] });
  await w.home.kick();
  assert.deepEqual(w.home.view(), { phase: "copy", updating: true });
  assert.equal(w.journal.failingSince, undefined, "My Cloud updating is not the move failing");
  assert.equal(w.journal.retryAt, w.now() + COPY_RETRY_MS[0]);
  w.advance(FAILING_LINE_MS + COPY_RETRY_MS[0]);
  await w.tick();
  assert.deepEqual(w.home.view(), { phase: "copy", updating: true }, "a day of it still says why, with nothing to try again");
  w.running = { reason: "move" };
  assert.deepEqual(w.home.view(), { phase: "copy" }, "a pass on its way is the move again");
  w.running = null;
  // Updated, My Cloud failed once in an ordinary way: the line is the move's own again.
  w.advance(COPY_RETRY_MS[1]);
  await w.tick();
  assert.deepEqual(w.home.view(), { phase: "copy" });
  assert.equal(w.journal.failingSince, w.now());
  w.advance(COPY_RETRY_MS[2]);
  await w.tick();
  assert.equal(w.journal.phase, "done");
  assert.equal(w.journal.updating, undefined);
});

test("the freeze waits for a quiet moment: nobody typing for 30 s, and no bot still working", async () => {
  const w = world({ busy: ["Scout", "Scout"] });
  w.type();
  await w.home.kick();
  assert.equal(w.journal.phase, "wait");
  assert.equal(w.server.freezes, 0, "never while the person types");
  w.advance(QUIET_MS);
  await w.tick();
  assert.equal(w.journal.phase, "wait");
  assert.deepEqual(w.home.view(), { phase: "wait", waitingFor: "Scout" });
  assert.equal(w.server.frozen, false);
  w.advance(5_000);
  await w.tick();
  w.advance(5_000);
  await w.tick();
  assert.equal(w.journal.phase, "done");
  assert.equal(w.server.freezes, 1);
});

test("the wait says what holds the move as the server names it, and claims no one before it has", async () => {
  // Each tick runs the move twice (its timer and the kick), so each answer comes twice.
  const signIn = { busy: "", what: "sign-in" }, room = { busy: "Launch room", what: "room" };
  const w = world({ busy: [signIn, signIn, room, room] });
  w.type();
  await w.home.kick();
  assert.deepEqual(w.home.view(), { phase: "wait" }, "nobody named yet: the person typed a moment ago");
  w.advance(QUIET_MS);
  await w.tick();
  assert.deepEqual(w.home.view(), { phase: "wait", waitingFor: "", waitingWhat: "sign-in" });
  w.advance(5_000);
  await w.tick();
  assert.deepEqual(w.home.view(), { phase: "wait", waitingFor: "Launch room", waitingWhat: "room" });
  w.advance(5_000);
  await w.tick();
  assert.equal(w.journal.phase, "done");
});

test("a check's log line names the rooms and conversations it found missing by id, never by name, and counts the rest", () => {
  const rooms = Array.from({ length: 12 }, (_, i) => ({ id: `room-${i}`, name: `Client ${i} pricing` }));
  const said = missingOf({ gaps: { items: [{ key: "bot:ember", kind: "bot", label: "Ember" }], rooms: rooms.slice(0, 3), conversations: ["t-1"], memory: [] },
    chats: [{ threadId: "t-2", missing: 1, unstamped: 0, path: "equal" }, { threadId: "t-3", missing: 0, unstamped: 0, path: "equal" }], attachments: [], secrets: { differs: [], missing: ["key:openrouter"] } });
  assert.equal(said, "1 items, 3 rooms (room-0, room-1, room-2), 1 conversations (t-1), 1 chat paths (t-2), 1 credentials");
  assert.doesNotMatch(said, /Client|Ember|openrouter/u);
  assert.equal(missingOf({ gaps: { rooms } }), "12 rooms (room-0, room-1, room-2, room-3, room-4, room-5, room-6, room-7, room-8, room-9, 2 more)");
  assert.equal(missingOf({}), "something");
});

test("a check that still finds things missing after three passes says so at once, naming what did not go and why", async () => {
  const w = world({ checks: [false, false, false] });
  w.failed = [{ key: "skill:b1:tidy", kind: "skill", label: "tidy", error: "OpenMausBot on this computer did not answer. Try again in a moment." },
    { key: "app-event:e1", kind: "app-event", label: "Reply to email", error: "This app automation stays on the computer it came from.", final: true }];
  await w.home.kick();
  assert.equal(w.journal.failure.code, "incomplete");
  assert.ok(w.now() - w.journal.failingSince < FAILING_LINE_MS, "not a day later");
  assert.deepEqual(w.home.view(), { phase: "copy", failing: { error: INCOMPLETE, items: [
    { label: "tidy", error: "OpenMausBot on this computer did not answer. Try again in a moment." },
    { label: "Reply to email", error: "This app automation stays on the computer it came from." }] } });
});

test("a move done while a connector stayed on this computer names it on the done line, with what it needs", async () => {
  const w = world();
  w.notes = [{ kind: "stayed", connection: "fetch", needs: "uvx" }, { kind: "stayed", connection: "easy" }, { kind: "held", connection: "OpenRouter" }];
  await w.home.kick();
  assert.equal(w.journal.phase, "done");
  assert.deepEqual(w.home.view().stayed, [{ name: "fetch", needs: "uvx" }, { name: "easy" }]);
  assert.deepEqual(w.home.view().held, ["OpenRouter"]);
  w.notes = [];
  assert.deepEqual(w.home.view().stayed, [{ name: "fetch", needs: "uvx" }, { name: "easy" }], "kept with the move, not read again");
});

/** A check that finds the same things missing on every pass: one attachment and one bot's memory note that sending again
 * never carries (a file gone from this computer, a note My Cloud can't keep). */
const stuckReport = (extra = {}) => ({ ok: false, gaps: { items: [], memory: [{ bot: "b1", path: "memory/notes.md" }], conversations: [] },
  chats: [{ threadId: "t1", missing: 2, unstamped: 0, path: "equal" }], attachments: ["a1.mp3"], secrets: { equal: [], differs: [], missing: [] },
  names: { b1: "Scout" }, owners: { t1: "b1" }, ...extra });

test("what sending again never carries stays on this computer once two tries ended the same way, and the rest moves", async () => {
  // Seen on a customer's PC (0.1.140): the check found the same things missing on every pass, so the move failed 94 times
  // in a week, freezing the computer each hour, and the line only said "Some of this computer's things did not reach My Cloud".
  const w = world({ checks: [stuckReport(), stuckReport(), stuckReport(), stuckReport(), stuckReport(), stuckReport()] });
  await w.home.kick();
  assert.equal(w.journal.phase, "copy", "the first try that ends this way still goes again: My Cloud may have been busy");
  assert.equal(w.journal.failure.code, "incomplete");
  assert.equal(w.journal.gaps, "1 memory, 1 chats (2 rows), 1 attachments");
  assert.equal(w.home.view().failing.error, INCOMPLETE, "the line says what happens next, not only that it failed");
  assert.equal(w.server.frozen, false);

  w.advance(FROZEN_RETRY_MS);
  await w.tick();
  assert.equal(w.journal.phase, "done", "the next try ending the same way moves the rest");
  assert.equal(w.server.frozen, true);
  assert.deepEqual(w.journal.left, [
    { label: "Scout", error: "One of its memory notes didn't reach My Cloud." },
    { label: "Scout", error: "Part of one chat didn't reach My Cloud." },
    { label: "An attachment", error: "It didn't reach My Cloud." },
  ]);
  assert.deepEqual(w.home.view().left, w.journal.left, "the done line says what stayed here");
  for (const key of ["gapKey", "gaps", "stuck", "frozenTries", "failure"]) assert.equal(w.journal[key], undefined, `${key} is cleared once done`);
});

test("a move keeps trying while sending again carries something, or something new goes missing", async () => {
  // Pass by pass the gaps shrink: sending again is working, so this is no reason to leave anything behind.
  const shrinking = world({ checks: [stuckReport(), stuckReport({ attachments: [] }), stuckReport({ attachments: [] }),
    stuckReport(), stuckReport({ attachments: [] }), stuckReport({ attachments: [] })] });
  shrinking.journal = { v: 1, phase: "copy", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, failure: { phase: "check", code: "incomplete", count: 3, since: 1, at: 1 } };
  await shrinking.relaunch().kick();
  assert.equal(shrinking.journal.phase, "copy");
  assert.equal(shrinking.journal.failure.code, "incomplete");

  // The try before found other things missing than this one: both go again.
  const other = world({ checks: [stuckReport(), stuckReport(), stuckReport()] });
  other.journal = { v: 1, phase: "copy", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, failure: { phase: "check", code: "incomplete", count: 1, since: 1, at: 1 }, gapKey: "not-these" };
  await other.relaunch().kick();
  assert.equal(other.journal.phase, "copy");
  assert.notEqual(other.journal.gapKey, "not-these");

  // A journal an older app wrote, failing this way with no gaps kept: the first try that ends the same way moves the rest.
  const older = world({ checks: [stuckReport(), stuckReport(), stuckReport()] });
  older.journal = { v: 1, phase: "copy", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, failure: { phase: "check", code: "incomplete", count: 94, since: 1, at: 1 }, tries: 94 };
  await older.relaunch().kick();
  assert.equal(older.journal.phase, "done");
  assert.equal(older.journal.left.length, 3);
});

test("a move that keeps failing frozen waits twice as long each time, up to half a day, so this computer is not stopped every hour", async () => {
  const w = world({ moves: Array.from({ length: 12 }, (_, at) => (at % 2 ? new Error("My Cloud could not add the chats.") : undefined)) });
  const waits = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    await w.tick();
    waits.push((w.journal.retryAt - w.now()) / FROZEN_RETRY_MS);
    w.advance(w.journal.retryAt - w.now());
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 12, 12]);
  assert.equal(FROZEN_RETRY_MAX_MS, 12 * FROZEN_RETRY_MS);
  assert.equal(w.server.freezes, 6, "one freeze a try, never more");
  await w.home.retry();
  assert.equal(w.server.freezes, 7, "Try again still goes at once");

  const unnamed = world({ checks: [false, false, false, false, false, false] });
  unnamed.journal = { v: 1, phase: "copy", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, failure: { phase: "check", code: "incomplete", count: 2, since: 1, at: 1 } };
  await unnamed.relaunch().kick();
  assert.equal(unnamed.journal.phase, "copy", "a check that can't say what it misses never leaves anything behind");
});

test("a move done without what My Cloud refused for good names it on the done line", async () => {
  const w = world();
  w.failed = [{ key: "app-event:e1", kind: "app-event", label: "Reply to email", error: "This app automation stays on the computer it came from.", final: true }];
  await w.home.kick();
  assert.equal(w.journal.phase, "done");
  assert.deepEqual(w.home.view().left, [{ label: "Reply to email", error: "This app automation stays on the computer it came from." }]);
  w.failed = [];
  assert.deepEqual(w.home.view().left, [{ label: "Reply to email", error: "This app automation stays on the computer it came from." }], "kept with the move, not read again");
});

test("a check that still fails after three passes lifts the freeze and tries again in an hour; a day of it shows Try again", async () => {
  const w = world({ checks: [false, false, false] });
  await w.home.kick();
  assert.equal(w.checked, CHECK_PASSES);
  assert.deepEqual(w.passes, ["copy", "final", "final", "final"]);
  assert.equal(w.journal.phase, "copy");
  assert.equal(w.server.frozen, false, "a failure never leaves this computer frozen");
  assert.equal(w.server.unfreezes, 1);
  assert.deepEqual(w.switchedOn(), [], "a failure never switches anything on");
  assert.equal(w.journal.retryAt, w.now() + FROZEN_RETRY_MS);
  await w.home.kick();
  assert.equal(w.passes.length, 4, "not before the hour is up");
  w.cloud.ready = false;
  await w.home.kick();
  w.cloud.ready = true;
  await w.home.kick();
  assert.equal(w.passes.length, 4, "not before the hour is up, even when My Cloud comes back: this computer is not frozen again sooner");

  w.advance(FROZEN_RETRY_MS);
  await w.tick();
  assert.equal(w.journal.phase, "done", "the next try goes through");
  assert.equal(w.server.frozen, true);

  const failing = world({ moves: Array.from({ length: 40 }, () => Object.assign(new Error("My Cloud did not answer."), { status: 503 })) });
  await failing.home.kick();
  assert.equal(failing.home.view().failing, undefined);
  for (let hour = 0; hour < 25; hour++) { failing.advance(FROZEN_RETRY_MS); await failing.tick(); }
  assert.ok(failing.now() - failing.journal.failingSince >= FAILING_LINE_MS);
  assert.deepEqual(failing.home.view(), { phase: "copy", failing: { error: "My Cloud did not answer." } });
  failing.journal.retryAt = failing.now() + FROZEN_RETRY_MS;
  await failing.home.retry();
  assert.ok(failing.passes.length > 25, "Try again goes now, not at the next hourly try");
});

test("a refusal My Cloud named by a serverError key reaches the failing line with that key beside its English", async () => {
  const named = () => Object.assign(new Error("Nothing personal comes into Acme."), { errorKey: "serverError.team.personalMove", errorParams: { team: "Acme" } });
  const w = world({ moves: Array.from({ length: 40 }, named) });
  await w.home.kick();
  for (let hour = 0; hour < 25; hour++) { w.advance(FROZEN_RETRY_MS); await w.tick(); }
  assert.deepEqual(w.home.view().failing, { error: "Nothing personal comes into Acme.", errorKey: "serverError.team.personalMove", errorParams: { team: "Acme" } });

  const other = world({ moves: Array.from({ length: 40 }, () => Object.assign(new Error("No."), { errorKey: "cloudHome.connect" })) });
  await other.home.kick();
  for (let hour = 0; hour < 25; hour++) { other.advance(FROZEN_RETRY_MS); await other.tick(); }
  assert.deepEqual(other.home.view().failing, { error: "No." }, "no key but a serverError one is kept");
});

test("a frozen pass the Admin refused for too many connections lifts the freeze and goes again in minutes, never an hour", async () => {
  // Seen in the real app on Oct 22: killed in the final pass and relaunched, the move's next owner session got 429 from the
  // Admin's pairing limit (10 a device in 10 minutes; every pass opens one), and the move waited an hour.
  const limited = new Error("Cloud request failed.", { cause: new Error("Cloud request failed.", { cause: Object.assign(new Error("Cloud request failed."), { status: 429 }) }) });
  const w = world({ moves: [undefined, limited] });
  await w.home.kick();
  assert.deepEqual(w.passes, ["copy", "final"]);
  assert.equal(w.journal.phase, "copy");
  assert.equal(w.server.frozen, false, "the freeze is lifted");
  assert.equal(w.journal.hourly, undefined);
  assert.equal(w.journal.retryAt, w.now() + COPY_RETRY_MS[0]);
  w.advance(COPY_RETRY_MS[0]);
  await w.tick();
  assert.equal(w.journal.phase, "done");
});

test("an app killed at any phase goes on from the journal: nothing is switched on twice, and nothing is lifted after the switch", async () => {
  for (const at of ["copy", "wait", "freeze", "final", "check", "switch"]) {
    const w = world();
    // The crash: the journal as it was written at `at`, the server as it was then, and a new app.
    w.journal = { v: 1, phase: at, cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD }, startedAt: 1, ...(at === "switch" ? { switched: { "routine:r1": true } } : {}) };
    w.server.frozen = ["freeze", "final", "check", "switch"].includes(at);
    await w.relaunch().kick();
    assert.equal(w.journal.phase, "done", at);
    assert.equal(w.server.frozen, true, at);
    assert.equal(w.server.unfreezes, 0, `${at}: a resumed move never lifts the freeze when nothing failed`);
    const routes = w.switchedOn();
    assert.equal(new Set(routes).size, routes.length, `${at}: each automation switched on once`);
    if (at === "switch") assert.ok(!routes.includes("/api/routines/r1"), "one switched on before the crash is not switched on again");
    if (at === "copy") assert.deepEqual(w.passes, ["copy", "final"], at);
    if (["wait", "freeze", "final"].includes(at)) assert.deepEqual(w.passes, ["final"], at);
    if (["check", "switch"].includes(at)) assert.deepEqual(w.passes, [], at);
  }
});

test("before the switch, moves switched off or a Cloud that ended lift the freeze; after it, only coming home does", async () => {
  const off = world();
  off.journal = { v: 1, phase: "final", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD } };
  off.server.frozen = true;
  off.cloud.moves = false;
  await off.relaunch().kick();
  assert.equal(off.server.frozen, false);
  assert.equal(off.journal.phase, "copy");
  assert.equal(off.home.view(), null, "nothing to say while moves are off");
  off.cloud.moves = true;
  await off.home.kick();
  assert.equal(off.journal.phase, "done", "it goes on when moves are back on");

  const ended = world();
  ended.journal = { v: 1, phase: "check", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD } };
  ended.server.frozen = true;
  ended.cloud.ended = true;
  await ended.relaunch().kick();
  assert.equal(ended.server.frozen, false);
  assert.equal(ended.journal, null);

  const gone = world();
  gone.journal = { v: 1, phase: "final", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD } };
  gone.server.frozen = true;
  gone.cloud.ready = false;
  await gone.relaunch().kick();
  assert.equal(gone.server.frozen, false, "a frozen computer never waits on a Cloud that isn't there");

  const never = world();
  never.server.frozen = true;
  await never.home.kick();
  assert.equal(never.journal, null, "a frozen server no move knows of is never moved or lifted");
  assert.equal(never.server.frozen, true);
});

test("when My Cloud ends after the move, this computer is home again at once, then brings My Cloud's changes back and switches on what was on there", async () => {
  const w = world();
  await w.home.kick();
  assert.equal(w.journal.phase, "done");
  w.cloud.ended = true;
  await w.home.kick();
  assert.equal(w.server.frozen, false, "home again at once");
  assert.equal(w.journal.phase, "home-again");
  assert.deepEqual(w.home.view(), { phase: "home-again" });
  assert.equal(w.phone.started, 1, "its phone link comes back");
  assert.deepEqual(w.opened, ["cloud", "local"]);
  assert.equal(w.home.away(), false);

  w.again = () => ({ restored: "restore-1", switches: { "routine:r1": true, "routine:r9": true, "webhook:w1": false } });
  w.advance(60_000);
  await w.tick();
  assert.equal(w.journal.phase, "back");
  assert.equal(w.restarted, 1, "the app opens again to finish the restore");
  await w.relaunch().kick();
  assert.deepEqual(w.localCalls.map(([method, route, body]) => [method, route, body]).sort(), [["PATCH", "/api/routines/r1", { enabled: true }], ["PATCH", "/api/routines/r9", { enabled: true }],
    ["POST", "/api/cloud-send/home", { v: 1, restore: w.journal.restoreId }]], "and the bots whose webhooks moved say their address is here again");
  assert.equal(w.journal.switchBack, undefined);
  assert.deepEqual(w.home.view(), { phase: "back" });
  w.home.seen();
  assert.equal(w.home.view(), null);

  const deleted = world();
  await deleted.home.kick();
  deleted.cloud.ended = true;
  deleted.again = () => ({ deleted: true });
  await deleted.home.kick();
  assert.deepEqual(deleted.home.view(), { phase: "back", lost: true });
});

test("an ended Cloud whose backup can't be taken is asked again every few minutes, with what failed kept for the Admin", async () => {
  const w = world();
  await w.home.kick();
  w.cloud.ended = true;
  w.again = () => { throw new Error("My Cloud's backup could not be downloaded."); };
  await w.home.kick();
  const waits = [];
  for (let failure = 1; failure <= 4; failure++) {
    assert.equal(w.journal.phase, "home-again");
    assert.deepEqual([w.journal.error, w.journal.tries, w.journal.failure.phase], ["My Cloud's backup could not be downloaded.", failure, "home_again"]);
    waits.push(w.journal.retryAt - w.now());
    w.advance(w.journal.retryAt - w.now());
    if (failure === 4) w.again = () => ({ restored: "restore-1", switches: {} });
    await w.tick();
  }
  // This computer is open again from the start: its own copy is not left waiting longer each time for what My Cloud had.
  assert.deepEqual(waits, [HOME_RETRY_MS[0], HOME_RETRY_MS[0], HOME_RETRY_MS[0], HOME_RETRY_MS[0]]);
  assert.equal(w.journal.phase, "back");
  assert.deepEqual([w.journal.error, w.journal.tries, w.journal.failingSince, w.journal.failure], [undefined, undefined, undefined, undefined]);
});

test("another account's Cloud never moves this computer's copy, nor lifts its freeze once the move is done", async () => {
  const w = world();
  await w.home.kick();
  w.cloud.account = "acct-2";
  w.cloud.ended = true;
  await w.home.kick();
  assert.equal(w.journal.phase, "done");
  assert.equal(w.server.frozen, true);

  const fresh = world();
  fresh.journal = { v: 1, phase: "copy", cloud: { origin: CLOUD, account: "acct-1", machine: CLOUD } };
  fresh.cloud.account = "acct-2";
  await fresh.relaunch().kick();
  assert.deepEqual(fresh.passes, []);
});

test("a newer app tops up once from the frozen copy, which is never deleted: not 30 days after the move, nor years, with My Cloud paid for", async () => {
  const w = world();
  await w.home.kick();
  w.version = "0.1.122";
  await w.relaunch().kick();
  assert.deepEqual(w.passes, ["copy", "final", "final"]);
  await w.relaunch().kick();
  assert.equal(w.passes.length, 3, "once per version");

  w.cloud.paid = true;
  await w.home.kick();
  assert.equal(w.server.forgot, 0);
  // The hourly look an older app took once the 30 days were over, a relaunch, and a year on: the copy is still there.
  for (const wait of [KEPT_MS + DAY, HOUR, HOUR, 365 * DAY]) {
    w.advance(wait);
    await w.home.kick();
    await w.relaunch().kick();
    assert.equal(w.server.forgot, 0, "this computer's copy is never deleted by itself");
    assert.equal(w.journal.forgot, undefined);
    assert.equal(w.journal.phase, "done");
    assert.equal(w.server.frozen, true);
  }
});

test("a computer whose delete was due under an older app, and had not run, keeps its copy and comes home as any other", async () => {
  const w = world();
  await w.home.kick();
  w.cloud.paid = true;
  w.advance(KEPT_MS + 5 * DAY);
  await w.relaunch().kick();
  assert.equal(w.server.forgot, 0);
  assert.equal(w.journal.forgot, undefined);

  w.cloud.ended = true;
  w.again = () => ({ restored: "restore-1", switches: {} });
  await w.home.kick();
  assert.equal(w.server.forgot, 0);
  assert.equal(w.server.frozen, false, "its own copy opens again");
  assert.equal(w.journal.phase, "back");
});

test("when My Cloud ends after this computer's copy was deleted, My Cloud's backup still comes home here", async () => {
  // An older app deleted this computer's copy 30 days after the move and wrote `forgot` in the journal.
  const w = world();
  await w.home.kick();
  w.cloud.paid = true;
  w.journal = { ...w.journal, forgot: true };
  w.advance(KEPT_MS);
  await w.relaunch().kick();
  assert.equal(w.server.forgot, 0, "nothing is deleted again");
  assert.equal(w.journal.forgot, true);
  assert.equal(w.journal.phase, "done");
  w.version = "0.1.999";
  await w.relaunch().kick();
  assert.deepEqual(w.passes, ["copy", "final"], "an emptied copy has nothing to top up from");

  w.cloud.ended = true;
  w.again = () => ({ restored: "restore-1", switches: { "routine:r1": true } });
  await w.home.kick();
  assert.equal(w.brought.length, 1, "the deleted copy's bots are taken from My Cloud while the Admin still holds it");
  assert.equal(w.journal.phase, "back");
  assert.equal(w.journal.lost, undefined);
  assert.equal(w.journal.restoreId, "restore-1");
  assert.equal(w.restarted, 1, "the app opens again to finish the restore");

  const deleted = world();
  await deleted.home.kick();
  deleted.cloud.paid = true;
  deleted.journal = { ...deleted.journal, forgot: true };
  deleted.advance(KEPT_MS);
  await deleted.relaunch().kick();
  deleted.cloud.ended = true;
  deleted.again = () => ({ deleted: true });
  await deleted.home.kick();
  assert.deepEqual(deleted.home.view(), { phase: "back", lost: true }, "only a Cloud with nothing left to bring leaves it lost");
});

test("a top-up after the move is done never sends workspace files, and a failed one retries the same way", async () => {
  const w = world();
  await w.home.kick();
  assert.deepEqual(w.moveAsks, [{}, { final: true }], "the move itself still carries the files");

  w.version = "0.1.122";
  await w.relaunch().kick();
  assert.deepEqual(w.moveAsks.at(-1), { final: true, files: false });
  assert.equal(w.journal.version, "0.1.122");
  await w.relaunch().kick();
  assert.equal(w.moveAsks.length, 3, "once per version");

  w.cloud.paid = false;
  w.advance(KEPT_MS);
  w.version = "0.1.123";
  await w.relaunch().kick();
  assert.equal(w.server.forgot, 0, "this computer's copy is never deleted");
  assert.deepEqual(w.moveAsks.at(-1), { final: true, files: false }, "the old files are still not sent");

  const again = world();
  await again.home.kick();
  again.version = "0.1.122";
  again.failNext(new Error("offline"));
  await again.relaunch().kick();
  assert.equal(again.journal.version, "0.1.121", "a failed top-up does not count as made");
  again.advance(60 * 60_000);
  await again.tick();
  assert.equal(again.journal.version, "0.1.122");
  assert.deepEqual(again.moveAsks.slice(-2), [{ final: true, files: false }, { final: true, files: false }]);
});

test("a wait longer than the longest is over: this computer's clock was set back since it began", async () => {
  for (const [wait, went] of [[365 * 24 * 60 * 60_000, true], [FROZEN_RETRY_MAX_MS + 1, true], [FROZEN_RETRY_MAX_MS, false]]) {
    const w = world();
    await w.home.kick();
    w.version = "0.1.122";
    w.journal = { ...w.journal, retryAt: w.now() + wait };
    await w.relaunch().kick();
    assert.deepEqual([w.journal.version, w.journal.retryAt], went ? ["0.1.122", undefined] : ["0.1.121", w.now() + wait]);
  }
});

test("one home reads the Admin's word: a ready Cloud the account may move to, and a held one that ended", () => {
  const state = (machine, extra = {}) => ({ status: "connected", account: { id: "acct-1" }, entitlement: { status: "active" }, machine, ...extra });
  assert.equal(oneHomeCloud({ status: "signed-out" }), null);
  assert.deepEqual(oneHomeCloud(state({ status: "ready", origin: CLOUD, moves: true })), { origin: CLOUD, account: "acct-1", machine: CLOUD, ready: true, moves: true, ended: false, paid: true, verified: true });
  assert.equal(oneHomeCloud(state({ status: "ready", origin: CLOUD })).moves, false, "no move unless the Admin lets this account move");
  const single = oneHomeCloud(state({ status: "ready", origin: CLOUD, botMoves: true }));
  assert.deepEqual([single.moves, single.botMoves], [false, true], "single bots may go, and the move of everything still has no word for it");
  assert.equal(oneHomeCloud({ ...state({ status: "ready", origin: CLOUD, botMoves: true }), status: "unavailable" }).botMoves, undefined);
  assert.equal(oneHomeCloud(state({ status: "stopped", hold: { until: 5 } })).ended, true);
  assert.equal(oneHomeCloud(state({ status: "stopped" })).ended, false, "stopped alone is not ended");
  assert.equal(oneHomeCloud(state({ status: "ready", origin: CLOUD }, { trial: { state: "active" } })).paid, false);
  assert.equal(oneHomeCloud({ ...state({ status: "ready", origin: CLOUD, moves: true }), status: "unavailable" }).ready, false);
  const team = [{ id: "team-acme", name: "Acme", role: "owner", machine: { status: "ready", origin: "https://omb-t-2.fly.dev", moves: true } }];
  assert.deepEqual(oneHomeCloud(state(undefined, { entitlement: { plan: "pro", tier: "team", status: "active" }, teams: team })),
    { origin: null, account: "acct-1", machine: null, ready: false, moves: false, ended: false, paid: false, verified: true }, "a Team plan has no My Cloud: nothing moves, and nothing here counts as paid for");
});

test("automations switch on through their own routes, and the done line counts only what both sides hold", () => {
  assert.deepEqual(switchOn("routine:r1"), { method: "PATCH", route: "/api/routines/r1", body: { enabled: true } });
  assert.deepEqual(switchOn("call:c1"), { method: "PATCH", route: "/api/calendar-calls/c1", body: {} });
  assert.deepEqual(switchOn("app-event:a1"), { method: "PATCH", route: "/api/app-triggers/a1", body: { enabled: true } });
  assert.equal(switchOn("bot:b1"), null);
  assert.deepEqual(arrivedCounts({ items: [{ key: "bot:a", kind: "bot" }, { key: "bot:b", kind: "bot" }, { key: "1password", kind: "1password" }], conversations: [{ threadId: "t1" }, { threadId: "t2" }] },
    { items: [{ key: "bot:a", kind: "bot" }, { key: "1password", kind: "1password" }], conversations: [{ threadId: "t1" }] }),
  { bots: 1, skills: 0, logins: 0, onePassword: true, chats: 1, routines: 0 });
});

test("a move left off while My Cloud was away goes on as soon as it is back; a switch that fails waits before it tries again", async () => {
  const w = world({ moves: [Object.assign(new Error("My Cloud did not answer."), { status: 503 })] });
  await w.home.kick();
  assert.equal(w.journal.phase, "copy");
  assert.ok(w.journal.retryAt > w.now());
  await w.home.kick();
  assert.deepEqual(w.passes, ["copy"], "not again at once, however often the app looks");
  w.cloud.ready = false;
  await w.home.kick();
  w.cloud.ready = true;
  await w.home.kick();
  assert.equal(w.journal.phase, "done", "it goes on as soon as My Cloud is back");

  const s = world();
  let refusing = true;
  s.cloudAnswer = (method) => (refusing && method === "PATCH" ? reply(503, { error: "Bad gateway" }) : null);
  await s.home.kick();
  assert.equal(s.journal.phase, "switch");
  const tried = s.switchedOn().length;
  await s.home.kick();
  await s.home.kick();
  assert.equal(s.switchedOn().length, tried, "each look of the app is not another try");
  refusing = false;
  s.advance(2 * 60_000 + 1);
  await s.tick();
  assert.equal(s.journal.phase, "done");
  assert.equal(s.server.unfreezes, 0, "never lifted after the switch");
});

test("turning the switch back while the bots are on their way home is refused in the app's language", () => {
  const journal = { v: 1, phase: "keeping", offThere: true, cloud: { origin: "https://omb-u-1.fly.dev", account: "acct-1" } };
  const home = (t) => createOneHome({ journal: { read: () => journal, write: () => {} }, cloud: () => null, send: {}, local: {}, session: async () => ({}), keep: { read: () => null, write: () => {} }, ...(t ? { t } : {}) });
  assert.throws(() => home().keep(false), { message: "This computer's bots are on their way back. Try again once they're here." });
  const { t } = nativeText.createNativeText({ saved: "pt-br" });
  assert.throws(() => home(t).keep(false), { message: "Os bots deste computador estão voltando. Tente novamente quando eles chegarem." });
});

test("a bot that came back from My Cloud: its line there is held before the first pass, let go of when a pass fails, and live once this computer is frozen", async () => {
  const w = world({ installation: "me" }), asked = [];
  let line = { state: "moved", at: 1, team: { id: "computer-me", name: "MacBook Air" } };
  w.cloudAnswer = (method, route) => {
    if (route === "/api/bots?messages=0") return reply(200, { bots: [{ id: "b1", ...(line ? { movedTo: line } : {}) }] });
    if (route !== "/api/bot-moves/b1" && route !== "/api/cloud-send/arrived") return null;
    if (method === "GET") return reply(200, { movedTo: line });
    const state = w.cloudCalls.at(-1)[2]?.state;
    asked.push([state ?? `${method} ${route}`, w.passes.length, w.server.frozen]);
    if (method === "DELETE") line = { ...line, state: "moved", back: undefined };
    else if (state === "returning") line = { ...line, state: "moving", back: true };
    else if (state === "arrived") line = null;
    return reply(200);
  };
  w.failNext(new Error("My Cloud did not answer."));
  await w.home.kick();
  assert.deepEqual(asked, [["returning", 0, false], ["DELETE /api/bot-moves/b1", 1, false]]);
  assert.equal(w.journal.lines, undefined);
  asked.length = 0;
  w.advance(HOUR);
  await w.tick();
  assert.equal(w.journal.phase, "done");
  assert.deepEqual(asked, [["returning", 1, false], ["arrived", 3, true], ["POST /api/cloud-send/arrived", 3, true]]);
  assert.equal(w.journal.lines, undefined);
});
