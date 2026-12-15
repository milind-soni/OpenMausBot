import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CUSTOM_SECRET_TARGET } from "../../shared/credential-request.ts";
import type { Notification } from "../../shared/notification.ts";
import type { SecretRequestCardData } from "../../shared/wire.ts";
import { NEEDS_YOU_WINDOW_MS } from "../../shared/today.ts";
import { DATA_DIR } from "../config.ts";
import { Store, type BotRecord, type Message } from "../store.ts";
import { createPersonWaits, restingRoutineAsk } from "./person-waits.ts";

const SECRET: SecretRequestCardData = { target: CUSTOM_SECRET_TARGET, label: "Mailbox password", description: "desc", reason: "To read the mail.", placeholder: "", helpUrl: "", requestKey: "k", delivery: "ref" };
const SIGN_IN = { url: "https://example.com", site: "example.com", place: "browser", reason: "The dashboard is behind a login." } as const;
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture(now?: () => number) {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const sent: Notification[] = [];
  const known = new Set<string>();
  const elsewhere: string[] = [];
  const resumed: string[] = [];
  const held = new Set<string>();
  const waits = createPersonWaits({ store, now, notify: (notification) => { if (notification) sent.push(notification); }, threadsWithCards: () => [...known], heldElsewhere: (threadId) => held.has(threadId),
    waitingElsewhere: (threadId, wait, asker) => elsewhere.push(`open ${threadId} ${wait.messageId} ${wait.kind} ${wait.label} ${asker.name}`),
    waitSettled: (threadId, messageId) => elsewhere.push(`settled ${threadId} ${messageId}`),
    waitResumed: (threadId, messageId) => resumed.push(`${threadId} ${messageId}`) });
  const bot = store.createBot({ name: "Postie" });
  const thread = store.createTask(bot.id, "Work", false)!.threadId;
  const task = () => store.taskByThread(bot.id, thread)!;
  const card = (patch: Record<string, unknown> = {}) => store.appendMessage(thread, { role: "bot", kind: "secret", text: "enter it", secret: { ...SECRET, ...patch } });
  return { store, waits, sent, known, held, bot, thread, task, card, elsewhere, resumed };
}

/** The saved state a restart reads back: a conversation, its card rows and its activity, with no person-wait watching yet. */
function savedBeforeRestart() {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = store.createBot({ name: "Postie" });
  const thread = store.createTask(bot.id, "Work", false)!.threadId;
  const task = () => store.taskByThread(bot.id, thread)!;
  const card = (patch: Record<string, unknown> = {}) => store.appendMessage(thread, { role: "bot", kind: "secret", text: "enter it", secret: { ...SECRET, ...patch } });
  const restart = (held = false) => createPersonWaits({ store, notify: () => {}, threadsWithCards: () => [thread], heldElsewhere: () => held }).boot();
  return { store, bot, thread, task, card, restart };
}

describe("a conversation resting on the person", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("waits on the person with no turn running, while the card is open", () => {
    const { store, bot, thread, task, card } = fixture();
    const asked = card();
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
    expect(store.bot(bot.id)).toMatchObject({ activity: "waiting-on-you", busy: false });
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, provided: true } });
    expect(task()).toMatchObject({ activity: "idle", busy: false });
    expect(store.bot(bot.id)).toMatchObject({ activity: "idle", busy: false });
  });

  it.each([
    ["saved", { provided: true }],
    ["declined", { dismissed: true }],
    ["replaced", { superseded: true }],
    ["stopped", { stopped: true }],
  ])("stops counting a card that was %s", (_name, settled) => {
    const { store, thread, task, card } = fixture();
    const asked = card();
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, ...settled } });
    expect(task().activity).toBe("idle");
  });

  it("keeps a running turn's own state, and comes back to waiting when it ends", () => {
    const { store, bot, thread, task, card } = fixture();
    store.setTaskActivity(bot.id, thread, "working");
    card();
    expect(task()).toMatchObject({ activity: "working", busy: true });
    store.setTaskActivity(bot.id, thread, "idle");
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
    store.setTaskActivity(bot.id, thread, "working");
    expect(task()).toMatchObject({ activity: "working", busy: true });
    store.setTaskActivity(bot.id, thread, "idle");
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
  });

  it("leaves a card saved during a running turn idle at the turn's end", () => {
    const { store, bot, thread, task, card } = fixture();
    store.setTaskActivity(bot.id, thread, "working");
    const asked = card();
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, provided: true } });
    store.setTaskActivity(bot.id, thread, "idle");
    expect(task()).toMatchObject({ activity: "idle", busy: false });
  });

  it("does not clear waiting-on-you that a sign-in resume wait set when no card wait just ended", () => {
    const { store, waits, bot, thread, task, known, held } = fixture();
    store.setTaskActivity(bot.id, thread, "waiting-on-you", true);
    known.add(thread);
    held.add(thread);
    waits.boot();
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
  });

  it("after a restart with an open card, answering the card leaves waiting-on-you", () => {
    const { store, bot, thread, task, card, restart } = savedBeforeRestart();
    const asked = card();
    store.setTaskActivity(bot.id, thread, "waiting-on-you", true);
    restart();
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, provided: true } });
    expect(task()).toMatchObject({ activity: "idle", busy: false });
    expect(store.bot(bot.id)).toMatchObject({ activity: "idle", busy: false });
  });

  it("after a restart that read every activity back as idle, an open card waits again and answering it clears", () => {
    const { store, thread, task, card, restart } = savedBeforeRestart();
    const asked = card();
    restart();
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, provided: true } });
    expect(task()).toMatchObject({ activity: "idle", busy: false });
  });

  it("clears a stale waiting-on-you at a restart when its card was answered and no sign-in waits behind it", () => {
    const { store, bot, thread, task, card, restart } = savedBeforeRestart();
    card({ provided: true });
    store.setTaskActivity(bot.id, thread, "waiting-on-you", true);
    restart();
    expect(task()).toMatchObject({ activity: "idle", busy: false });
  });

  it("keeps a sign-in wait's waiting-on-you at a restart, and answering a card beside it does not clear it", () => {
    const { store, bot, thread, task, card, restart } = savedBeforeRestart();
    const asked = card();
    store.setTaskActivity(bot.id, thread, "waiting-on-you", true);
    restart(true);
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, provided: true } });
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
  });

  it("does not clear sign-in waiting-on-you when a later routine question settles on the same thread", () => {
    const { store, waits, bot, thread, task } = fixture();
    store.setTaskActivity(bot.id, thread, "waiting-on-you", true);
    const asked = store.appendMessage(thread, {
      role: "bot", kind: "text", text: "Which inbox?",
      automation: { routineId: "r1", runId: "run-1", name: "Check", trigger: "schedule", executionThreadId: "e1", scheduledFor: 1, needsYou: true },
    });
    expect(waits.waiting().some((wait) => wait.messageId === asked.id)).toBe(true);
    store.appendMessage(thread, {
      role: "bot", kind: "text", text: "All clear",
      automation: { routineId: "r1", runId: "run-2", name: "Check", trigger: "schedule", executionThreadId: "e1", scheduledFor: 2 },
    });
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
  });

  it("reads a running turn's approval but does not rest on it", () => {
    const { store, waits, thread, task } = fixture();
    store.appendMessage(thread, { role: "bot", kind: "options", card: { title: "Allow", options: ["Allow"], requestId: "r", tool: "Bash" } as never });
    expect(waits.open(thread)).toMatchObject({ kind: "approval" });
    expect(task().activity).toBe("idle");
  });

  it("lists every conversation resting on the person by its card's kind, newest first, for an inbox", () => {
    const { store, waits, bot, thread, card } = fixture();
    const room = store.createGroup("Launch", [bot.id]);
    const password = card();
    const signIn = store.appendMessage(room.threadId, { role: "bot", kind: "signin", text: "sign in", at: password.at + 1, from: { botId: bot.id, name: bot.name, color: bot.color }, signIn: { ...SIGN_IN } });
    expect(waits.waiting()).toEqual([
      expect.objectContaining({ kind: "sign-in", label: "example.com", threadId: room.threadId, botId: bot.id, messageId: signIn.id }),
      expect.objectContaining({ kind: "password", label: "Mailbox password", threadId: thread, botId: bot.id, messageId: password.id }),
    ]);
    store.patchMessage(thread, password.id, { secret: { ...SECRET, provided: true } });
    expect(waits.waiting().map((wait) => wait.kind)).toEqual(["sign-in"]);
  });

  it("stops waiting on a card once it is older than the Needs you window, though a turn ends after that", () => {
    let clock = Date.now();
    const { store, waits, bot, thread, task, card } = fixture(() => clock);
    const asked = card();
    expect(store.bot(bot.id)?.activity).toBe("waiting-on-you");
    clock = asked.at + NEEDS_YOU_WINDOW_MS + 1;
    const other = store.createTask(bot.id, "From a teammate", false)!.threadId;
    store.setTaskActivity(bot.id, other, "working");
    store.setTaskActivity(bot.id, other, "idle");
    expect(task()).toMatchObject({ activity: "idle", busy: false });
    expect(store.bot(bot.id)?.activity).toBe("idle");
    expect(waits.waiting().map((wait) => wait.threadId)).not.toContain(thread);
  });

  it("drops a closed thread's copied question from the inbox wait, and the same card waits again when it reopens", () => {
    const { store, waits, known, bot, thread, task } = fixture();
    const asked = store.appendMessage(thread, {
      role: "bot", kind: "options", text: "Which?",
      card: { title: "Which?", subtitle: "", options: [], requestId: "r1", requestType: "question" },
      automation: {
        routineId: "routine-1", runId: "run-1", name: "Weekly report", trigger: "schedule",
        executionThreadId: "exec-1", scheduledFor: 1, needsYou: true, copyOf: "original-card",
      },
    });
    expect(waits.waiting().map((wait) => wait.messageId)).toContain(asked.id);
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
    store.setTaskClosedBy(bot.id, thread, { botId: bot.id, name: bot.name, at: Date.now() });
    expect(waits.waiting().map((wait) => wait.messageId)).not.toContain(asked.id);
    expect(task()).toMatchObject({ activity: "idle", busy: false });
    known.add(thread);
    waits.boot();
    expect(waits.waiting().map((wait) => wait.messageId)).not.toContain(asked.id);
    expect(task()).toMatchObject({ activity: "idle", busy: false });
    store.setTaskClosedBy(bot.id, thread, null);
    expect(waits.waiting().map((wait) => wait.messageId)).toContain(asked.id);
  });

  it("shows a card asked in a room on the room's thread", () => {
    const { store, bot } = fixture();
    const room = store.createGroup("Launch", [bot.id]);
    const asked = store.appendMessage(room.threadId, { role: "bot", kind: "secret", text: "enter it", from: { botId: bot.id, name: bot.name, color: bot.color }, secret: { ...SECRET } });
    expect(store.groupTaskByThread(room.id, room.threadId)?.activity).toBe("waiting-on-you");
    expect(Boolean(store.bot(bot.id)?.busy)).toBe(false);
    store.patchMessage(room.threadId, asked.id, { secret: { ...SECRET, provided: true } });
    expect(store.groupTaskByThread(room.id, room.threadId)?.activity).toBeUndefined();
  });

  it("drops a room question after the person tags the asking bot, without settling another bot's question", () => {
    const { store, bot } = fixture();
    const pepper = store.createBot({ name: "Pepper" });
    const room = store.createGroup("Launch", [bot.id, pepper.id]);
    const asked = store.appendMessage(room.threadId, {
      role: "bot", kind: "options", text: "Which page?", from: { botId: bot.id, name: bot.name, color: bot.color },
      card: { title: "Which page?", subtitle: "", options: [], requestId: "room-q", requestType: "question" },
    });
    const other = store.appendMessage(room.threadId, {
      role: "bot", kind: "options", text: "Which date?", from: { botId: pepper.id, name: pepper.name, color: pepper.color },
      card: { title: "Which date?", subtitle: "", options: [], requestId: "other-q", requestType: "question" },
    });
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: `@${bot.name} use the landing page` });
    expect(store.groupTaskByThread(room.id, room.threadId)?.activity).toBe("waiting-on-you");
    store.patchMessage(room.threadId, other.id, { card: { title: "Which date?", subtitle: "", options: [], requestId: "other-q", requestType: "question", answered: "answer" } });
    expect(store.groupTaskByThread(room.id, room.threadId)?.activity).toBeUndefined();
    expect(asked.card?.answered).toBeUndefined();
  });

  it("drops a closed group task's question and restores it when the task reopens", () => {
    const { store, bot } = fixture();
    const room = store.createGroup("Launch", [bot.id]);
    store.appendMessage(room.threadId, {
      role: "bot", kind: "options", text: "Which page?", from: { botId: bot.id, name: bot.name, color: bot.color },
      card: { title: "Which page?", subtitle: "", options: [], requestId: "room-q", requestType: "question" },
    });
    expect(store.groupTaskByThread(room.id, room.threadId)?.activity).toBe("waiting-on-you");
    store.patchGroupTask(room.id, room.threadId, { closed: { at: Date.now(), by: { kind: "bot", id: bot.id, name: bot.name } } });
    expect(store.groupTaskByThread(room.id, room.threadId)?.activity).toBeUndefined();
    store.patchGroupTask(room.id, room.threadId, { closed: null });
    expect(store.groupTaskByThread(room.id, room.threadId)?.activity).toBe("waiting-on-you");
  });

  it("follows the branch the person is on", () => {
    const { store, thread, task, card } = fixture();
    const before = store.appendMessage(thread, { role: "user", kind: "text", text: "start" });
    const asked = card();
    expect(task().activity).toBe("waiting-on-you");
    const other = store.appendMessage(thread, { role: "user", kind: "text", text: "another way", parentId: before.id });
    store.setActiveLeaf(thread, other.id);
    expect(task().activity).toBe("idle");
    store.setActiveLeaf(thread, asked.id);
    expect(task().activity).toBe("waiting-on-you");
  });

  it("restores what rested on the person after a restart, and leaves a card nobody answered for a week", () => {
    const { store, waits, known, thread, task, bot } = fixture();
    const left = store.createTask(bot.id, "Old work", false)!.threadId;
    store.appendMessage(thread, { role: "bot", kind: "secret", text: "x", secret: { ...SECRET } });
    store.appendMessage(left, { role: "bot", kind: "secret", text: "x", at: Date.now() - 8 * 24 * 60 * 60_000, secret: { ...SECRET } });
    (store.bots as BotRecord[]).forEach((one) => one.tasks?.forEach((row) => { row.activity = "idle"; }));
    known.add(thread).add(left);
    waits.boot();
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
    expect(store.bot(bot.id)?.busy).toBe(false);
    expect(store.taskByThread(bot.id, left)?.activity).toBe("idle");
  });

  const RUN = { routineId: "routine-1", runId: "run-1", name: "Morning check", trigger: "schedule" as const, executionThreadId: "exec-1", scheduledFor: 1 };
  const report = (store: Store, threadId: string, needsYou: boolean, at?: number) =>
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "Which inbox should I clear?", ...(at ? { at } : {}), automation: { ...RUN, ...(needsYou ? { needsYou: true as const } : {}) } });

  it("waits on the person when a routine's report ends on a NEEDS INPUT question, until they write back", () => {
    const { store, waits, bot } = fixture();
    const asked = report(store, bot.threadId, true);
    expect(store.taskByThread(bot.id, bot.threadId)).toMatchObject({ activity: "waiting-on-you", busy: false });
    expect(store.bot(bot.id)).toMatchObject({ activity: "waiting-on-you" });
    expect(waits.waiting()).toEqual([expect.objectContaining({ kind: "question", messageId: asked.id, threadId: bot.threadId, botId: bot.id, label: "Which inbox should I clear?" })]);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "The work one" });
    expect(store.taskByThread(bot.id, bot.threadId)?.activity).toBe("idle");
    expect(waits.waiting()).toEqual([]);
  });

  it("leaves a routine's plain report, and its question once a week old, among the chats to review", () => {
    const { store, waits, bot, thread, task } = fixture();
    report(store, bot.threadId, false);
    report(store, thread, true, Date.now() - 8 * 24 * 60 * 60_000);
    expect(store.taskByThread(bot.id, bot.threadId)?.activity ?? "idle").toBe("idle");
    expect(task().activity ?? "idle").toBe("idle");
    expect(waits.waiting()).toEqual([]);
  });

  it("drops a routine's question from Needs you once a later run of the same routine reports without one", () => {
    const { store, waits, bot } = fixture();
    report(store, bot.threadId, true);
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Other routine asks", automation: { ...RUN, routineId: "routine-2", needsYou: true } });
    report(store, bot.threadId, false);
    expect(waits.waiting()).toEqual([expect.objectContaining({ label: "Other routine asks" })]);
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "All clear", automation: { ...RUN, routineId: "routine-2" } });
    expect(store.taskByThread(bot.id, bot.threadId)?.activity).toBe("idle");
    expect(waits.waiting()).toEqual([]);
  });

  it("drops a routine's question from Needs you once its line stops asking", () => {
    const { store, waits, bot } = fixture();
    const asked = report(store, bot.threadId, true);
    const { needsYou: _settled, ...automation } = asked.automation!;
    store.patchMessage(bot.threadId, asked.id, { automation });
    expect(store.taskByThread(bot.id, bot.threadId)?.activity ?? "idle").toBe("idle");
    expect(waits.waiting()).toEqual([]);
  });

  it("labels a routine's ask with the question it ended on, not the report's opening words", () => {
    const row = (automation: object) => ({ id: "m", at: 10, role: "bot", kind: "text", text: "No new Granola meetings since Monday.\n\nShould I check last week too?", automation: { ...RUN, needsYou: true, ...automation } }) as Message;
    expect(restingRoutineAsk([row({ question: "Check last week?" })], 0)?.label).toBe("Check last week?");
    expect(restingRoutineAsk([row({})], 0)?.label, "a report from before the line kept its question").toBe("Should I check last week too?");
  });

  it("keeps a still-open blocker in Needs you by when it was last seen, after the first post ages out", () => {
    const { store, bot } = fixture();
    const first = Date.now() - NEEDS_YOU_WINDOW_MS - 60_000;
    const asked = report(store, bot.threadId, true, first);
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "An intervening message.", at: first + 30_000 });
    const seen = Date.now();
    const watched = createPersonWaits({
      store, notify: () => {}, threadsWithCards: () => [], recentBlockerThreads: () => [bot.threadId],
      stillBlocked: () => true, blockerSeen: () => seen,
    });
    watched.boot();
    expect(watched.waiting()).toEqual([expect.objectContaining({ messageId: asked.id, at: seen })]);
    const stale = createPersonWaits({
      store, notify: () => {}, threadsWithCards: () => [bot.threadId],
      stillBlocked: () => true, blockerSeen: () => first,
    });
    stale.boot();
    expect(stale.waiting()).toEqual([]);
  });

  it("finds a still-open routine question before a newer person message", () => {
    const { store, bot } = fixture();
    const asked = report(store, bot.threadId, true);
    const closed = report(store, bot.threadId, true);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Thanks." });
    const path = store.activePath(bot.threadId);
    expect(restingRoutineAsk(path, 0, (_routineId, messageId) => messageId === asked.id)?.messageId).toBe(asked.id);
    expect(restingRoutineAsk(path, 0, (_routineId, messageId) => messageId === closed.id)?.messageId).toBe(closed.id);
    expect(restingRoutineAsk(path, 0, () => false)).toBeUndefined();
  });

  it.each(["person message", "age cutoff"])("stops the ordinary wait scan at the %s in a thread outside the blocker index", (boundary) => {
    const { store, thread } = fixture();
    const now = Date.now();
    report(store, thread, true, boundary === "age cutoff" ? now - NEEDS_YOU_WINDOW_MS - 1 : now);
    if (boundary === "person message") store.appendMessage(thread, { role: "user", kind: "text", text: "Thanks." });
    const stillBlocked = vi.fn(() => false);
    const waits = createPersonWaits({
      store, now: () => now, notify: () => {}, threadsWithCards: () => [thread],
      recentBlockerThreads: () => ["other-thread"], stillBlocked,
    });
    waits.boot();
    expect(waits.waiting()).toEqual([]);
    expect(stillBlocked).not.toHaveBeenCalled();
  });

  it("restores a routine's open question after a restart", () => {
    const { store, known, thread, task } = fixture();
    report(store, thread, true);
    (store.bots as BotRecord[]).forEach((one) => one.tasks?.forEach((row) => { row.activity = "idle"; }));
    const restarted = createPersonWaits({ store, notify: () => {}, threadsWithCards: () => [...known] });
    known.add(thread);
    restarted.boot();
    expect(task()).toMatchObject({ activity: "waiting-on-you", busy: false });
    expect(restarted.waiting().map((wait) => wait.kind)).toEqual(["question"]);
  });
});

describe("telling the person", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("says what is needed for a password, once, from the bot that asked", async () => {
    const { sent, card, thread, bot } = fixture();
    card();
    await flush();
    expect(sent).toEqual([expect.objectContaining({ kind: "secret", botId: bot.id, threadId: thread, title: "Postie needs your Mailbox password", body: "To read the mail." })]);
  });

  it("says who and where for a sign-in and an app to connect", async () => {
    const { store, sent, thread } = fixture();
    store.appendMessage(thread, { role: "bot", kind: "signin", text: "sign in", signIn: { ...SIGN_IN } });
    store.appendMessage(thread, { role: "bot", kind: "connector", text: "connect", connector: { slug: "gmail", label: "Gmail", description: "Read mail.", status: "required", resumeKey: "k" } });
    await flush();
    expect(sent.map(({ kind, title, body }) => ({ kind, title, body }))).toEqual([
      { kind: "sign-in", title: "Postie needs you to sign in to example.com", body: "The dashboard is behind a login." },
      { kind: "sign-in", title: "Postie needs you to connect Gmail", body: "Read mail." },
    ]);
  });

  it("asks once for a proposal left open, and not for one applied at once", async () => {
    const { store, sent, thread } = fixture();
    const applied = store.appendMessage(thread, { role: "bot", kind: "options", card: { title: "New routine", options: ["Allow"], requestId: "a", mcpRequest: {} } as never });
    store.patchMessage(thread, applied.id, { card: { ...applied.card!, autoApplied: true } });
    store.appendMessage(thread, { role: "bot", kind: "options", card: { title: "New skill", options: ["Allow"], requestId: "b", mcpRequest: {} } as never });
    await flush();
    expect(sent).toEqual([expect.objectContaining({ kind: "approval", title: "Postie needs approval", body: "New skill" })]);
  });

  it("leaves a provider's question and approval to the path that already announces them", async () => {
    const { store, sent, thread } = fixture();
    store.appendMessage(thread, { role: "bot", kind: "options", card: { title: "Which?", options: ["A"], requestId: "q", requestType: "question" } as never });
    store.appendMessage(thread, { role: "bot", kind: "options", card: { title: "Allow", options: ["Allow"], requestId: "p", tool: "Bash" } as never });
    await flush();
    expect(sent).toEqual([]);
  });

  it("does not ask for a card settled before anyone could hear of it", async () => {
    const { store, sent, thread, card } = fixture();
    const asked = card();
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, superseded: true } });
    await flush();
    expect(sent).toEqual([]);
  });

  it("stays quiet for the first hour's offer to connect an app", async () => {
    const { store, sent, thread, task } = fixture();
    store.appendMessage(thread, { role: "bot", kind: "connector", text: "connect", connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "first-hour-1" } });
    await flush();
    expect(sent).toEqual([]);
    expect(task().activity).toBe("idle");
  });

  it("does not call a turn finished when it rests on the person, and reminds them when they spoke since the card", async () => {
    const { store, waits, sent, thread, card } = fixture();
    expect(waits.atTurnEnd(thread, "Hello")).toBe(false);
    card();
    await flush();
    sent.length = 0;
    expect(waits.atTurnEnd(thread, "I asked for the password.")).toBe(true);
    expect(sent).toEqual([]);
    store.appendMessage(thread, { role: "user", kind: "text", text: "where is the card?" });
    expect(waits.atTurnEnd(thread, "It is in this conversation.")).toBe(true);
    expect(sent).toEqual([expect.objectContaining({ kind: "secret", title: "Postie needs your Mailbox password", body: "It is in this conversation." })]);
  });

  it("calls a turn finished once the card has settled", () => {
    const { store, waits, thread, card } = fixture();
    const asked = card();
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, provided: true } });
    expect(waits.atTurnEnd(thread, "Read the mail.")).toBe(false);
  });

  it("tells the conversation that handed the work on of a card left open, and when it settles", async () => {
    const { store, thread, card, elsewhere } = fixture();
    const asked = card();
    await flush();
    expect(elsewhere).toEqual([`open ${thread} ${asked.id} password Mailbox password Postie`]);
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, provided: true } });
    expect(elsewhere).toEqual([`open ${thread} ${asked.id} password Mailbox password Postie`, `settled ${thread} ${asked.id}`]);
  });

  it("tells it when the same card waits on the person again", async () => {
    const { store, thread, card, elsewhere, resumed } = fixture();
    const asked = card();
    await flush();
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, dismissed: true } });
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, dismissed: false } });
    expect(elsewhere.at(-1)).toBe(`settled ${thread} ${asked.id}`);
    expect(resumed).toEqual([`${thread} ${asked.id}`, `${thread} ${asked.id}`]);
  });

  it("does not tell it of a card settled before anyone could hear of it, nor of a provider's question", async () => {
    const { store, thread, card, elsewhere } = fixture();
    const asked = card();
    store.patchMessage(thread, asked.id, { secret: { ...SECRET, dismissed: true } });
    store.appendMessage(thread, { role: "bot", kind: "options", text: "Which?", card: { title: "Which?", subtitle: "", options: [], requestId: "r1", requestType: "question" } });
    await flush();
    expect(elsewhere).toEqual([`settled ${thread} ${asked.id}`]);
  });

  it("honours a bot whose notifications are off", async () => {
    const { store, sent, bot, card } = fixture();
    store.patchBot(bot.id, { notifications: false } as never);
    card();
    await flush();
    expect(sent).toEqual([]);
  });
});
