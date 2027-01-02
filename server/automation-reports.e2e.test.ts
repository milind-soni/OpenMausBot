// Automations report into the bot's chat, end to end: the real server and Claude driver, the scripted fake engine
// answering each turn by what it was sent, and the permission broker reached the way the CLI's proxy reaches it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";

import { widgetActions, type WidgetRoot } from "../shared/widget.ts";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { AUTOMATION_REPLY_PROMPT } from "./system-prompt.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

let fixture: VerificationServer | undefined;
/** The server of the tests that ask for no environment of their own: each makes its own bots there and leaves none. */
let shared: VerificationServer | undefined;
let events: SseRecorder | undefined;
let broker: Socket | undefined;
const close = async (server: VerificationServer | undefined) => {
  if (server) console.info(JSON.stringify({ logPath: server.info.logPath }));
  await server?.close();
};
afterEach(async () => {
  broker?.destroy();
  events?.close();
  await close(fixture);
  if (shared) {
    const { url } = shared.info;
    const { bots } = await (await fetch(`${url}/api/bots`)).json() as { bots: { id: string }[] };
    for (const { id } of bots) await fetch(`${url}/api/bots/${id}`, { method: "DELETE", headers: { origin: url } });
  }
  fixture = events = broker = undefined;
});
afterAll(() => close(shared));

type ScriptEntry = {
  key: string; match: string[]; reply: string; repeat?: boolean; gateFile?: string; expectContextIncludes?: string[]; fail?: boolean;
  steps?: Array<{ tool: string; arguments: Record<string, unknown> }>;
};

async function server(env?: NodeJS.ProcessEnv) {
  const launch = () => launchVerificationServer({ ...process.env, ...env }, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = (env ? fixture = await launch() : shared ??= await launch()).info;
  const api = async (method: string, path: string, body?: unknown, status?: number) => {
    const response = await fetch(`${url}${path}`, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json() as any;
    if (status === undefined) expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
    else expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
    return value;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const { bot } = await cli("new-bot", "--name", "Pepper");
  const main = bot.activeTaskId as string;
  const planPath = join(dataDir, "room-plan.json");
  const gate = join(dataDir, `finish-${bot.id}`);
  const script = (entries: ScriptEntry[], others: Record<string, ScriptEntry[]> = {}) => writeFileSync(planPath, JSON.stringify(
    Object.fromEntries(Object.entries({ [bot.id]: entries, ...others }).map(([id, each]) => [id, { script: each }]))));
  events = await openSse(`${url}/api/events`, { origin: url });
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
  const lines = async (threadId = main) => (await messages(threadId)).filter((message) => message.automation);
  const runs = async () => (await api("GET", "/api/routines")).runs as any[];
  const run = async (id: string) => (await runs()).find((candidate) => candidate.id === id);
  const routine = async (name: string) => (await api("POST", "/api/routines", {
    name, prompt: `Do the ${name} check.`, botId: bot.id, enabled: false, sameConversation: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
  }, 201)).routine.id as string;
  const runNow = async (routineId: string) => (await api("POST", `/api/routines/${routineId}/run`, undefined, 201)).run.id as string;
  const settled = (id: string, status = "completed") => expect.poll(async () => (await run(id))?.status, { timeout: 30_000 }).toBe(status);
  const reported = (id: string, state: string) => expect.poll(async () => (await run(id))?.report?.state, { timeout: 30_000 }).toBe(state);
  const savedBot = async () => (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.id === bot.id);
  const notified = () => events!.frames.filter((frame) => frame.kind === "notify").map((frame) => frame.notification as { kind: string; threadId: string; body: string; routine?: true });
  const header = (name: string) => `Routine ${JSON.stringify(name)} — do this now:`;
  /** Rows about these conversations in the workspace Chief's incidents conversation. */
  const chiefRows = async (...threadIds: string[]) => (await Promise.all((await api("GET", "/api/bots")).bots
    .flatMap((each: any) => (each.tasks ?? []).filter((task: any) => task.title === "Problems to look at"))
    .map(async (task: any) => (await messages(task.threadId)).filter((message) => threadIds.includes(message.threadRef?.threadId))))).flat();
  /** Whether the turn the script answered with `key` was told that only its last reply leaves the run. */
  const toldOnlyReplyLeaves = (key: string) => {
    const turns = readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { botId: string; planKey?: string; system?: string; prompt?: unknown });
    const turn = turns.find((candidate) => candidate.botId === bot.id && candidate.planKey === key);
    expect(turn, `no turn answered with ${key}`).toBeTruthy();
    return `${turn!.system}\n${JSON.stringify(turn!.prompt)}`.includes(AUTOMATION_REPLY_PROMPT.trim());
  };
  return { url, dataDir, api, cli, bot, main, gate, script, messages, lines, runs, run, routine, runNow, settled, reported, savedBot, notified, header, chiefRows, toldOnlyReplyLeaves };
}

/** The run's permission broker, reached the way the CLI's proxy reaches it; what it answers lands in the returned list. */
async function brokerOf(s: Awaited<ReturnType<typeof server>>, threadId: string): Promise<any[]> {
  const dump = join(s.dataDir, "fake-claude-dump.json");
  await expect.poll(() => {
    try { return JSON.parse(readFileSync(dump, "utf8")).mcpConfig?.mcpServers?.agents?.env?.OMB_THREAD_ID === threadId; } catch { return false; }
  }, { timeout: 20_000 }).toBe(true);
  const socketPath = JSON.parse(readFileSync(dump, "utf8")).askSocket;
  const socket = broker = connect(socketPath);
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const answers: any[] = [];
  let buffered = "";
  socket.on("data", (chunk) => {
    buffered += chunk.toString();
    for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
      answers.push(JSON.parse(buffered.slice(0, at)));
      buffered = buffered.slice(at + 1);
    }
  });
  return answers;
}

it("keeps a watch baseline in the routine and delivers only the change to the selected chat", async () => {
  const s = await server();
  const name = "Watch campsite rates";
  const source = "https://www.nps.gov/yose/planyourvisit/campgrounds.htm";
  const match = [s.header(name), source];
  const snapshot = "Tamarack Flat costs USD 24.";
  const change = "Test price changed from USD 24 to USD 28.";
  s.script([
    { key: "baseline", match, reply: snapshot + "\nNOTHING NEW" },
    { key: "unchanged", match, reply: snapshot + "\nNOTHING NEW" },
    { key: "changed", match, reply: change },
  ]);
  const { routine } = await s.api("POST", "/api/routines", {
    name, prompt: `Check ${source} for changes.`, botId: s.bot.id, resultsThreadId: s.main,
    enabled: false, sameConversation: true, target: "bot", runOn: "maus",
    schedule: { type: "daily", weekdays: [0, 1, 2, 3, 4, 5, 6], time: "09:00" },
  }, 201);
  const threads = new Set<string>();
  for (const state of ["quiet", "quiet", "posted"]) {
    const id = await s.runNow(routine.id);
    await s.settled(id);
    await s.reported(id, state);
    const run = await s.run(id);
    expect(run.threadId).toBeTruthy();
    expect(run.threadId).not.toBe(s.main);
    threads.add(run.threadId);
    if (state === "quiet") expect(await s.lines()).toEqual([]);
  }
  expect(threads.size).toBe(1);
  expect(await s.lines()).toEqual([expect.objectContaining({ text: change })]);
  await expect.poll(() => s.notified().filter((notice) => notice.kind === "done"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ threadId: s.main, body: `${name}: ${change}` })]);
}, 120_000);

it("reports each run into the main chat as the bot's own line, writes nothing for a quiet run, and keeps every run one click away", async () => {
  const s = await server();
  s.script([
    { key: "first", match: [s.header("Inbox watch")], reply: "Checked 14 emails.\nNOTHING NEW" },
    { key: "second", match: [s.header("Inbox watch")], reply: "Acme replied: they need the invoice by Friday." },
    { key: "third", match: [s.header("Inbox watch")], reply: "NOTHING NEW" },
  ]);
  const routineId = await s.routine("Inbox watch");
  const ids: string[] = [];
  for (let index = 0; index < 3; index++) {
    const id = await s.runNow(routineId);
    await s.settled(id);
    await s.reported(id, index === 1 ? "posted" : "quiet");
    ids.push(id);
  }
  const all = await Promise.all(ids.map(s.run));
  const lines = await s.lines();
  expect(lines).toEqual([expect.objectContaining({
    role: "bot", kind: "text", text: "Acme replied: they need the invoice by Friday.",
    automation: expect.objectContaining({ name: "Inbox watch", runId: ids[1], executionThreadId: all[1].threadId, trigger: "manual" }),
  })]);
  expect(all[1].report).toEqual({ state: "posted", threadId: s.main, messageId: lines[0].id });
  expect((await s.messages(s.main)).some((message) => message.kind === "routine.run")).toBe(false);
  const saved = await s.savedBot();
  for (const each of all) {
    expect(each.resultsThreadId).toBe(s.main);
    expect(saved.tasks.find((task: any) => task.threadId === each.threadId)).toMatchObject({ routineRunId: each.id, unread: false });
  }
  expect(saved.tasks.find((task: any) => task.threadId === s.main).unread, "a report that needs nothing from the person leaves the chat out of To review").toBe(false);
  const done = s.notified().filter((notification) => notification.kind === "done");
  expect(done).toEqual([expect.objectContaining({ threadId: s.main, body: "Inbox watch: Acme replied: they need the invoice by Friday." })]);
  expect(done[0], "a Run now is not a scheduled report").not.toHaveProperty("routine");
  for (const key of ["first", "second", "third"]) expect(s.toldOnlyReplyLeaves(key)).toBe(true);
  const transcript = await s.messages(all[1].threadId);
  expect(transcript.find((message) => message.role === "user")?.text).toContain(s.header("Inbox watch"));
  expect(transcript.findLast((message) => message.role === "bot" && message.kind === "text")?.text).toBe("Acme replied: they need the invoice by Friday.");
}, 120_000);

it("marks the notice of a run its schedule started as a scheduled report", async () => {
  const s = await server();
  s.script([{ key: "due", match: ["Do the Morning digest check."], reply: "Two new orders overnight." }]);
  const { routine } = await s.api("POST", "/api/routines", { name: "Morning digest", prompt: "Do the Morning digest check.", botId: s.bot.id, pushLine: "Morning digest is ready", schedule: { type: "once", at: Date.now() + 1_000 } }, 201);
  await expect.poll(async () => (await s.runs()).find((candidate) => candidate.routineId === routine.id)?.id, { timeout: 30_000 }).toEqual(expect.any(String));
  const id = (await s.runs()).find((candidate) => candidate.routineId === routine.id).id as string;
  await s.settled(id);
  await s.reported(id, "posted");
  expect(await s.run(id)).toMatchObject({ triggerSource: "schedule" });
  await expect.poll(() => s.notified().some((notification) => notification.kind === "done"), { timeout: 10_000 }).toBe(true);
  expect(s.notified().filter((notification) => notification.kind === "done")).toEqual([expect.objectContaining({ threadId: s.main, body: "Morning digest: Two new orders overnight.", routine: true, pushLine: "Morning digest is ready" })]);
}, 120_000);

it("opens a file a run linked in its report from the chat it reported to", async () => {
  const s = await server();
  s.script([
    { key: "run", match: [s.header("Weekly report")], reply: "Wrote [the summary](summary.md)." },
    { key: "person", match: ["Where is the summary?"], reply: "It is [here](summary.md)." },
  ]);
  const id = await s.runNow(await s.routine("Weekly report"));
  await s.reported(id, "posted");
  const { threadId } = await s.run(id);
  writeFileSync(join(s.dataDir, "task-workspaces", s.bot.id, threadId, "summary.md"), "Three new orders.");
  const [report] = await s.lines();
  const open = (thread: string, messageId: string) => fetch(`${s.url}/api/threads/${thread}/messages/${messageId}/file`, {
    method: "POST", headers: { "content-type": "application/json", origin: s.url }, body: JSON.stringify({ path: "summary.md" }),
  });
  const opened = await open(s.main, report.id);
  expect(opened.status).toBe(200);
  expect(await opened.text()).toBe("Three new orders.");
  await s.cli("send", "--bot", s.bot.id, "--task", s.main, "--text", "Where is the summary?");
  await s.cli("wait", "--bot", s.bot.id, "--task", s.main, "--timeout", "20");
  const own = (await s.messages(s.main)).findLast((message) => message.role === "bot" && message.kind === "text" && !message.automation);
  expect(own.text).toBe("It is [here](summary.md).");
  expect((await open(s.main, own.id)).status).toBeGreaterThanOrEqual(400);
}, 120_000);

it("holds a report while the person's own turn runs in the main chat, never delays that turn, and writes it once right after", async () => {
  const s = await server();
  s.script([
    { key: "person", match: ["Draft the weekly update."], reply: "Here is the weekly update draft.", gateFile: s.gate },
    { key: "run", match: [s.header("Inbox watch")], reply: "Acme replied." },
  ]);
  const routineId = await s.routine("Inbox watch");
  await s.cli("send", "--bot", s.bot.id, "--task", s.main, "--text", "Draft the weekly update.");
  await expect.poll(async () => (await s.savedBot()).tasks.find((task: any) => task.threadId === s.main)?.busy, { timeout: 20_000 }).toBe(true);
  const id = await s.runNow(routineId);
  await s.settled(id);
  await s.reported(id, "pending");
  expect(await s.lines()).toEqual([]);
  expect((await s.savedBot()).tasks.find((task: any) => task.threadId === s.main)?.busy).toBe(true);
  writeFileSync(s.gate, "done");
  await s.reported(id, "posted");
  const transcript = (await s.messages(s.main)).filter((message) => message.role === "user" || message.kind === "text");
  expect(transcript.slice(-3).map((message) => [message.role, message.text, Boolean(message.automation)])).toEqual([
    ["user", "Draft the weekly update.", false],
    ["bot", "Here is the weekly update draft.", false],
    ["bot", "Acme replied.", true],
  ]);
  await s.cli("wait", "--bot", s.bot.id, "--task", s.main, "--timeout", "20");
  expect(await s.lines()).toHaveLength(1);
  expect(s.notified().filter((notification) => notification.kind === "done" && notification.body.startsWith("Inbox watch:"))).toHaveLength(1);
}, 120_000);

it("copies a question a run waits on into the main chat, and the answer given there carries the run on", async () => {
  const s = await server();
  s.script([{ key: "run", match: [s.header("Inbox watch")], reply: "Used the Work account: two new orders.", gateFile: s.gate }]);
  const routineId = await s.routine("Inbox watch");
  const id = await s.runNow(routineId);
  await s.settled(id, "running");
  const { threadId } = await s.run(id);
  const answers = await brokerOf(s, threadId);
  broker!.write(JSON.stringify({ t: "ask", kind: "question", id: "which-account", tool: "ask_user", input: { question: "Which account should I check?" } }) + "\n");
  await s.settled(id, "waiting");
  await expect.poll(async () => (await s.messages(s.main)).find((message) => message.kind === "options")?.card?.requestId, { timeout: 20_000 }).toBeTruthy();
  const copy = (await s.messages(s.main)).find((message) => message.kind === "options");
  expect(copy.automation).toMatchObject({ runId: id, needsYou: true, executionThreadId: threadId, name: "Inbox watch" });
  const original = (await s.messages(threadId)).find((message) => message.card?.requestId === copy.card.requestId);
  expect(original).toBeTruthy();
  expect(s.notified().some((notification) => notification.kind === "question" && notification.threadId === s.main)).toBe(true);

  await s.api("POST", `/api/threads/${s.main}/respond`, { requestId: copy.card.requestId, behavior: "answer", message: "Work" });
  await expect.poll(() => answers.find((answer) => answer.id === "which-account"), { timeout: 20_000 }).toMatchObject({ t: "answer", ok: true, content: [{ type: "text", text: expect.stringContaining("Work") }] });
  await s.settled(id, "running");
  await expect.poll(async () => {
    const settledCopy = (await s.messages(s.main)).find((message) => message.id === copy.id);
    return [settledCopy?.card?.answered, settledCopy?.automation?.needsYou];
  }, { timeout: 20_000 }).toEqual(["answer", undefined]);
  expect((await s.messages(threadId)).find((message) => message.id === original.id)?.card?.answered).toBeTruthy();
  writeFileSync(s.gate, "done");
  await s.reported(id, "posted");
  expect((await s.lines()).map((line) => [line.kind, line.text ?? line.card?.subtitle])).toEqual([
    ["options", copy.card.subtitle],
    ["text", "Used the Work account: two new orders."],
  ]);
}, 120_000);

it("copies a card the run showed into the main chat under its report, and a press there reaches the main chat's bot", async () => {
  const s = await server();
  const widget = { type: "Card", title: "What time works?", children: [{ type: "Row", children: ["7 PM", "8 PM"].map((label) => ({ type: "Button", label, submit: true, onClickAction: { type: "time", payload: { time: label } } })) }] };
  s.script([
    { key: "run", match: [s.header("Table watch")], reply: "Two tables are free tonight.", steps: [{ tool: "show_widget", arguments: { widget } }] },
    { key: "press", match: ["answer to a widget"], reply: "Booked 8 PM.", expectContextIncludes: ["[From routine ", "Table watch", "Two tables are free tonight."] },
  ]);
  const id = await s.runNow(await s.routine("Table watch"));
  await s.settled(id);
  await s.reported(id, "posted");
  const rows = (await s.messages(s.main)).filter((message) => message.automation);
  expect(rows.map((row) => row.kind)).toEqual(["text", "widget"]);
  const copy = rows[1];
  const { threadId } = await s.run(id);
  const original = (await s.messages(threadId)).find((message) => message.kind === "widget");
  expect(copy.automation).toMatchObject({ runId: id, copyOf: original.id, name: "Table watch" });
  expect(copy.widget.root).toEqual(original.widget.root);

  const ref = widgetActions(copy.widget.root as WidgetRoot).find((entry) => entry.label === "8 PM")!.ref;
  await s.api("POST", `/api/bots/${s.bot.id}/messages`, { threadId: s.main, widgetAction: { messageId: copy.id, ref, rev: copy.widget.rev ?? 0 } }, 202);
  await s.cli("wait", "--bot", s.bot.id, "--task", s.main, "--timeout", "20");
  const after = await s.messages(s.main);
  expect(after.findLast((message) => message.role === "bot" && message.kind === "text")?.text).toBe("Booked 8 PM.");
  expect(after.find((message) => message.id === copy.id)?.widget.settled).toMatchObject({ ref, label: "8 PM" });
  expect((await s.messages(threadId)).find((message) => message.id === original.id)?.widget.settled).toBeUndefined();
}, 120_000);

it("asks the person in the main chat when a run needs them, and their answer there reaches the bot with that report in hand", async () => {
  const s = await server();
  s.script([
    { key: "run", match: [s.header("Acme replies")], reply: "I drafted a reply to Acme's invoice question.\nNEEDS INPUT: Should I send it?" },
    { key: "answer", match: ["Yes, send it."], reply: "Sent.", expectContextIncludes: ["[From routine ", "Acme replies", "Should I send it?"] },
  ]);
  const id = await s.runNow(await s.routine("Acme replies"));
  await s.settled(id);
  await s.reported(id, "posted");
  expect(await s.lines()).toEqual([expect.objectContaining({
    kind: "text", text: "I drafted a reply to Acme's invoice question.\nShould I send it?",
    automation: expect.objectContaining({ needsYou: true, name: "Acme replies" }),
  })]);
  expect(s.notified().filter((notification) => notification.threadId === s.main).map((notification) => [notification.kind, notification.body]))
    .toContainEqual(["question", "Acme replies: Should I send it?"]);
  await s.cli("send", "--bot", s.bot.id, "--task", s.main, "--text", "Yes, send it.");
  await s.cli("wait", "--bot", s.bot.id, "--task", s.main, "--timeout", "20");
  expect((await s.messages(s.main)).findLast((message) => message.role === "bot" && message.kind === "text")?.text).toBe("Sent.");
}, 120_000);

it("puts the main chat under To review when a run ends on a question, even one past the 2,000 characters a run stores", async () => {
  const s = await server();
  const long = "Read the Acme thread and the invoice. ".repeat(80).trim();
  s.script([{ key: "long", match: [s.header("Acme replies")], reply: `${long}\nNEEDS INPUT: Should I send the reply?` }]);
  const id = await s.runNow(await s.routine("Acme replies"));
  await s.settled(id);
  await s.reported(id, "posted");
  const done = await s.run(id);
  expect(long.length).toBeGreaterThan(2_000);
  expect(done.output).toContain("Should I send the reply?");
  const saved = await s.savedBot();
  expect(saved.tasks.find((task: any) => task.threadId === s.main).unread, "a run that asks the person puts the chat under To review").toBe(true);
  expect(saved.tasks.find((task: any) => task.threadId === done.threadId)).toMatchObject({ routineRunId: id, unread: false });
}, 120_000);

it("takes a 👍 on a run's question in the chat as the answer, with that report in hand", async () => {
  const s = await server();
  s.script([
    { key: "run", match: [s.header("Acme replies")], reply: "I drafted a reply to Acme's invoice question.\nNEEDS INPUT: Should I send it?" },
    { key: "answer", match: ["reacted 👍"], reply: "Sent.", expectContextIncludes: ["[From routine ", "Acme replies", "Should I send it?"] },
  ]);
  const id = await s.runNow(await s.routine("Acme replies"));
  await s.reported(id, "posted");
  const [question] = await s.lines();
  expect(await s.api("POST", `/api/threads/${s.main}/messages/${question.id}/reactions`, { emoji: "👍", on: true })).toMatchObject({ delivery: "started" });
  await s.cli("wait", "--bot", s.bot.id, "--task", s.main, "--timeout", "20");
  expect((await s.messages(s.main)).findLast((message) => message.role === "bot" && message.kind === "text")?.text).toBe("Sent.");
}, 120_000);

it("answers the run itself when the person gives a 👍 to the copy of the question it waits on", async () => {
  const s = await server();
  s.script([{ key: "run", match: [s.header("Inbox watch")], reply: "Checked the Work account: two new orders.", gateFile: s.gate }]);
  const id = await s.runNow(await s.routine("Inbox watch"));
  await s.settled(id, "running");
  const answers = await brokerOf(s, (await s.run(id)).threadId);
  broker!.write(JSON.stringify({ t: "ask", kind: "question", id: "work-account", tool: "ask_user", input: { question: "Should I check the Work account?" } }) + "\n");
  await expect.poll(async () => (await s.lines()).find((message) => message.kind === "options")?.card?.requestId, { timeout: 20_000 }).toBeTruthy();
  const copy = (await s.lines()).find((message) => message.kind === "options");
  expect(await s.api("POST", `/api/threads/${s.main}/messages/${copy.id}/reactions`, { emoji: "👍", on: true })).toMatchObject({ delivery: "answered" });
  await expect.poll(() => answers.find((answer) => answer.id === "work-account"), { timeout: 20_000 }).toMatchObject({ t: "answer", ok: true });
  await s.settled(id, "running");
  writeFileSync(s.gate, "done");
  await s.reported(id, "posted");
  expect((await s.lines()).map((line) => line.text ?? line.card?.subtitle).at(-1)).toBe("Checked the Work account: two new orders.");
}, 120_000);

it("hands the chat's own session the newest report of each automation, however much else came in since its last turn", async () => {
  // A CLI that resumes exactly, so the turn gets only what its session has not seen, within a budget.
  const s = await server({ FAKE_CLAUDE_VERSION: "2.1.284" });
  // Without memory, nothing but the chat itself can bring the question back.
  await s.api("PATCH", `/api/bots/${s.bot.id}`, { memoryEnabled: false });
  s.script([
    { key: "hello", match: ["Morning!"], reply: "Morning! What's first?" },
    { key: "acme", match: [s.header("Acme replies")], reply: "NEEDS INPUT: Should I send the reply to Acme?" },
    { key: "orders", match: [s.header("Orders")], reply: `New orders: ${"a long list of order lines ".repeat(100)}`, repeat: true },
    { key: "answer", match: ["Yes, send it."], reply: "Sent.", expectContextIncludes: ["Should I send the reply to Acme?"] },
  ]);
  await s.cli("send", "--bot", s.bot.id, "--task", s.main, "--text", "Morning!");
  await s.cli("wait", "--bot", s.bot.id, "--task", s.main, "--timeout", "20");
  const acme = await s.runNow(await s.routine("Acme replies"));
  await s.reported(acme, "posted");
  const orders = await s.routine("Orders");
  for (let index = 0; index < 2; index++) await s.reported(await s.runNow(orders), "posted");
  await s.cli("send", "--bot", s.bot.id, "--task", s.main, "--text", "Yes, send it.");
  await s.cli("wait", "--bot", s.bot.id, "--task", s.main, "--timeout", "20");
  expect((await s.messages(s.main)).findLast((message) => message.role === "bot" && message.kind === "text")?.text).toBe("Sent.");
}, 120_000);

it("reports an outside event's run into a chat of its own, not the main chat", async () => {
  const s = await server();
  s.script([{ key: "lead", match: ["Draft a follow-up"], reply: "Drafted a follow-up for Ada.", repeat: true }]);
  const { webhook, credential } = await s.api("POST", "/api/webhooks", { name: "Sales form leads", prompt: "Draft a follow-up for the lead.", botId: s.bot.id }, 201);
  const response = await fetch(credential.url, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "lead-1" }, body: JSON.stringify({ lead: "Ada" }) });
  expect(response.status).toBe(202);
  const { runId } = await response.json() as any;
  await s.settled(runId);
  await s.reported(runId, "posted");
  const done = await s.run(runId);
  expect(done).toMatchObject({ webhookId: webhook.id, triggerSource: "webhook" });
  expect(done.resultsThreadId).not.toBe(s.main);
  expect(await s.lines()).toEqual([]);
  expect(await s.lines(done.resultsThreadId)).toEqual([expect.objectContaining({ text: "Drafted a follow-up for Ada.", automation: expect.objectContaining({ trigger: "webhook", name: "Sales form leads" }) })]);
  expect(s.toldOnlyReplyLeaves("lead")).toBe(true);
  const leadNotices = s.notified().filter((notification) => notification.kind === "done" && notification.threadId === done.resultsThreadId);
  expect(leadNotices, "an outside event's run is not a scheduled report").toEqual([expect.objectContaining({ body: "Sales form leads: Drafted a follow-up for Ada." })]);
  expect(leadNotices[0]).not.toHaveProperty("routine");
  const saved = await s.savedBot();
  expect(saved.threadId).toBe(s.main);
  expect(saved.tasks.find((task: any) => task.threadId === done.resultsThreadId)).toMatchObject({ title: "Sales form leads · Results" });
  expect(saved.tasks.find((task: any) => task.threadId === done.threadId)).toMatchObject({ routineRunId: runId });
  const again = await fetch(credential.url, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "lead-2" }, body: JSON.stringify({ lead: "Bo" }) });
  const { runId: second } = await again.json() as any;
  await s.settled(second);
  await s.reported(second, "posted");
  expect(await s.run(second)).toMatchObject({ resultsThreadId: done.resultsThreadId });
  expect(existsSync(join(s.dataDir, "room-plan.json"))).toBe(true);
}, 120_000);

it("still reports the person's own failed turn in a chat a run once continued", async () => {
  const s = await server();
  s.script([
    { key: "continue", match: [s.header("Finish the report")], reply: "Picked up where I stopped: the report is done." },
    { key: "person", match: ["Plan the launch."], reply: "never", fail: true },
  ]);
  const { routine } = await s.api("POST", "/api/routines", {
    name: "Finish the report", prompt: "Do the Finish the report check.", botId: s.bot.id, schedule: { type: "limit_reset", engine: "claude" },
  }, 201);
  const id = await s.runNow(routine.id);
  await s.settled(id);
  expect(await s.run(id)).toMatchObject({ threadId: s.main });
  expect(await s.lines()).toEqual([]);
  expect(s.toldOnlyReplyLeaves("continue")).toBe(false);
  await s.cli("send", "--bot", s.bot.id, "--task", s.main, "--text", "Plan the launch.");
  await s.cli("wait", "--bot", s.bot.id, "--task", s.main, "--timeout", "20");
  // The failure is filed: with the workspace's Chief, as a row in its incidents conversation; without one, to the person.
  const filed = async () => s.notified().some((notification) => notification.kind === "incident" && notification.threadId === s.main) ||
    (await s.chiefRows(s.main)).length > 0;
  await expect.poll(filed, { timeout: 20_000 }).toBe(true);
}, 120_000);

it("does not take a person's failed turn in a run's conversation for the run's own while the run waits on a teammate", async () => {
  const s = await server();
  const { bot: sam } = await s.cli("new-bot", "--name", "Sam");
  s.script([
    { key: "run", match: [s.header("Stock check")], steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [sam.id], message: "Count the boxes in stock." } }], reply: "Asked Sam to count the stock." },
    { key: "person", match: ["Any news?"], reply: "never", fail: true },
    { key: "resume", match: ["42 boxes"], reply: "We have 42 boxes in stock." },
  ], { [sam.id]: [{ key: "count", match: ["Count the boxes in stock."], reply: "Counted 42 boxes.", gateFile: s.gate }] });
  const id = await s.runNow(await s.routine("Stock check"));
  await s.settled(id, "waiting");
  const { threadId } = await s.run(id);
  await s.cli("send", "--bot", s.bot.id, "--task", threadId, "--text", "Any news?");
  // The person's turn, not the job: the job waits on Sam until the gate opens below.
  expect((await s.cli("wait", "--bot", s.bot.id, "--task", threadId, "--for", "turn", "--timeout", "20")).status).not.toBe("timed-out");
  await expect.poll(async () => (await s.messages(threadId)).some((message) => message.kind === "activity" && message.tool?.ok === false), { timeout: 20_000 }).toBe(true);
  expect(await s.run(id)).toMatchObject({ status: "waiting" });
  expect((await s.run(id)).error).toBeUndefined();
  expect(await s.lines()).toEqual([]);
  writeFileSync(s.gate, "done");
  await s.settled(id);
  await s.reported(id, "posted");
  expect((await s.lines()).map((line) => line.text)).toEqual(["We have 42 boxes in stock."]);
}, 120_000);

it("says in the main chat, once per run of failures, that an automation could not finish", async () => {
  // A run's automatic second start a second away, not 15 (server/testing/retry-clock-hooks.mjs).
  const s = await server({ OMB_TEST_RETRY_CLOCK: "1" });
  // The automatic second start does not repeat the routine's header; it fails the same way, so both runs end on one error.
  s.script([
    { key: "run", match: [s.header("Inbox watch")], reply: "never", fail: true, repeat: true },
    { key: "retry", match: ["this run's first start"], reply: "never", fail: true, repeat: true },
  ]);
  const routineId = await s.routine("Inbox watch");
  const first = await s.runNow(routineId);
  await s.settled(first, "failed");
  await s.reported(first, "posted");
  expect(await s.lines()).toEqual([expect.objectContaining({
    text: expect.stringMatching(/^This run didn't finish: /), automation: expect.objectContaining({ failed: true, runId: first }),
  })]);
  const second = await s.runNow(routineId);
  await s.settled(second, "failed");
  expect((await s.run(first)).error).toContain("Scripted addressed agent failure");
  expect((await s.run(second)).error).toBe((await s.run(first)).error);
  expect(await s.lines()).toHaveLength(1);
}, 120_000);

it("tells the main chat about a run missed while the computer was off, which has no conversation of its own", async () => {
  const restartable = await launchRestartableServer({ scripted: true });
  const api = async (method: string, path: string, body?: unknown) => (await fetch(`${restartable.url}${path}`, {
    method, headers: { "content-type": "application/json", origin: restartable.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).json() as Promise<any>;
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Pepper", "--url", restartable.url]) as any;
    const main = bot.activeTaskId as string;
    const { routine } = await api("POST", "/api/routines", {
      name: "Inbox watch", prompt: "Do the Inbox watch check.", botId: bot.id,
      schedule: { type: "interval", everyMinutes: 1_440, anchorAt: Date.now() + 3_600_000 },
    });
    await restartable.stop();
    const file = join(restartable.dataDir, "routines.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    // Its one occurrence is more than 12 hours old, so nothing runs late in its place.
    saved.routines.find((each: any) => each.id === routine.id).nextRunAt = Date.now() - 13 * 3_600_000;
    writeFileSync(file, JSON.stringify(saved));
    await restartable.start();
    await expect.poll(async () => (await api("GET", "/api/routines")).runs.map((run: any) => run.status), { timeout: 30_000 }).toEqual(["missed"]);
    const missed = (await api("GET", "/api/routines")).runs[0];
    expect(missed).toMatchObject({ resultsThreadId: main });
    expect(missed.threadId).toBeUndefined();
    await expect.poll(async () => (await api("GET", `/api/threads/${main}/messages?limit=200`)).messages
      .filter((message: any) => message.routineRun?.runId === missed.id).map((message: any) => message.routineRun.status), { timeout: 10_000 }).toEqual(["missed"]);
    const task = (await api("GET", "/api/bots")).bots.find((each: any) => each.id === bot.id).tasks.find((each: any) => each.threadId === main);
    expect(task.unread).toBe(true);
  } finally {
    await restartable.close();
  }
}, 120_000);

it("keeps a scheduled alert and a kept reply when held reports recover after a real restart", async () => {
  const restartable = await launchRestartableServer({ scripted: true });
  const api = async (method: string, path: string, body?: unknown) => (await fetch(`${restartable.url}${path}`, {
    method, headers: { "content-type": "application/json", origin: restartable.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).json() as Promise<any>;
  const gate = join(restartable.dataDir, "person-turn-done");
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Pepper", "--url", restartable.url]) as any;
    const main = bot.activeTaskId as string;
    const alert = "Acme replied: the invoice is due Friday.";
    const kept = "The full plan: dentist at 4, groceries after.";
    writeFileSync(restartable.planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "person", match: ["Draft the weekly update."], reply: "Here is the weekly update draft.", gateFile: gate },
      { key: "a", match: ["Do the Morning alert check."], reply: alert },
      { key: "b", match: ["Do the Morning alert check."], reply: "NOTHING NEW" },
      { key: "c", match: ["Do the Kept report check."], reply: kept },
    ] } }));
    const messages = async () => (await api("GET", `/api/threads/${main}/messages?limit=200`)).messages as any[];
    const lines = async () => (await messages()).filter((message) => message.automation);
    const routines = async () => (await api("GET", "/api/routines")).routines as any[];
    const runs = async () => (await api("GET", "/api/routines")).runs as any[];
    const run = async (id: string) => (await runs()).find((candidate) => candidate.id === id);
    const settled = (id: string) => expect.poll(async () => (await run(id))?.status, { timeout: 30_000 }).toBe("completed");
    const reported = (id: string, state: string) => expect.poll(async () => (await run(id))?.report?.state, { timeout: 30_000 }).toBe(state);

    // The person's turn keeps the main chat busy so reports wait until after the restart.
    await runControlOmb(["send", "--bot", bot.id, "--task", main, "--text", "Draft the weekly update.", "--url", restartable.url]);
    await expect.poll(async () => (await api("GET", "/api/bots")).bots.find((each: any) => each.id === bot.id).tasks
      .find((each: any) => each.threadId === main)?.busy, { timeout: 20_000 }).toBe(true);
    const { routine: first } = await api("POST", "/api/routines", {
      name: "Morning alert", prompt: "Do the Morning alert check.", botId: bot.id, resultsThreadId: main,
      pauseAfterFiring: true, sameConversation: true,
      schedule: { type: "interval", everyMinutes: 5, anchorAt: Date.now() + 1_000 },
    });
    await expect.poll(async () => (await runs()).find((candidate) => candidate.routineId === first.id)?.id, { timeout: 30_000 }).toEqual(expect.any(String));
    const aId = (await runs()).find((candidate) => candidate.routineId === first.id).id as string;
    await settled(aId);
    expect(await run(aId)).toMatchObject({ triggerSource: "schedule" });
    await reported(aId, "pending");
    const file = join(restartable.dataDir, "routines.json");
    await expect.poll(() => JSON.parse(readFileSync(file, "utf8")).runs.find((candidate: any) => candidate.id === aId)?.report?.replyId,
      { timeout: 10_000 }).toEqual(expect.any(String));
    expect(JSON.parse(readFileSync(file, "utf8")).runs.find((candidate: any) => candidate.id === aId).report)
      .toEqual({ state: "pending", replyId: expect.any(String) });

    const { run: b } = await api("POST", `/api/routines/${first.id}/run`, undefined);
    await settled(b.id);
    await reported(b.id, "quiet");
    expect((await run(b.id)).threadId).toBe((await run(aId)).threadId);

    const { routine: second } = await api("POST", "/api/routines", {
      name: "Kept report", prompt: "Do the Kept report check.", botId: bot.id, resultsThreadId: main,
      enabled: false, sameConversation: false,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    });
    const { run: c } = await api("POST", `/api/routines/${second.id}/run`, undefined);
    await settled(c.id);
    await reported(c.id, "pending");
    expect(await lines()).toEqual([]);

    await restartable.stop();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const cSaved = saved.runs.find((candidate: any) => candidate.id === c.id);
    expect(cSaved.report.state).toBe("pending");
    // A real refused room post is not needed: its saved delivery and keep marks are what a restart restores.
    cSaved.report.postedElsewhere = true;
    cSaved.report.replyKept = true;
    writeFileSync(file, JSON.stringify(saved));
    await restartable.start();

    await expect.poll(async () => (await messages()).filter((message) => message.text === alert).length, { timeout: 30_000 }).toBe(1);
    await expect.poll(async () => (await run(aId))?.report?.state, { timeout: 30_000 }).toBe("posted");
    const [aLine] = (await messages()).filter((message) => message.text === alert);
    expect((await run(aId)).report).toEqual({ state: "posted", threadId: main, messageId: aLine.id });
    await expect.poll(async () => (await routines()).find((candidate) => candidate.id === first.id)?.enabled, { timeout: 30_000 }).toBe(false);
    expect((await routines()).find((candidate) => candidate.id === first.id)).toMatchObject({ enabled: false, pausedAfterFiringAt: expect.any(Number) });
    await expect.poll(async () => (await messages()).filter((message) => message.text === kept).length, { timeout: 30_000 }).toBe(1);
    expect((await messages()).filter((message) => message.text === alert)).toHaveLength(1);
    expect((await messages()).filter((message) => message.text === kept)).toHaveLength(1);
  } finally {
    await restartable.close();
  }
}, 120_000);

it("brings the files a run sent with attach_file into its report", async () => {
  const s = await server();
  const folder = join(s.dataDir, "workspaces", s.bot.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "brief.pdf"), "%PDF-brief");
  s.script([{
    key: "run", match: [s.header("Daily brief")], steps: [{ tool: "attach_file", arguments: { path: join(folder, "brief.pdf") } }],
    reply: "Today's brief is attached.",
  }]);
  const id = await s.runNow(await s.routine("Daily brief"));
  await s.settled(id);
  await s.reported(id, "posted");
  expect(await s.lines()).toEqual([expect.objectContaining({
    text: "Today's brief is attached.", attachments: [expect.objectContaining({ kind: "file", name: "brief.pdf" })],
  })]);
  const inRun = await s.messages((await s.run(id)).threadId);
  const reply = inRun.findLast((message) => message.role === "bot" && message.turnTerminal);
  const sentLine = inRun.find((message) => message.attachments?.some((file: any) => file.name === "brief.pdf"));
  expect(sentLine).toMatchObject({ sentInTurn: reply.turnId });
  expect(sentLine).not.toHaveProperty("turnId");
}, 120_000);

it("leaves the images a run's tools returned in the run, and reports the files it sent", async () => {
  const calls = join(mkdtempSync(join(tmpdir(), "omb-report-files-")), "tool-calls.json");
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TOOL_CALLS_FILE: calls });
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => (await fetch(`${url}${path}`, {
    method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).json() as Promise<any>;
  const { bot } = await runControlOmb(["new-bot", "--name", "Pepper", "--url", url]) as any;
  const folder = join(dataDir, "workspaces", bot.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "brief.pdf"), "%PDF-brief");
  const page = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  writeFileSync(calls, JSON.stringify([
    { name: "Read", input: { file_path: "brief.pdf" }, output: [{ type: "image", source: { type: "base64", media_type: "image/png", data: page } }] },
    { name: "attach_file", server: "agents", input: { path: join(folder, "brief.pdf") } },
  ]));
  const { routine } = await api("POST", "/api/routines", {
    name: "Daily brief", prompt: "Do the Daily brief check.", botId: bot.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
  });
  const { run: { id } } = await api("POST", `/api/routines/${routine.id}/run`);
  const run = async () => (await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.id === id);
  await expect.poll(async () => (await run())?.report?.state, { timeout: 30_000 }).toBe("posted");
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
  const inRun = (await messages((await run()).threadId)).flatMap((message) => message.attachments ?? []);
  expect(inRun).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "image", fromTool: true }), expect.objectContaining({ kind: "file", name: "brief.pdf" })]));
  const report = (await messages(bot.activeTaskId)).filter((message) => message.automation);
  expect(report).toEqual([expect.objectContaining({ attachments: [expect.objectContaining({ kind: "file", name: "brief.pdf" })] })]);
}, 120_000);
