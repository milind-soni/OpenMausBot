import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { TRANSIENT_RETRY_TEXT } from "./host/chief-notices.ts";
import { rebuiltSessionNotice } from "./resume-recovery.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { onOwnServer, sharedServer, type ServerTurn } from "./testing/shared-server.ts";
import { openSse } from "./testing/sse.ts";

/** A fixture turn's launch instructions plus its own message, where changed parts arrive when the process was kept warm. */
const told = (turn: any): string => {
  const content = turn.prompt?.message?.content;
  return `${turn.system}\n${typeof content === "string" ? content : JSON.stringify(content ?? "")}`;
};

/** A helper's main chat after a hand-off: what it held before, and one quiet line that opens the thread the work ran in. */
const withHandedLine = (before: any[], botId: string, threadId: string) => [...before,
  expect.objectContaining({ role: "bot", kind: "activity", threadRef: expect.objectContaining({ botId, threadId }), tool: expect.objectContaining({ nameCode: "chat.notice.askedMe" }) })];

/** The fake engine's one-shot replies, which it looks up at each call; without the file it has none. */
const textRoutes = join(tmpdir(), `omb-direct-coordination-routes-${process.pid}.json`);
const launch = (fakeEnv: NodeJS.ProcessEnv = {}) =>
  launchVerificationServer({ ...process.env, FAKE_CLAUDE_TEXT_ROUTES: textRoutes, ...fakeEnv }, undefined, undefined, undefined, undefined, { scripted: true });
const onSharedServer = sharedServer(launch);

/** A test with an environment of its own runs on a server of its own.
 * With OMB_TEST_DESKTOP_OWNER_TOKEN it runs as the desktop app runs it, every change carrying the app's owner capability. */
async function fixture(test: (f: any) => Promise<void>, fakeEnv: NodeJS.ProcessEnv = {}, ownServer = Object.keys(fakeEnv).length > 0) {
  const desktopOwner = fakeEnv.OMB_TEST_DESKTOP_OWNER_TOKEN;
  const realFetch = globalThis.fetch;
  if (desktopOwner) globalThis.fetch = (input, init = {}) => realFetch(input, { ...init,
    headers: { ...Object.fromEntries(new Headers(init.headers)), "x-openmausbot-desktop-owner": desktopOwner } });
  const run = (turn: ServerTurn) => withTeam(turn, test);
  try { await (ownServer ? onOwnServer(() => launch(fakeEnv), run) : onSharedServer(run)); } finally { globalThis.fetch = realFetch; }
}

/** For a test that changes a provider's settings. */
const fixtureOnOwnServer = (test: (f: any) => Promise<void>) => fixture(test, {}, true);

async function withTeam({ session, dir, own }: ServerTurn, test: (f: any) => Promise<void>) {
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  const chief = (await cli("new-bot", "--name", "Clive", "--section", "Leadership")).bot;
  const lead = (await cli("new-bot", "--name", "Engineering lead", "--section", "Engineering")).bot;
  const specialist = (await cli("new-bot", "--name", "Reviewer", "--section", "Engineering")).bot;
  await api(`/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true }, "PATCH");
  const planPath = join(session.info.dataDir, "room-plan.json");
  const evidencePath = `${planPath}.evidence.jsonl`;
  rmSync(evidencePath, { force: true });
  const plan: Record<string, any> = {
    [chief.id]: { steps: [{ arguments: { bot_ids: [lead.id], message: "Implement and independently verify the CSV export" } }], reply: "Assigned to Engineering", resumeReply: "The requested CSV export is implemented and verified" },
    [lead.id]: { steps: [{ arguments: { bot_ids: [specialist.id], message: "Independently verify the CSV export" } }], reply: "Sent for verification", resumeReply: "Implemented and reviewer confirmed checks" },
    [specialist.id]: { reply: "CSV boundary cases verified" },
  };
  const save = () => writeFileSync(planPath, JSON.stringify(plan));
  const nodes = () => readHandoffs(session.info.dataDir).filter(own);
  const eventsOf = (id: string): string[] => {
    const db = new DatabaseSync(join(session.info.dataDir, "runtime.db"), { readOnly: true });
    try {
      return (db.prepare("SELECT kind FROM assignment_events WHERE assignment_id = ? ORDER BY id").all(id) as Array<{ kind: string }>).map(row => row.kind);
    } finally { db.close(); }
  };
  const evidence = () => existsSync(evidencePath) ? readFileSync(evidencePath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(own) : [];
  const messages = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages;
  const start = async () => { save(); return cli("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Please have Engineering build and independently verify a CSV export. Own the result."); };
  const wait = () => cli("wait", "--bot", chief.id, "--task", chief.activeTaskId, "--timeout", "30");
  /** Until the test ends: the server may be shared. */
  const limitThreads = async (maxConcurrentPerBot: number) => {
    const before = (await api("/api/config")).threads.maxConcurrentPerBot;
    onTestFinished(() => api("/api/config", { threads: { maxConcurrentPerBot: before } }, "PUT"));
    await api("/api/config", { threads: { maxConcurrentPerBot } }, "PUT");
  };
  await test({ session, dir, cli, api, chief, lead, specialist, plan, save, start, wait, nodes, eventsOf, evidence, messages, limitThreads });
}

it("sends cross-bot work onward without resuming either sender", () => fixture(async f => {
  const gate = join(f.dir, "sent-work-ready");
  f.plan[f.chief.id] = { steps: [{ arguments: {
    bot_ids: [f.lead.id], message: "Own the release and send final QA to Reviewer.", thread: "new", reply: "none",
  } }], reply: "Release sent" };
  f.plan[f.lead.id] = { steps: [{ arguments: {
    bot_ids: [f.specialist.id], message: "Own final release QA.", thread: "new", reply: "none",
  } }], reply: "QA sent onward" };
  f.plan[f.specialist.id] = { gateFile: gate, reply: "Release QA complete" };

  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const sendOf = (botId: string) => f.evidence().find((turn: any) => turn.botId === botId)?.evidence
    .find((entry: any) => entry.step?.arguments?.reply === "none")?.response.result;
  const leadSend = () => sendOf(f.lead.id);
  await expect.poll(leadSend, { timeout: 15_000 }).toBeTruthy();
  expect(leadSend().isError).toBeFalsy();
  const sentThread = (botId: string) => JSON.parse(sendOf(botId).content[0].text).receipts[0].threadId;
  await expect.poll(async () => (await f.api("/api/bots?messages=0")).bots
    .find((bot: any) => bot.id === f.specialist.id)?.busy, { timeout: 15_000 }).toBe(true);
  await f.api(`/api/bots/${f.lead.id}`, { visibility: "admins" }, "PATCH");
  writeFileSync(gate, "finish detached work");
  await expect.poll(() => f.evidence().filter((turn: any) => turn.botId === f.specialist.id).length, { timeout: 15_000 }).toBe(1);
  const bots = (await f.api("/api/bots")).bots;
  const leadThread = bots.find((bot: any) => bot.id === f.lead.id).tasks.find((task: any) => task.threadId === sentThread(f.chief.id));
  const qaThread = bots.find((bot: any) => bot.id === f.specialist.id).tasks.find((task: any) => task.threadId === sentThread(f.lead.id));
  expect(leadThread.title).toBe("Own the release and send final QA to Reviewer.");
  expect(qaThread.title).toBe("Own final release QA.");
  const qaMessages = await f.messages(qaThread.threadId);
  expect(qaMessages.some((message: any) => message.text === "Release QA complete")).toBe(true);
  expect(qaMessages.some((message: any) => message.tool?.name?.includes("Send failed"))).toBe(false);
  expect((await f.messages(leadThread.threadId)).some((message: any) => message.text?.includes("Release QA complete"))).toBe(false);
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text?.includes("QA sent") || message.text?.includes("Release QA complete"))).toBe(false);
}), 60_000);

it("lets a teammate answer a one-way ask in the thread that asked, with a notice and nothing more", () => fixture(async f => {
  const asking = f.chief.activeTaskId;
  f.plan[f.chief.id] = { steps: [{ arguments: {
    bot_ids: [f.lead.id], message: `Ask the person which day suits, then tell me in thread ${asking}.`, thread: "new", reply: "none",
  } }], reply: "Asked Engineering", byPrompt: [{ promptIncludes: "Tuesday suits", plan: { reply: "Got Tuesday from Engineering" } }] };
  f.plan[f.lead.id] = { steps: [
    { arguments: { bot_ids: [f.chief.id], message: "Tuesday suits, please plan for it", thread: asking }, expectError: true },
    { arguments: { bot_ids: [f.chief.id], message: "Tuesday suits", thread: asking, reply: "none" } },
  ], reply: "Told Clive" };
  await f.start();
  const sends = () => f.evidence().find((turn: any) => turn.botId === f.lead.id)?.evidence.filter((entry: any) => entry.step?.arguments?.thread === asking);
  await expect.poll(() => sends()?.length, { timeout: 15_000 }).toBe(2);
  const [work, notice] = sends().map((entry: any) => entry.response.result);
  expect(JSON.stringify(work)).toContain("handed you work: answer it there with reply");
  expect(notice.isError).toBeFalsy();
  expect(JSON.parse(notice.content[0].text).receipts[0]).toMatchObject({ threadId: asking });
  await expect.poll(async () => (await f.messages(asking)).some((message: any) => message.text === "Got Tuesday from Engineering"), { timeout: 15_000 }).toBe(true);
  expect((await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id).tasks.filter((task: any) => task.title?.includes("Tuesday"))).toEqual([]);
}), 60_000);

it("marks a failed one-way send so restart recovery cannot duplicate its notice", () => fixture(async f => {
  // The failed send reports an incident to Clive, the lead's Chief; answering it must not send the task again.
  f.plan[f.chief.id] = { steps: [{ arguments: {
    bot_ids: [f.lead.id], message: "Try the task", thread: "new", reply: "none",
  } }], reply: "Sent", byPrompt: [{ promptIncludes: "[From OpenMausBot · incident report", plan: { reply: "Noted the failed send" } }] };
  f.plan[f.lead.id] = { fail: true };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const failureNotice = async () => {
    const lead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
    const tasks = lead?.tasks.filter((item: any) => item.title === "Try the task") ?? [];
    expect(tasks.length).toBeLessThanOrEqual(1);
    if (!tasks[0]) return null;
    const messages = await f.messages(tasks[0].threadId);
    return messages.find((message: any) => message.tool?.name?.startsWith("Send failed")) ?? null;
  };
  await expect.poll(failureNotice, { timeout: 15_000 }).toBeTruthy();
  expect((await failureNotice())?.tool?.handoffId).toEqual(expect.any(String));
}), 45_000);

it("lets a bot ask a bot in another department directly, with nothing set up first", () => fixture(async f => {
  // Engineering lead and Clive, the Chief in Leadership: different departments, no peers list, no grant either way.
  await f.api(`/api/bots/${f.chief.id}`, { managedSections: [] }, "PATCH");
  f.plan[f.lead.id] = {
    steps: [{ arguments: { bot_ids: ["Clive"], message: "Can we upgrade to the latest PHP version?", consult: true } }],
    reply: "Asked Clive", resumeReply: "Clive says yes: the latest PHP is fine for us.",
  };
  f.plan[f.chief.id] = { reply: "Yes, the latest PHP version is fine for us." };
  f.save();
  await f.cli("send", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--text", "Please ask Clive if we can upgrade to the latest PHP version");
  expect((await f.cli("wait", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--timeout", "30")).status).toBe("settled");
  const asked = f.evidence().find((turn: any) => turn.botId === f.lead.id);
  expect(asked.system).toContain("You can reach every other bot on this team, in every department");
  expect(asked.system).toContain("Clive — General assistant (Leadership) [Chief of Staff]");
  const response = asked.evidence.find((entry: any) => entry.step).response;
  expect(response.result.isError).toBeFalsy();
  const child = f.nodes().find((node: any) => node.parentId);
  expect(child).toMatchObject({ botId: f.chief.id, mode: "consult", status: "completed" });
  const said = await f.messages(f.lead.activeTaskId);
  expect(said.some((message: any) => message.tool?.name === "Sent to Clive")).toBe(true);
  expect(said.some((message: any) => message.text === "Clive says yes: the latest PHP is fine for us.")).toBe(true);
}), 45_000);

it("shows a tagged teammate's answer in the asker's chat under its own name", () => fixture(async f => {
  await f.api(`/api/bots/${f.chief.id}`, { managedSections: [] }, "PATCH");
  f.plan[f.lead.id] = {
    steps: [{ arguments: { bot_ids: ["Clive"], message: "Can we upgrade to the latest PHP version?", consult: true } }],
    reply: "Asked Clive", resumeReply: "Nothing to add.",
  };
  f.plan[f.chief.id] = { reply: "Yes, the latest PHP version is fine for us." };
  f.save();
  await f.cli("send", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--text", "@Clive can we upgrade to the latest PHP version?");
  expect((await f.cli("wait", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--timeout", "30")).status).toBe("settled");
  expect(f.evidence().find((turn: any) => turn.botId === f.lead.id).system).toContain("its answer shows in this chat under its own name");
  const said = await f.messages(f.lead.activeTaskId);
  expect(said).toContainEqual(expect.objectContaining({ role: "bot", kind: "text", text: "Yes, the latest PHP version is fine for us.",
    from: expect.objectContaining({ botId: f.chief.id, name: "Clive" }) }));
  expect(said.filter((message: any) => message.roomRequest?.phase === "result")).toHaveLength(1);
  const request = said.find((message: any) => message.role === "user" && message.text.startsWith("@Clive"));
  expect(said.find((message: any) => message.from?.botId === f.chief.id && message.kind === "text").requestMessageId).toBe(request.id);
}), 45_000);

it("lets a teammate the person replies to answer there itself, when the person allowed it", () => fixture(async f => {
  await f.api(`/api/bots/${f.chief.id}`, { managedSections: [] }, "PATCH");
  const consultClive = (message: string) => ({ steps: [{ arguments: { bot_ids: ["Clive"], message, consult: true } }], reply: "Asked Clive", resumeReply: "Nothing to add." });
  const settled = async () => expect((await f.cli("wait", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--timeout", "30")).status).toBe("settled");
  f.plan[f.lead.id] = consultClive("Can we upgrade to the latest PHP version?");
  f.plan[f.chief.id] = { reply: "Yes, the latest PHP version is fine for us." };
  f.save();
  await f.cli("send", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--text", "@Clive can we upgrade to the latest PHP version?");
  await settled();
  const first = (await f.messages(f.lead.activeTaskId)).find((message: any) => message.from?.botId === f.chief.id && message.kind === "text");
  expect(f.evidence().filter((turn: any) => turn.botId === f.lead.id).at(-1).system).not.toContain("asking these existing teammates directly");

  f.plan[f.lead.id] = consultClive("Which minor version?");
  f.plan[f.chief.id] = { reply: "8.4, the current one." };
  f.save();
  const sent = await f.api(`/api/bots/${f.lead.id}/messages`, { threadId: f.lead.activeTaskId, text: "Which minor version?", replyToId: first.id, tagAnswers: true });
  expect(sent.ok).toBe(true);
  await settled();
  expect(f.evidence().filter((turn: any) => turn.botId === f.lead.id).some((turn: any) =>
    turn.system.includes(`The user is asking these existing teammates directly: Clive (${f.chief.id})`))).toBe(true);
  const said = await f.messages(f.lead.activeTaskId);
  const reply = said.find((message: any) => message.role === "user" && message.text === "Which minor version?");
  expect(said).toContainEqual(expect.objectContaining({ role: "bot", kind: "text", text: "8.4, the current one.",
    from: expect.objectContaining({ botId: f.chief.id, name: "Clive" }), requestMessageId: reply.id }));
  expect(said.filter((message: any) => message.roomRequest?.phase === "result")).toHaveLength(2);
}), 60_000);

it.each([false, true])("starts independent work immediately and frees the Chief while waiting (source fails: %s)", fail => fixture(async f => {
  const sourceGate = join(f.dir, "source-ready");
  const childGate = join(f.dir, "child-ready");
  f.plan[f.chief.id].gateFile = sourceGate;
  f.plan[f.chief.id].fail = fail;
  f.plan[f.lead.id] = { gateFile: childGate, reply: "CSV export implemented and checked", expectContextIncludes: ["[LIVE TEAMMATES]", `[id: ${f.specialist.id}]`] };
  await f.start();
  await expect.poll(() => f.nodes().find((n: any) => n.botId === f.lead.id)?.status, { timeout: 15_000 }).toBe("running");
  expect(f.nodes().find((n: any) => n.botId === f.chief.id).status).toBe("source");
  writeFileSync(sourceGate, "finish the fixture source turn");
  const readChief = async () => (await f.api("/api/bots?messages=0")).bots.find((b: any) => b.id === f.chief.id);
  await expect.poll(async () => {
    const b = await readChief();
    return !b.busy && b.waitingForTeammates && b.tasks.find((t: any) => t.threadId === f.chief.activeTaskId)?.waitingForTeammates;
  }, { timeout: 30_000 }).toBe(true);
  await f.api(`/api/bots/${f.chief.id}/tasks/${f.chief.activeTaskId}`, { approvalMode: "ask" }, "PATCH");
  expect(f.nodes().find((n: any) => n.botId === f.lead.id).status).toBe("running");
  writeFileSync(childGate, "complete the fixture teammate");
  await expect.poll(() => f.nodes().find((n: any) => n.botId === f.chief.id)?.status, { timeout: 15_000 }).toBe("completed");
  expect((await f.wait()).status).toBe("settled");
  expect((await f.messages(f.chief.activeTaskId)).filter((m: any) => m.text === f.plan[f.chief.id].resumeReply)).toHaveLength(1);
  await expect.poll(async () => {
    const b = await readChief();
    return { busy: b.busy, waitingForTeammates: b.waitingForTeammates };
  }, { timeout: 15_000 }).toEqual({ busy: false, waitingForTeammates: false });
}), 60_000);

it("coordinates a lead and its specialist from ordinary chat, returns to Clive, and leaves unrelated tasks untouched", () => fixture(async f => {
  const originalLead = await f.messages(f.lead.activeTaskId);
  const originalSpecialist = await f.messages(f.specialist.activeTaskId);
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  expect(f.evidence().map((turn: any) => turn.botId)).toEqual([f.chief.id, f.lead.id, f.specialist.id, f.lead.id, f.chief.id]);
  expect(f.nodes().every((node: any) => !node.groupId && node.status === "completed")).toBe(true);
  expect((await f.api("/api/bots")).groups).toEqual([]);
  const workThread = (botId: string) => f.nodes().find((node: any) => node.botId === botId).threadId;
  expect(await f.messages(f.lead.activeTaskId)).toEqual(withHandedLine(originalLead, f.lead.id, workThread(f.lead.id)));
  expect(await f.messages(f.specialist.activeTaskId)).toEqual(withHandedLine(originalSpecialist, f.specialist.id, workThread(f.specialist.id)));
  const transcript = await f.messages(f.chief.activeTaskId);
  const request = transcript.find((message: any) => message.role === "user" && message.text?.startsWith("Please have Engineering build"));
  const receipt = transcript.find((message: any) => message.tool?.name === "Sent to Engineering lead");
  expect(receipt.requestMessageId).toBe(request.id);
  expect(receipt.threadRef).toMatchObject({ botId: f.lead.id, threadId: f.nodes().find((node: any) => node.botId === f.lead.id).threadId });
  expect(receipt.threadRef.threadId).not.toBe(f.lead.activeTaskId);
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "The requested CSV export is implemented and verified")).toBe(true);
  const bots = (await f.api("/api/bots")).bots;
  expect(bots.find((bot: any) => bot.id === f.lead.id).managedSections).toBeUndefined();
  const turn = f.evidence().find((entry: any) => entry.botId === f.lead.id);
  const leadTools = turn.evidence[0].result.tools;
  const tools = leadTools.map((tool: any) => tool.name);
  expect(tools).toContain("coordinate_bots");
  expect(tools).toContain("assignment_status");
  for (const alias of ["delegate_bot", "ask_bot", "send_to_bot", "check_delegation", "wait_delegation"]) expect(tools).not.toContain(alias);
  const chiefTools = f.evidence()[0].evidence[0].result.tools;
  const selfThread = chiefTools.find((tool: any) => tool.name === "start_thread");
  expect(selfThread.description).toContain("Opens a job on yourself");
  expect(selfThread.inputSchema.properties.bot_id).toBeUndefined();
  expect(bots.find((bot: any) => bot.id === f.lead.id).tasks.find((task: any) => task.threadId === receipt.threadRef.threadId).openedBy)
    .toMatchObject({ botId: f.chief.id, name: "Clive" });
  expect(turn.system).toContain("only an actual coordinate_bots result proves that teammate participated");
}), 45_000);

it("shows a settled delegation and its resume in the parent thread, and notifies once, with the answer", () => fixture(async f => {
  const stream = await openSse(`${f.session.info.url}/api/events`);
  try {
    await f.start();
    expect((await f.wait()).status).toBe("settled");
    // f.wait() resolves through the control CLI poll, independent of the SSE reader: until() proves the "done" is stored first.
    await stream.until(frame => frame.kind === "notify" && frame.notification?.kind === "done" && frame.notification.botId === f.chief.id);
    // The results coming back to the bot that asked notify nobody: its answer, the one "done", is what the person needs.
    const notes = stream.frames.filter(frame => frame.kind === "notify").map(frame => frame.notification);
    expect(notes.map(note => [note.kind, note.botId]), JSON.stringify(notes)).toEqual([["done", f.chief.id]]);
    expect(notes[0]).toMatchObject({ threadId: f.chief.activeTaskId, title: "Clive finished" });
    const { bots } = await f.api("/api/bots?messages=0");
    const work = bots.find((bot: any) => bot.id === f.lead.id).tasks.find((task: any) => task.openedBy?.botId === f.chief.id);
    expect(work.unread, "no unread mark, on the desktop or the phone's To review, for a teammate's own step").toBeFalsy();
    expect(bots.find((bot: any) => bot.id === f.chief.id).tasks.find((task: any) => task.threadId === f.chief.activeTaskId).unread, "the person's own conversation still is").toBe(true);
    expect(stream.frames.some(frame => frame.kind === "notify" && frame.notification?.kind === "done"
      && (frame.notification.botId === f.lead.id || frame.notification.botId === f.specialist.id))).toBe(false);
    const chips = (await f.messages(f.chief.activeTaskId))
      .filter((message: any) => message.kind === "activity" && message.tool?.name.startsWith("Resumed with "));
    expect(chips.map((message: any) => message.tool.name)).toEqual(["Resumed with Engineering lead results, reviewing"]);
    const returned = f.evidence().find((turn: any) => turn.botId === f.chief.id && turn.resumed);
    expect(returned).toBeDefined();
    const prompt = told(returned);
    expect(prompt).not.toContain("Now reply to the user's latest message");
    expect(prompt).toContain("Please have Engineering build and independently verify a CSV export.");
    expect(prompt).toContain("Implemented and reviewer confirmed checks");
  } finally { stream.close(); }
}), 45_000);

it.each(["resume", "stop", "failed resume", "failed root"] as const)("keeps a guarded Chief request exact through coordination and %s", action => fixture(async f => {
  const threadId = f.chief.activeTaskId;
  const sendId = randomUUID();
  const route = `/api/bots/${f.chief.id}/requests/${sendId}`;
  const gate = join(f.dir, "guarded-coordination.gate");
  const evidence: unknown[] = [{ fixture: f.session.info, action }];
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const response = await fetch(f.session.info.url + path, { method,
      headers: { "content-type": "application/json", origin: f.session.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    evidence.push({ method, path, body, status: response.status, result });
    expect(response.status, JSON.stringify(result)).toBe(expected); return result;
  };
  try {
    await api("PATCH", `/api/bots/${f.chief.id}`, { parkDirectMessages: true });
    await api("PATCH", `/api/bots/${f.chief.id}/tasks/${threadId}`, { approvalMode: "ask" });
    f.plan[f.lead.id] = { gateFile: gate, reply: "The gated CSV export check passed" };
    f.plan[f.chief.id].failResumed = action === "failed resume";
    f.save();
    const before = await api("GET", `/api/threads/${threadId}/messages`);
    const accepted = await api("POST", `/api/bots/${f.chief.id}/messages/guarded`, {
      threadId, sendId, text: "Coordinate the gated CSV export check and own the result.", expectedActiveLeafId: before.activeLeafId,
    }, 202);
    const snapshot = () => api("GET", `${route}?threadId=${threadId}`);
    await expect.poll(async () => {
      const current = await snapshot();
      return current.phase === "waiting" && current.activeTurnId === null &&
        current.messages.some((message: any) => message.text === "Assigned to Engineering" && message.turnTerminal);
    }, { timeout: 15_000 }).toBe(true);
    const waiting = await snapshot();
    expect(waiting).toMatchObject({ messageId: accepted.message.id, phase: "waiting", activeTurnId: null, executionId: expect.any(String) });
    expect(waiting.messages[0]).toMatchObject({ id: accepted.message.id, sendId, role: "user" });
    expect(waiting.messages.at(-1).id).toBe(waiting.activeLeafId);
    expect(waiting.messages.find((message: any) => message.text === "Assigned to Engineering").requestMessageId).toBe(accepted.message.id);
    await expect.poll(() => f.nodes().find((node: any) => node.botId === f.lead.id)?.status, { timeout: 15_000 }).toBe("running");
    const child = f.nodes().find((node: any) => node.botId === f.lead.id);
    await api("PATCH", `/api/bots/${f.chief.id}/tasks/${threadId}`, { approvalMode: "ask" });
    const target = { threadId, messageId: waiting.messageId, expectedActiveLeafId: waiting.activeLeafId,
      expectedTurnId: waiting.activeTurnId, expectedExecutionId: waiting.executionId };
    if (action === "failed root") {
      await api("PATCH", `/api/bots/${f.chief.id}`, { chiefOfStaff: false, hidden: true });
      writeFileSync(gate, "release the isolated teammate after its root lost its Chief");
      await expect.poll(() => f.nodes().find((node: any) => node.id === waiting.executionId)?.status, { timeout: 15_000 }).toBe("failed");
      const finalWait = await f.wait();
      evidence.push({ command: ["wait", "--bot", f.chief.id, "--task", threadId, "--timeout", "30"], result: finalWait });
      expect(finalWait.status).toBe("settled");
      const failed = await snapshot();
      expect(failed).toMatchObject({ messageId: accepted.message.id, phase: "untracked", activeTurnId: null, executionId: waiting.executionId });
      expect(failed.messages[0].requestPending).toBe(true);
      expect(failed.messages[0].requestCancelled).not.toBe(true);
      expect(failed.messages.find((message: any) => message.turnTerminal)).toMatchObject({
        text: "Assigned to Engineering", requestMessageId: accepted.message.id, turnSucceeded: true,
      });
      expect(failed.messages.some((message: any) => message.text === "The requested CSV export is implemented and verified")).toBe(false);
      expect(f.evidence().filter((turn: any) => turn.botId === f.chief.id)).toHaveLength(1);
      evidence.push({ command: ["messages", "--bot", f.chief.id, "--task", threadId, "--limit", "30"],
        result: await f.cli("messages", "--bot", f.chief.id, "--task", threadId, "--limit", "30") });
      return;
    }
    if (action === "stop") {
      await api("POST", `${route}/interrupt`, { ...target, expectedExecutionId: null }, 409);
      expect(await api("POST", `${route}/interrupt`, target)).toEqual({ ok: true, outcome: "stopped" });
      await api("POST", `${route}/interrupt`, target, 409);
      // Stop means stop: the teammate working for the request ends with it.
      expect(f.nodes().find((node: any) => node.botId === f.lead.id).status).toBe("cancelled");
    }
    writeFileSync(gate, "finish only the isolated teammate");
    const childWait = await f.cli("wait", "--bot", f.lead.id, "--task", child.threadId, "--timeout", "20");
    evidence.push({ command: ["wait", "--bot", f.lead.id, "--task", child.threadId, "--timeout", "20"], result: childWait });
    expect(childWait.status).toBe("settled");
    await expect.poll(() => f.nodes().find((node: any) => node.botId === f.lead.id).status).toBe(action === "stop" ? "cancelled" : "completed");
    const finalWait = await f.wait();
    evidence.push({ command: ["wait", "--bot", f.chief.id, "--task", threadId, "--timeout", "30"], result: finalWait });
    expect(action === "failed resume" ? ["settled", "failed"] : ["settled"]).toContain(finalWait.status);
    if (action === "stop") {
      // Give an erroneously queued resume time to handshake and publish a turn.
      await new Promise(resolve => setTimeout(resolve, 350));
      expect(f.evidence().filter((turn: any) => turn.botId === f.chief.id)).toHaveLength(1);
      const messages = await f.messages(threadId);
      expect(new Set(messages.filter((message: any) => message.turnId).map((message: any) => message.turnId)).size).toBe(1);
      expect(messages.some((message: any) => message.text === "The requested CSV export is implemented and verified")).toBe(false);
      await api("POST", `${route}/interrupt`, target, 409);
    } else if (action === "failed resume") {
      const failed = await snapshot();
      expect(failed).toMatchObject({ messageId: accepted.message.id, phase: "untracked", activeTurnId: null });
      expect(failed.executionId).not.toBe(waiting.executionId);
      const initial = failed.messages.find((message: any) => message.turnTerminal);
      expect(initial).toMatchObject({ text: "Assigned to Engineering", requestMessageId: accepted.message.id, turnSucceeded: true });
      expect(failed.messages.findLast((message: any) => message.turnSucceeded !== undefined).turnSucceeded).toBe(false);
      expect(failed.messages.some((message: any) => message.text === "The requested CSV export is implemented and verified")).toBe(false);
      expect(f.evidence().map((turn: any) => turn.botId)).toEqual([f.chief.id, f.lead.id, f.chief.id]);
      await api("POST", `${route}/interrupt`, target, 409);
    } else {
      const settled = await snapshot();
      expect(settled).toMatchObject({ messageId: accepted.message.id, phase: "settled", activeTurnId: null, executionId: expect.any(String) });
      expect(settled.executionId).not.toBe(waiting.executionId);
      expect(settled.messages[0].id).toBe(accepted.message.id);
      expect(settled.messages.at(-1).id).toBe(settled.activeLeafId);
      for (let index = 1; index < settled.messages.length; index++) expect(settled.messages[index].parentId).toBe(settled.messages[index - 1].id);
      const replies = settled.messages.filter((message: any) => message.role === "bot" && message.kind === "text" && message.turnTerminal);
      expect(replies.map((message: any) => message.text)).toEqual(["Assigned to Engineering", "The requested CSV export is implemented and verified"]);
      expect(new Set(replies.map((message: any) => message.turnId)).size).toBe(2);
      expect(settled.messages.filter((message: any) => message.turnId).every((message: any) => message.requestMessageId === accepted.message.id)).toBe(true);
      expect(f.evidence().map((turn: any) => turn.botId)).toEqual([f.chief.id, f.lead.id, f.chief.id]);
      await api("POST", `${route}/interrupt`, target, 409);
    }
    evidence.push({ command: ["messages", "--bot", f.chief.id, "--task", threadId, "--limit", "30"],
      result: await f.cli("messages", "--bot", f.chief.id, "--task", threadId, "--limit", "30") });
  } finally {
    const evidencePath = `${f.session.info.logPath}.guarded-coordination-${action.replaceAll(" ", "-")}.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.info(JSON.stringify({ evidencePath, logPath: f.session.info.logPath }));
  }
}), 45_000);

it("opens a fresh thread on a teammate with coordinate_bots thread \"new\" and gets the result back", () => fixture(async f => {
  const originalLead = await f.messages(f.lead.activeTaskId);
  f.plan[f.chief.id] = { steps: [{ arguments: { bot_ids: [f.lead.id], message: "NEW_THREAD_BRIEF verify the CSV export yourself", thread: "new" } }],
    reply: "Opened a fresh thread", resumeReply: "The fresh thread reported back" };
  f.plan[f.lead.id] = { reply: "NEW_THREAD_RESULT verified" };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const answered = f.evidence()[0].evidence.find((entry: any) => entry.step?.arguments?.thread === "new").response.result;
  expect(answered.isError).toBeFalsy();
  expect(answered.content[0].text).not.toMatch(/Deprecated|alias/);
  const child = f.nodes().find((node: any) => node.botId === f.lead.id);
  expect(child).toMatchObject({ mode: "work", reply: "resume", status: "completed", text: expect.stringContaining("NEW_THREAD_BRIEF") });
  const lead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
  expect(lead.tasks.find((task: any) => task.threadId === child.threadId)).toMatchObject({ title: "NEW_THREAD_BRIEF verify the CSV export yourself", openedBy: { botId: f.chief.id, name: "Clive" } });
  expect(child.threadId).not.toBe(f.lead.activeTaskId);
  expect(await f.messages(f.lead.activeTaskId)).toEqual(withHandedLine(originalLead, f.lead.id, child.threadId));
  expect(f.evidence().map((turn: any) => turn.botId)).toEqual([f.chief.id, f.lead.id, f.chief.id]);
  const chiefChat = await f.messages(f.chief.activeTaskId);
  expect(chiefChat.filter((message: any) => message.role === "bot" && message.text === "The fresh thread reported back")).toHaveLength(1);
  expect(JSON.stringify(chiefChat)).not.toContain("NEW_THREAD_RESULT verified");
}), 45_000);

it("tells a client that the Chief is alive while its review of a fresh thread's result is held back", () => fixture(async f => {
  f.plan[f.chief.id] = { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Verify the CSV export yourself", thread: "new" } }], reply: "Opened a fresh thread", resumeReply: "HELD_REVIEW is ready" };
  f.plan[f.lead.id] = { reply: "Verified" };
  const stream = await openSse(`${f.session.info.url}/api/events`);
  try {
    await f.start();
    const shows = (frame: any) => frame.threadId === f.chief.activeTaskId && JSON.stringify(frame).includes("HELD_REVIEW");
    await stream.until(shows, 30_000);
    const before = stream.frames.slice(0, stream.frames.findIndex(shows)).filter(frame => frame.kind === "runtime" && frame.event.threadId === f.chief.activeTaskId).map(frame => frame.event);
    const review = before.slice(before.findLastIndex(event => event.type === "turn.started"));
    expect(review.filter(event => event.type === "item.updated" && event.itemType === "reasoning")).toHaveLength(1);
    expect(JSON.stringify(stream.frames.slice(0, stream.frames.findIndex(shows)))).not.toContain("HELD_REVIEW");
  } finally { stream.close(); }
}), 45_000);

it("closes a thread \"new\" opened once its result is back, and opens it again for a follow-up sent to it", () => fixture(async f => {
  const gate = join(f.dir, "follow-up.gate");
  const opening = [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "FRESH_BRIEF verify the CSV export yourself", thread: "new" } }], reply: "Opened a fresh thread" },
    { reply: "The fresh thread reported back" },
  ];
  f.plan[f.chief.id] = { turns: opening };
  f.plan[f.lead.id] = { turns: [{ reply: "FRESH_RESULT verified" }, { gateFile: gate, reply: "FRESH_RESULT checked again" }] };
  const leadTask = async (threadId: string) => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks.find((task: any) => task.threadId === threadId);
  const leadNodes = () => f.nodes().filter((node: any) => node.botId === f.lead.id);
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const [child] = leadNodes();
  const closed = await leadTask(child.threadId);
  expect(closed.openedBy).not.toHaveProperty("kind");
  expect(closed.openedBy.oneShot).toBe(true);
  expect(closed.closedBy).toMatchObject({ botId: f.chief.id, name: "Clive" });
  expect(closed.archivedAt).toBe(closed.closedBy.at);
  expect((await f.messages(child.threadId)).map((message: any) => message.text).filter(Boolean).join("\n")).toContain("FRESH_RESULT verified");
  expect(await leadTask(f.lead.activeTaskId)).not.toHaveProperty("closedBy");

  f.plan[f.chief.id] = { turns: [...opening,
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "FRESH_FOLLOW_UP check it once more", thread: child.threadId } }], reply: "Sent the follow-up" },
    { reply: "The follow-up reported back" },
  ] };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Ask them to check once more in that thread.");
  await expect.poll(() => leadNodes().at(-1)?.status, { timeout: 15_000 }).toBe("running");
  expect(leadNodes().map((node: any) => node.threadId)).toEqual([child.threadId, child.threadId]);
  expect(await leadTask(child.threadId)).not.toHaveProperty("closedBy");
  expect(await leadTask(child.threadId)).not.toHaveProperty("archivedAt");
  writeFileSync(gate, "go");
  expect((await f.wait()).status).toBe("settled");
  await expect.poll(async () => (await leadTask(child.threadId)).closedBy, { timeout: 15_000 }).toMatchObject({ botId: f.chief.id });
  expect((await leadTask(child.threadId)).archivedAt).toBeGreaterThan(closed.archivedAt);
}), 90_000);

it("leaves one quiet line in the teammate's main chat for a hand-off, which opens its thread and is no turn and no context", () => fixture(async f => {
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "OCTOPUS_BRIEF find three octopus facts", thread: "new", title: "Octopus facts" } }], reply: "Asked the lead" },
    { reply: "The lead reported back" },
  ] };
  f.plan[f.lead.id] = { turns: [{ reply: "OCTOPUS_RESULT three facts" }, { reply: "MAIN_CHAT_REPLY hello" }] };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const [child] = f.nodes().filter((node: any) => node.botId === f.lead.id);
  expect(child.threadId).not.toBe(f.lead.activeTaskId);
  const lines = (await f.messages(f.lead.activeTaskId)).filter((message: any) => message.threadRef?.threadId === child.threadId);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ role: "bot", kind: "activity", threadRef: { botId: f.lead.id, threadId: child.threadId, title: "Octopus facts" },
    tool: { name: "Clive asked me: Octopus facts", ok: true, nameCode: "chat.notice.askedMe", nameParams: { bot: "Clive", title: "Octopus facts" } },
    askedBy: { botId: f.chief.id, name: "Clive", threadIds: [child.threadId] } });
  expect(lines[0].tool).not.toHaveProperty("itemId");
  // A record, not an announcement: the lead's main chat is not marked unread for it.
  const leadBot = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
  expect(leadBot.tasks.find((task: any) => task.threadId === f.lead.activeTaskId).unread).toBeFalsy();
  // The hand-off ran in its own thread; the main chat took no turn for the line.
  expect(f.evidence().filter((turn: any) => turn.botId === f.lead.id).map((turn: any) => turn.threadId)).toEqual([child.threadId]);
  // The hand-off's own turn, which started after the line was written, does not read it either.
  expect(told(f.evidence().find((turn: any) => turn.botId === f.lead.id))).not.toContain("asked me");

  await f.cli("send", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--text", "Hello there");
  expect((await f.cli("wait", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--timeout", "30")).status).toBe("settled");
  const mainTurn = f.evidence().filter((turn: any) => turn.botId === f.lead.id).at(-1);
  expect(mainTurn.threadId).toBe(f.lead.activeTaskId);
  expect(told(mainTurn)).toContain("Hello there");
  // The line itself never reaches the model (the thread's title may, through the bot's own recent-work notes).
  expect(told(mainTurn)).not.toContain("asked me");
}), 60_000);

it("reruns an identical brief with rework=true in the archived thread \"new\" opened, which leaves the archive while it runs", () => fixture(async f => {
  const brief = "REWORK_BRIEF run the export check";
  const gate = join(f.dir, "rework.gate");
  const opening = [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: brief, thread: "new" } }], reply: "Opened a fresh thread" },
    { reply: "The fresh thread reported back" },
  ];
  f.plan[f.chief.id] = { turns: opening };
  f.plan[f.lead.id] = { turns: [{ reply: "REWORK_RESULT first" }, { gateFile: gate, reply: "REWORK_RESULT second" }] };
  const leadTask = async (threadId: string) => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks.find((task: any) => task.threadId === threadId);
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const child = f.nodes().find((node: any) => node.botId === f.lead.id);
  await expect.poll(async () => (await leadTask(child.threadId)).archivedAt, { timeout: 15_000 }).toBeTypeOf("number");

  f.plan[f.chief.id] = { turns: [...opening,
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: brief, thread: child.threadId, rework: true } }], reply: "Sent it again" },
    { reply: "The rework reported back" },
  ] };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Have them run it once more in that thread.");
  await expect.poll(() => f.nodes().filter((node: any) => node.botId === f.lead.id).at(-1)?.status, { timeout: 15_000 }).toBe("running");
  // The sender's turn records its call once that turn is written down, which can land just after the work starts.
  await expect.poll(() => f.evidence().filter((turn: any) => turn.botId === f.chief.id).at(-1)?.evidence?.some((entry: any) => entry.step?.arguments?.rework === true), { timeout: 15_000 }).toBe(true);
  const [sent] = f.evidence().filter((turn: any) => turn.botId === f.chief.id).at(-1).evidence.filter((entry: any) => entry.step).map((entry: any) => entry.response.result);
  expect(sent.isError).toBeFalsy();
  expect(JSON.parse(sent.content[0].text).receipts[0]).toMatchObject({ outcome: "queued", threadId: child.threadId });
  const reopened = await leadTask(child.threadId);
  expect(reopened).not.toHaveProperty("archivedAt");
  expect(reopened).not.toHaveProperty("closedBy");
  writeFileSync(gate, "go");
  expect((await f.wait()).status).toBe("settled");
  await expect.poll(async () => (await leadTask(child.threadId)).archivedAt, { timeout: 15_000 }).toBeTypeOf("number");
  expect((await f.messages(child.threadId)).map((message: any) => message.text).filter(Boolean).join("\n")).toContain("REWORK_RESULT second");
}), 90_000);

it("lets the opener list and close a thread \"new\" opened after it was archived", () => fixture(async f => {
  f.plan[f.chief.id] = { steps: [{ arguments: { bot_ids: [f.lead.id], message: "LISTED_BRIEF verify the CSV export yourself", thread: "new" } }],
    reply: "Opened a fresh thread", resumeReply: "The fresh thread reported back" };
  f.plan[f.lead.id] = { reply: "LISTED_RESULT verified" };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const child = f.nodes().find((node: any) => node.botId === f.lead.id);
  await expect.poll(async () => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks
    .find((task: any) => task.threadId === child.threadId).archivedAt, { timeout: 15_000 }).toBeTypeOf("number");
  f.plan[f.chief.id] = { steps: [
    { tool: "list_threads", arguments: {} },
    { tool: "close_thread", arguments: { thread_id: child.threadId } },
  ], reply: "Checked the finished thread" };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Find the finished engineering thread and close it.");
  expect((await f.wait()).status).toBe("settled");
  const [listed, closed] = f.evidence().at(-1).evidence.filter((entry: any) => entry.step).map((entry: any) => entry.response.result);
  const { title } = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks.find((task: any) => task.threadId === child.threadId);
  expect(listed.content[0].text).toContain(`- #${title} (on @Engineering lead, closed, archived: no longer in the person's sidebar) [thread id: ${child.threadId}]`);
  expect(closed.isError).toBeFalsy();
  expect(closed.content[0].text).toBe(`#${title} on @Engineering lead was already closed by @Clive, so nothing changed. It is archived: it is no longer in the person's sidebar.`);
}), 60_000);

it("keeps a thread \"new\" opened open when a person wrote in it before its result came back", () => fixture(async f => {
  const ready = join(f.dir, "person-wrote.ready"), gate = join(f.dir, "person-wrote.gate");
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "JOINED_BRIEF verify the CSV export yourself", thread: "new" } }], reply: "Opened a fresh thread" },
    { reply: "The fresh thread reported back" },
  ] };
  f.plan[f.lead.id] = { turns: [{ readyFile: ready, gateFile: gate, reply: "JOINED_RESULT verified" }, { reply: "JOINED_RESULT noted" }] };
  const leadTask = async (threadId: string) => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks.find((task: any) => task.threadId === threadId);
  const stream = await openSse(`${f.session.info.url}/api/events`);
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.botId === f.lead.id)?.status, { timeout: 15_000 }).toBe("running");
  const child = f.nodes().find((node: any) => node.botId === f.lead.id);
  await expect.poll(() => existsSync(ready), { timeout: 15_000 }).toBe(true);
  await f.api(`/api/bots/${f.lead.id}/messages`, { text: "Also check the header row while you are there.", threadId: child.threadId });
  await expect.poll(async () => (await f.messages(child.threadId)).some((message: any) => message.role === "user" && !message.peerAsk && message.text === "Also check the header row while you are there."), { timeout: 15_000 }).toBe(true);
  writeFileSync(gate, "go");
  expect((await f.wait()).status).toBe("settled");
  expect(f.nodes().find((node: any) => node.id === child.id)).toMatchObject({ status: "completed", humanIntervened: true });
  expect(f.evidence().filter((turn: any) => turn.botId === f.chief.id)).toHaveLength(1);
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "The fresh thread reported back")).toBe(false);
  expect(JSON.stringify(await f.messages(f.chief.activeTaskId))).not.toContain("JOINED_RESULT verified");
  await expect.poll(async () => (await leadTask(child.threadId)).busy, { timeout: 15_000 }).toBeFalsy();
  stream.close();
  expect(stream.frames.some(frame => frame.kind === "bot" && frame.bot?.id === f.lead.id
    && frame.bot.tasks?.find((task: any) => task.threadId === child.threadId)?.closedBy)).toBe(false);
  expect(await leadTask(child.threadId)).not.toHaveProperty("closedBy");
}), 90_000);

it("names a fresh teammate thread with coordinate_bots title", () => fixture(async f => {
  f.plan[f.chief.id] = { steps: [{ arguments: { bot_ids: [f.lead.id], message: "TITLED_BRIEF verify the CSV export yourself", thread: "new", title: "CSV export: verify" } }],
    reply: "Opened a titled thread", resumeReply: "The titled thread reported back" };
  f.plan[f.lead.id] = { reply: "TITLED_RESULT verified" };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const answered = f.evidence()[0].evidence.find((entry: any) => entry.step?.arguments?.title).response.result;
  expect(answered.isError).toBeFalsy();
  const child = f.nodes().find((node: any) => node.botId === f.lead.id);
  const lead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
  expect(lead.tasks.find((task: any) => task.threadId === child.threadId)).toMatchObject({ title: "CSV export: verify", openedBy: { botId: f.chief.id, name: "Clive" } });
}), 45_000);

it("lets the opener find and close the completed task", () => fixture(async f => {
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const child = f.nodes().find((node: any) => node.botId === f.lead.id);
  const lead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
  expect(lead.tasks).toHaveLength(2);
  f.plan[f.chief.id] = {
    steps: [
      { tool: "list_threads", arguments: {} },
      { tool: "close_thread", arguments: { thread_id: child.threadId } },
      { tool: "list_threads", arguments: {} },
    ],
    reply: "I read the result and closed its completed task",
  };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Find the completed engineering task and close it after reading the result.");
  expect((await f.wait()).status).toBe("settled");
  const inspection = f.evidence().at(-1).evidence;
  const listed = inspection.filter((entry: any) => entry.step?.tool === "list_threads");
  expect(listed).toHaveLength(2);
  expect(listed[0].response.result.content[0].text).toContain(child.threadId);
  expect(listed[0].response.result.content[0].text).not.toContain(f.lead.activeTaskId);
  expect(listed[1].response.result.content[0].text).toContain("closed");
  const closedLead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
  expect(closedLead.tasks.find((task: any) => task.threadId === child.threadId).closedBy).toMatchObject({ botId: f.chief.id });
  expect((await f.messages(child.threadId)).some((message: any) => message.text === "Implemented and reviewer confirmed checks")).toBe(true);
}), 45_000);

it("lets a bot rename only the thread it is working in", () => fixture(async f => {
  f.plan[f.chief.id] = {
    steps: [{ tool: "rename_thread", arguments: { title: "Acme: carousel design" } }],
    reply: "Renamed this thread",
  };
  f.save();
  const before = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id).tasks.find((task: any) => task.threadId === f.chief.activeTaskId).title;
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Terminei o design e a skill de carrossel pra cliente Acme, pode dar um nome melhor a esta conversa?");
  expect((await f.wait()).status).toBe("settled");
  const step = f.evidence().at(-1).evidence.find((entry: any) => entry.step?.tool === "rename_thread");
  expect(step.response.result.isError).toBeFalsy();
  expect(step.response.result.content[0].text).toContain("#Acme: carousel design");
  const chief = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id);
  const renamed = chief.tasks.find((task: any) => task.threadId === f.chief.activeTaskId);
  expect(renamed.title).toBe("Acme: carousel design");
  expect(renamed.title).not.toBe(before);
}), 45_000);

it("lets a bot make a folder and move its own old thread into it, never a teammate's", () => fixture(async f => {
  const botOf = async (botId: string) => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === botId);
  const old = (await f.api(`/api/bots/${f.chief.id}/tasks`, { title: "Acme review" })).task.threadId;
  f.plan[f.chief.id] = {
    steps: [
      { tool: "chat_folders", arguments: { action: "create", name: "Clients", emoji: "💼" } },
      { tool: "chat_folders", arguments: { action: "move", thread_id: old, folder: "clients" } },
      { tool: "chat_folders", arguments: { action: "move", thread_id: f.lead.activeTaskId, folder: "Clients" }, expectError: true },
      { tool: "chat_folders", arguments: { action: "list" } },
    ],
    reply: "Acme review is in Clients now",
  };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Make a Clients folder and put the Acme review chat in it.");
  expect((await f.wait()).status).toBe("settled");
  const steps = f.evidence().at(-1).evidence.filter((entry: any) => entry.step?.tool === "chat_folders");
  expect(steps).toHaveLength(4);
  expect(steps[0].response.result.content[0].text).toContain("Created the folder 💼 Clients");
  expect(steps[1].response.result.content[0].text).toContain("Moved #Acme review into 💼 Clients");
  expect(steps[2].response.result.isError).toBe(true);
  expect(steps[3].response.result.content[0].text).toContain(`#Acme review (${old})`);
  const chief = await botOf(f.chief.id);
  const folder = chief.projects.find((one: any) => one.name === "Clients");
  expect(folder).toMatchObject({ emoji: "💼" });
  expect(chief.tasks.find((one: any) => one.threadId === old).projectId).toBe(folder.id);
  expect((await botOf(f.lead.id)).tasks.find((one: any) => one.threadId === f.lead.activeTaskId).projectId).toBeUndefined();
}), 45_000);

it("lets a bot make one of its own threads its main thread, never a teammate's", () => fixture(async f => {
  const mainOf = async (botId: string) => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === botId).mainThreadId;
  const leadMain = await mainOf(f.lead.id);
  const daily = (await f.api(`/api/bots/${f.chief.id}/tasks`, { title: "Daily brief 25 Nov" })).task.threadId;
  expect(await mainOf(f.chief.id)).not.toBe(daily);
  f.plan[f.chief.id] = {
    steps: [
      { tool: "set_main_thread", arguments: { thread_id: f.lead.activeTaskId }, expectError: true },
      { tool: "set_main_thread", arguments: { thread_id: daily } },
    ],
    reply: "Today's brief is the main thread",
  };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Make today's brief thread your main thread.");
  expect((await f.wait()).status).toBe("settled");
  const steps = f.evidence().at(-1).evidence.filter((entry: any) => entry.step?.tool === "set_main_thread");
  expect(steps).toHaveLength(2);
  expect(steps[0].response.result.isError).toBe(true);
  expect(steps[1].response.result.isError).toBeFalsy();
  expect(steps[1].response.result.content[0].text).toContain("#Daily brief 25 Nov is now your main thread");
  expect(await mainOf(f.chief.id)).toBe(daily);
  expect(await mainOf(f.lead.id)).toBe(leadMain);
}), 45_000);

async function roomPostsIn(f: any, roomId: string) {
  const room = (await f.api("/api/bots")).groups.find((group: any) => group.id === roomId);
  return (await Promise.all(room.tasks.map((task: any) => f.messages(task.threadId)))).flat().filter((message: any) => message.peerPost);
}

it("does not treat self-opened work or an abandoned human branch as new human authority", () => fixture(async f => {
  await f.limitThreads(1);
  const room = (await f.cli("new-channel", "--name", "Updates", "--members", f.chief.id, "--section", "Leadership")).channel;
  const post = (message: string, expectError = false) => ({ tool: "post_to_room", arguments: { group_id: room.id, message }, expectError });
  f.plan[f.chief.id] = { turns: [
    { steps: [post("First update"), post("Second update"), { tool: "start_thread", arguments: { title: "Independent job", message: "Continue the separate check." } }], reply: "Opened the independent job" },
    { steps: [post("A self-opened job is not another human answer", true), { tool: "request_credential", arguments: { credential_id: "ttsKey", reason: "Fixture continuation" } }], reply: "Waiting for the fixture credential decision" },
    { reply: "This alternative human branch will be abandoned" },
    { reply: "Continuing only the original self-opened job" },
    { steps: [post("A real user explicitly asked for this update")], reply: "Posted the requested update" },
  ] };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Post two updates and open one independent check.");
  await expect.poll(() => f.evidence().length, { timeout: 20_000 }).toBe(2);
  const chief = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id);
  const child = chief.tasks.find((task: any) => task.title === "Independent job");
  expect(child).toBeDefined();
  const childWait = () => f.cli("wait", "--bot", f.chief.id, "--task", child.threadId, "--timeout", "20");
  const providerFinished = async (turns: number) => {
    await expect.poll(() => f.evidence().length, { timeout: 20_000 }).toBe(turns);
    await expect.poll(async () => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id)
      .tasks.find((task: any) => task.threadId === child.threadId).busy).toBe(false);
  };
  await providerFinished(2);
  expect((await childWait()).status).toBe("needs-user");
  const attempt = f.evidence()[1].evidence.find((entry: any) => entry.step?.tool === "post_to_room");
  expect(attempt.response.result.isError).toBe(true);
  expect(attempt.response.result.content[0].text).toContain("nobody has answered");
  expect((await roomPostsIn(f, room.id))).toHaveLength(2);
  const secret = (await f.messages(child.threadId)).find((message: any) => message.kind === "secret");
  expect(secret).toBeDefined();
  const opening = (await f.messages(child.threadId)).find((message: any) => message.peerAsk?.botId === f.chief.id);
  await f.api(`/api/bots/${f.chief.id}/messages/${opening.id}/edit`, { threadId: child.threadId, text: "An alternative human request." });
  await providerFinished(3);
  await f.api(`/api/bots/${f.chief.id}/active-branch`, { threadId: child.threadId, messageId: secret.id });
  expect((await f.messages(child.threadId)).some((message: any) => message.text === "An alternative human request.")).toBe(true);
  await f.api(`/api/bots/${f.chief.id}/secret-cards/${secret.id}/dismiss`, { threadId: child.threadId });
  await providerFinished(4);
  expect((await childWait()).status).toBe("settled");
  expect(f.evidence().at(-1).evidence[0].result.tools.find((tool: any) => tool.name === "start_thread").inputSchema.properties.bot_id).toBeUndefined();
  expect((await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id).tasks).toHaveLength(2);
  await f.cli("send", "--bot", f.chief.id, "--task", child.threadId, "--text", "Now I want you to post one new update.");
  await providerFinished(5);
  expect((await childWait()).status).toBe("settled");
  expect((await roomPostsIn(f, room.id))).toHaveLength(3);
}), 45_000);

it("returns a nested coordinated result after Claude retries a transient provider exit", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-coordination-retry-"));
  try {
    await fixture(async f => {
      await f.start();
      expect((await f.wait()).status).toBe("settled");
      expect(f.nodes()).toHaveLength(3);
      expect(f.nodes().every((node: any) => node.status === "completed")).toBe(true);
      expect(f.evidence().map((turn: any) => turn.botId)).toEqual([f.chief.id, f.lead.id, f.specialist.id, f.lead.id, f.chief.id]);
      expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "The requested CSV export is implemented and verified")).toBe(true);
      expect(Number(readFileSync(join(scratch, "launches"), "utf8"))).toBeGreaterThan(5);
    }, { FAKE_CLAUDE_TRANSIENTS: "1", FAKE_CLAUDE_STATE: join(scratch, "launches"), FAKE_CLAUDE_RETRY_SCALE: "0.001" });
  } finally { await removeTempDir(scratch); }
}, 45_000);

// The CLI ends between turns here, so each later turn resumes and is refused.
it("returns nested results after Claude rejects the source's prior resume cursor", () => fixture(async f => {
  const coordination = f.plan[f.chief.id];
  f.plan[f.chief.id] = { reply: "Earlier conversation" };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Hello before the task");
  expect((await f.wait()).status).toBe("settled");
  f.plan[f.chief.id] = coordination;
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  expect(f.nodes()).toHaveLength(4);
  expect(f.nodes().every((node: any) => node.status === "completed")).toBe(true);
  expect(f.evidence().map((turn: any) => turn.botId)).toEqual([f.chief.id, f.chief.id, f.lead.id, f.specialist.id, f.lead.id, f.chief.id]);
  const transcript = await f.messages(f.chief.activeTaskId);
  expect(transcript.some((message: any) => message.tool?.name === `notice: ${rebuiltSessionNotice("Claude Code")}`)).toBe(true);
}, { FAKE_CLAUDE_MODE: "dead-session", FAKE_CLAUDE_EXIT_AFTER_TURN: "1" }), 45_000);

it("uses recipient bot defaults for its new task, never the sender's or its selected old thread's settings", () => fixture(async f => {
  const models = await f.cli("models");
  const options = models.instances.find((instance: any) => instance.instanceId === f.lead.modelSelection.instanceId).models.options;
  const selected = options.find((model: any) => model.id !== f.lead.modelSelection.model);
  await f.api(`/api/bots/${f.lead.id}/tasks/${f.lead.activeTaskId}`, { modelSelection: { instanceId: f.lead.modelSelection.instanceId, model: selected.id }, approvalMode: "edits" }, "PATCH");
  await f.start(); expect((await f.wait()).status).toBe("settled");
  const node = f.nodes().find((entry: any) => entry.botId === f.lead.id);
  const lead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
  expect(lead.tasks.find((task: any) => task.threadId === f.lead.activeTaskId)).toMatchObject({ modelSelection: { model: selected.id }, approvalMode: "edits" });
  expect(lead.tasks.find((task: any) => task.threadId === node.threadId)).toMatchObject({ modelSelection: f.lead.modelSelection, approvalMode: "full" });
  expect(f.evidence().filter((turn: any) => turn.botId === f.lead.id).every((turn: any) => turn.model === f.lead.modelSelection.model && turn.permissionMode === "bypassPermissions")).toBe(true);
}), 45_000);

const sendReceipts = (f: any, botId: string) => f.evidence().filter((turn: any) => turn.botId === botId)
  .flatMap((turn: any) => turn.evidence.filter((entry: any) => entry.step))
  .map((entry: any) => JSON.parse(entry.response.result.content[0].text).receipts[0]);

it("continues one recipient thread for every follow-up from the same conversation", () => fixture(async f => {
  f.plan[f.lead.id] = { turns: [{ reply: "Export implemented" }, { reply: "Header row added" }, { reply: "Write-up published" }] };
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Implement the CSV export" } }], reply: "Assigned the build" },
    { reply: "The export is implemented" },
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Add the header row to that export" } }], reply: "Assigned the header row" },
    { reply: "The header row is in" },
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Document the export you just built" } }], reply: "Assigned the write-up" },
    { reply: "It is documented" },
  ] };
  f.save();
  const send = async (text: string) => {
    await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", text);
    expect((await f.wait()).status).toBe("settled");
  };
  const leadTasks = async () => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks;
  await send("Ask Engineering to build the CSV export.");
  const first = (await leadTasks()).find((task: any) => task.threadId !== f.lead.activeTaskId);
  expect(first.title).toBe("@Clive · work");
  expect(first.openedBy).toMatchObject({ botId: f.chief.id, name: "Clive", kind: "work", threadId: f.chief.activeTaskId });
  expect(first.closedBy).toMatchObject({ botId: f.chief.id });
  expect(first.archivedAt).toBe(first.closedBy.at);
  await send("Now ask them to add the header row.");
  await send("Now ask them to document it.");
  const tasks = await leadTasks();
  expect(tasks).toHaveLength(2);
  expect(tasks.find((task: any) => task.threadId === first.threadId)).toMatchObject({ title: "@Clive · work", closedBy: { botId: f.chief.id } });
  expect(f.nodes().filter((node: any) => node.botId === f.lead.id).map((node: any) => node.threadId)).toEqual([first.threadId, first.threadId, first.threadId]);
  const briefs = ["Implement the CSV export", "Add the header row to that export", "Document the export you just built"];
  const transcript = (await f.messages(first.threadId)).map((message: any) => message.text).filter(Boolean).join("\n");
  for (const brief of briefs) expect(transcript).toContain(brief);
  // Claude snapshots the system prompt at the session's first request, so briefs must travel in their user turns.
  const leadTurns = f.evidence().filter((turn: any) => turn.botId === f.lead.id);
  expect(leadTurns.map((turn: any) => turn.threadId)).toEqual([first.threadId, first.threadId, first.threadId]);
  for (const [index, brief] of briefs.entries()) expect(leadTurns[index].prompt.message.content).toContain(brief);
  expect(leadTurns.every((turn: any) => turn.system.includes("current request and returned results arrive in the user turn"))).toBe(true);
  expect(leadTurns.every((turn: any) => turn.snapshotMode === "off")).toBe(true);
  for (const brief of briefs) expect(leadTurns.every((turn: any) => !turn.system.includes(brief))).toBe(true);
  const receipts = sendReceipts(f, f.chief.id);
  expect(receipts.map((receipt: any) => receipt.threadId)).toEqual([first.threadId, first.threadId, first.threadId]);
  for (const receipt of receipts) expect(receipt.detail).toBe('sent to "@Clive · work"; it runs after anything still running there');
  const chips = (await f.messages(f.chief.activeTaskId)).filter((message: any) => message.threadRef?.threadId === first.threadId);
  expect(chips.filter((message: any) => message.tool?.name === "Sent to Engineering lead")).toHaveLength(3);
  expect((await leadTasks()).find((task: any) => task.threadId === f.lead.activeTaskId)).not.toHaveProperty("closedBy");
}, { FAKE_CLAUDE_VERSION: "2.1.270" }), 90_000);

it.each<[string, NodeJS.ProcessEnv]>([
  ["a headless server", {}],
  ["the desktop app", { OMB_TEST_DESKTOP_OWNER_TOKEN: randomBytes(32).toString("base64url") }],
])("on %s, hands a follow-up sent while the teammate still works to its running turn, and one result comes back", (_where, env) => fixture(async f => {
  expect((await f.api("/.well-known/openmausbot/environment", undefined, "GET")).capabilities.selfUpdate)
    .toBe(env.OMB_TEST_DESKTOP_OWNER_TOKEN ? "desktop-managed" : "operator");
  const gate = join(f.dir, "first-request.gate");
  f.plan[f.lead.id] = { turns: [{ gateFile: gate, reply: "Export implemented, with the header row" }] };
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Implement the CSV export" } }], reply: "Assigned the build" },
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Also add a header row to that export" } }], reply: "Sent the change" },
    { reply: "Reviewed" },
  ] };
  const chiefTurns = () => f.evidence().filter((turn: any) => turn.botId === f.chief.id);
  const stream = await openSse(`${f.session.info.url}/api/events`);
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.botId === f.lead.id)?.status, { timeout: 15_000 }).toBe("running");
  await expect.poll(() => chiefTurns().length, { timeout: 15_000 }).toBe(1);
  await f.api(`/api/bots/${f.chief.id}/messages`, { text: "Change of plan: the export also needs a header row.", threadId: f.chief.activeTaskId });
  await expect.poll(() => chiefTurns().length, { timeout: 20_000 }).toBe(2);
  expect(told(chiefTurns()[1])).toContain("send the change to the same teammate with coordinate_bots");
  const [running, ...others] = f.nodes().filter((node: any) => node.botId === f.lead.id);
  expect(others, "the change started no second job").toEqual([]);
  expect(sendReceipts(f, f.chief.id)[1]).toMatchObject({ outcome: "injected", threadId: running.threadId, requestId: running.id });
  expect((await f.messages(running.threadId)).filter((message: any) => message.peerAsk?.name === "Clive" && message.text === "Also add a header row to that export"))
    .toHaveLength(1);
  writeFileSync(gate, "go");
  expect((await f.wait()).status).toBe("settled");
  await expect.poll(() => f.nodes().filter((node: any) => node.parentId).every((node: any) => node.status === "completed"), { timeout: 15_000 }).toBe(true);
  const leadTurns = f.evidence().filter((turn: any) => turn.botId === f.lead.id);
  expect(leadTurns.map((turn: any) => [turn.turnIndex, turn.threadId])).toEqual([[0, running.threadId]]);
  expect((await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks).toHaveLength(2);
  await stream.until(frame => frame.kind === "bot" && frame.bot?.id === f.lead.id
    && frame.bot.tasks?.find((task: any) => task.threadId === running.threadId)?.closedBy);
  const closed = stream.frames.filter(frame => frame.kind === "bot" && frame.bot?.id === f.lead.id)
    .map(frame => Boolean(frame.bot.tasks?.find((task: any) => task.threadId === running.threadId)?.closedBy));
  stream.close();
  expect(closed.filter((now, at) => now && !closed[at - 1])).toHaveLength(1);
}, env), 60_000);

it("runs two assignments to one teammate from one turn in its thread, one after the other", () => fixture(async f => {
  f.plan[f.lead.id] = { turns: [{ reply: "Export implemented" }, { reply: "Benchmark finished" }] };
  f.plan[f.chief.id] = { steps: [
    { arguments: { bot_ids: [f.lead.id], message: "Implement the CSV export" } },
    { arguments: { bot_ids: [f.lead.id], message: "Benchmark the exporter on the large fixture" } },
  ], reply: "Both assignments are out", resumeReply: "Both came back" };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const tasks = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks;
  expect(tasks).toHaveLength(2);
  const work = tasks.find((task: any) => task.openedBy?.kind === "work");
  expect(work).toMatchObject({ title: "@Clive · work", closedBy: { botId: f.chief.id } });
  expect(f.nodes().filter((node: any) => node.botId === f.lead.id).map((node: any) => node.threadId)).toEqual([work.threadId, work.threadId]);
  expect(f.evidence().filter((turn: any) => turn.botId === f.lead.id).map((turn: any) => [turn.turnIndex, turn.threadId]))
    .toEqual([[0, work.threadId], [1, work.threadId]]);
  const transcript = (await f.messages(work.threadId)).map((message: any) => message.text).filter(Boolean).join("\n");
  expect(transcript).toContain("Implement the CSV export");
  expect(transcript).toContain("Benchmark the exporter");
}), 60_000);

it("starts a later send in a parallel work thread while the teammate's standing thread is busy, instead of queueing it", () => fixture(async f => {
  const gate = join(f.dir, "first-assignment.gate");
  f.plan[f.lead.id] = { gateFile: gate, reply: "Done" };
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Implement the CSV export", reply: "none" } }], reply: "Assigned the build" },
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Export the invoices", reply: "none" } }], reply: "Assigned the invoices" },
  ] };
  f.save();
  const leadNodes = () => f.nodes().filter((node: any) => node.botId === f.lead.id);
  try {
    await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Ask Engineering to build the CSV export.");
    expect((await f.wait()).status).toBe("settled");
    await expect.poll(() => leadNodes()[0]?.status, { timeout: 15_000 }).toBe("running");
    await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Now ask them to export the invoices.");
    expect((await f.wait()).status).toBe("settled");
    await expect.poll(() => leadNodes()[1]?.status, { timeout: 15_000 }).toBe("running");
    const [first, second] = leadNodes();
    expect(first.status, "the first assignment still runs").toBe("running");
    expect(second.threadId).not.toBe(first.threadId);
    writeFileSync(gate, "go");
    await expect.poll(() => leadNodes().map((node: any) => node.status), { timeout: 15_000 }).toEqual(["completed", "completed"]);
    const work = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks.filter((task: any) => task.openedBy?.kind === "work");
    expect(work.map((task: any) => task.threadId).sort()).toEqual([first.threadId, second.threadId].sort());
    for (const task of work) expect(task).toMatchObject({ title: "@Clive · work", openedBy: { botId: f.chief.id, threadId: f.chief.activeTaskId } });
    expect(sendReceipts(f, f.chief.id).map((receipt: any) => receipt.threadId)).toEqual([first.threadId, second.threadId]);
  } finally {
    writeFileSync(gate, "go");
  }
}), 60_000);

it("gives another conversation of the same Chief its own thread with the teammate", () => fixture(async f => {
  f.plan[f.lead.id] = { turns: [{ reply: "Export implemented" }, { reply: "Invoices exported" }] };
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Implement the CSV export" } }], reply: "Assigned" },
    { reply: "Done" },
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Export the invoices" } }], reply: "Assigned" },
    { reply: "Done" },
  ] };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const other = (await f.api(`/api/bots/${f.chief.id}/tasks`, { title: "Invoices" })).task.threadId;
  await f.cli("send", "--bot", f.chief.id, "--task", other, "--text", "Ask Engineering to export the invoices.");
  expect((await f.cli("wait", "--bot", f.chief.id, "--task", other, "--timeout", "30")).status).toBe("settled");
  const work = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id).tasks.filter((task: any) => task.openedBy?.kind === "work");
  expect(work.map((task: any) => task.openedBy.threadId).sort()).toEqual([f.chief.activeTaskId, other].sort());
  expect(new Set(f.nodes().filter((node: any) => node.botId === f.lead.id).map((node: any) => node.threadId))).toEqual(new Set(work.map((task: any) => task.threadId)));
}), 60_000);

it("runs an identical call made twice in one turn once, without an extra recipient thread", () => fixture(async f => {
  f.plan[f.chief.id].steps.push(structuredClone(f.plan[f.chief.id].steps[0]));
  await f.start(); expect((await f.wait()).status).toBe("settled");
  expect(f.nodes().filter((node: any) => node.botId === f.lead.id)).toHaveLength(1);
  const lead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
  expect(lead.tasks).toHaveLength(2);
  expect((await f.messages(f.chief.activeTaskId)).filter((message: any) => message.tool?.name === "Sent to Engineering lead")).toHaveLength(1);
  const [sent, repeated] = sendReceipts(f, f.chief.id);
  expect(repeated).toMatchObject({ requestId: sent.requestId, threadId: sent.threadId });
  expect(repeated.detail).toContain("already sent");
}), 45_000);

it.each<[string, Record<string, unknown>, string]>([
  ["finished", { reply: "3 tests fail" }, "not sent again: it already finished and its result stands; send it with rework=true to run it again"],
  ["failed", { fail: true }, "not sent again: it failed; send it with rework=true to retry"],
])("runs an identical brief again only with rework=true once its first run %s", (how, firstRun, refusal) => fixture(async f => {
  const brief = "Run the full test suite and report every failure";
  f.plan[f.lead.id] = { turns: [firstRun, { reply: "All tests pass" }] };
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: brief } }], reply: "Sent" },
    { steps: [
      { arguments: { bot_ids: [f.lead.id], message: brief }, expectError: true },
      ...(how === "finished" ? [{ arguments: { bot_ids: [f.lead.id], message: "Thanks, approved" }, expectError: true }] : []),
      { arguments: { bot_ids: [f.lead.id], message: brief, rework: true } },
    ], reply: "Sent again" },
    { reply: "The suite is green" },
  ] };
  await f.start();
  await expect.poll(() => f.evidence().filter((turn: any) => turn.botId === f.chief.id).length, { timeout: 30_000 }).toBe(3);
  expect((await f.wait()).status).toBe("settled");
  const results = f.evidence().filter((turn: any) => turn.botId === f.chief.id)
    .flatMap((turn: any) => turn.evidence.filter((entry: any) => entry.step)).map((entry: any) => entry.response.result);
  const [sent, repeated] = results;
  const rerun = results.at(-1);
  expect(repeated.isError).toBe(true);
  expect(repeated.content[0].text).toContain(refusal);
  if (how === "finished") expect(results[2].content[0].text).toContain("Only use rework=true for concrete additional work.");
  const [first, again] = [sent, rerun].map((result: any) => JSON.parse(result.content[0].text).receipts[0]);
  expect(again).toMatchObject({ outcome: "queued", threadId: first.threadId });
  expect(again.requestId).not.toBe(first.requestId);
  expect(f.evidence().filter((turn: any) => turn.botId === f.lead.id).map((turn: any) => turn.threadId)).toEqual([first.threadId, first.threadId]);
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "The suite is green")).toBe(true);
}), 60_000);

it("dispatches to a spare recipient thread without waiting for unrelated work", () => fixture(async f => {
  await f.limitThreads(2);
  const gate = join(f.dir, "unrelated-work.gate");
  f.plan[f.lead.id] = { gateFile: gate, progress: "Unrelated work started", reply: "Unrelated work completed" };
  f.save();
  await f.cli("send", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--text", "My unrelated task");
  try {
    await expect.poll(async () => (await f.messages(f.lead.activeTaskId)).some((m: any) => m.text === "Unrelated work started"), { timeout: 10_000 }).toBe(true);
    f.plan[f.lead.id] = { reply: "Coordinated work completed" };
    await f.start();
    await expect.poll(() => f.nodes().find((n: any) => n.parentId)?.status, { timeout: 8_000 }).toBe("completed");
    expect((await f.wait()).status).toBe("settled");
    const lead = (await f.api("/api/bots")).bots.find((b: any) => b.id === f.lead.id);
    expect(lead.tasks.find((t: any) => t.threadId === f.lead.activeTaskId).busy).toBe(true);
    expect((await f.messages(f.chief.activeTaskId)).some((m: any) => m.text === "The requested CSV export is implemented and verified")).toBe(true);
  } finally {
    writeFileSync(gate, "go");
  }
}), 45_000);

it("queues a recipient at capacity, preserving its existing task and resuming only the pinned parent", () => fixture(async f => {
  await f.limitThreads(1);
  const gate = join(f.dir, "unrelated-work.gate");
  f.plan[f.lead.id] = { turns: [{ gateFile: gate, reply: "Unrelated work completed" }, { reply: "Coordinated work completed" }] };
  f.save();
  await f.cli("send", "--bot", f.lead.id, "--task", f.lead.activeTaskId, "--text", "My unrelated task");
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.parentId)?.status, { timeout: 10_000 }).toBe("queued");
  await expect.poll(async () => {
    const chief = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id);
    return { busy: chief.busy, waitingForTeammates: chief.waitingForTeammates };
  }, { timeout: 15_000 }).toEqual({ busy: false, waitingForTeammates: true });
  const next = await f.api(`/api/bots/${f.chief.id}/tasks`, { title: "Other conversation" });
  writeFileSync(gate, "go");
  expect((await f.wait()).status).toBe("settled");
  expect(await f.messages(next.task.threadId)).toEqual([]);
  expect((await f.messages(f.lead.activeTaskId)).some((message: any) => message.text === "Unrelated work completed")).toBe(true);
  expect(f.evidence().filter((turn: any) => turn.botId === f.lead.id).map((turn: any) => turn.threadId)).toEqual([f.lead.activeTaskId, f.nodes().find((node: any) => node.parentId && node.botId === f.lead.id).threadId]);
}), 45_000);

/** A message sent while the Chief's assigning turn is still finishing is steered into that turn, so it is never parked or started on its own. */
const assigningTurnEnded = (f: any) => expect.poll(async () => {
  const chief = (await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === f.chief.id);
  return { busy: chief.busy, waitingForTeammates: chief.waitingForTeammates };
}, { timeout: 15_000 }).toEqual({ busy: false, waitingForTeammates: true });

it("runs a message sent while a teammate works, keeps the assignment, and names it in that turn", () => fixture(async f => {
  const gate = join(f.dir, "steered-assignment-ready");
  f.plan[f.lead.id] = { gateFile: gate, reply: "CSV export implemented" };
  f.plan[f.chief.id] = { turns: [
    { steps: structuredClone(f.plan[f.chief.id].steps), reply: "Assigned to Engineering" },
    { reply: "Rome" },
    { reply: "The requested CSV export is implemented and verified" },
  ] };
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.parentId)?.status, { timeout: 15_000 }).toBe("running");
  const assignment = f.nodes().find((node: any) => node.parentId);

  await assigningTurnEnded(f);
  const receipt = await f.api(`/api/bots/${f.chief.id}/messages`, { text: "Separate question: what is the capital of Italy?", threadId: f.chief.activeTaskId });
  expect(receipt.queued).toBeUndefined();
  expect(receipt.message.text).toBe("Separate question: what is the capital of Italy?");
  await expect.poll(() => f.evidence().filter((turn: any) => turn.botId === f.chief.id).length, { timeout: 20_000 }).toBe(2);

  const steered = f.evidence().filter((turn: any) => turn.botId === f.chief.id)[1];
  expect(steered.resumed).toBe(false);
  expect(told(steered)).toContain("Assignments you already sent are still outstanding");
  expect(told(steered)).toContain(assignment.id);
  expect(told(steered)).toContain("Engineering lead");
  expect(f.nodes().find((node: any) => node.id === assignment.id).status).toBe("running");
  writeFileSync(gate, "finish after the steered turn read its assignments");
  expect((await f.wait()).status).toBe("settled");
  expect(f.nodes().every((node: any) => node.status === "completed")).toBe(true);
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.tool?.name === "Engineering lead replied")).toBe(true);
  const lines = await f.messages(f.chief.activeTaskId);
  const original = lines.find((message: any) => message.role === "user" && message.text.startsWith("Please have Engineering"));
  const resumed = f.evidence().filter((turn: any) => turn.botId === f.chief.id)[2];
  expect(original?.id).toBeTruthy();
  expect(lines.find((message: any) => message.text === "Rome")?.requestMessageId).toBe(receipt.message.id);
  expect(lines.filter((message: any) => message.text === "The requested CSV export is implemented and verified")).toEqual([
    expect.objectContaining({ requestMessageId: original.id }),
  ]);
  expect(told(resumed)).toContain("Finish reporting this original request");
  const job = await f.api(`/api/threads/${f.chief.activeTaskId}/job?since=0`);
  expect(job.nodes.find((node: any) => node.id === assignment.parentId)).toMatchObject({
    personRoot: true, sourceMessageId: original.id, status: "completed",
  });
}), 60_000);

it("parks a message behind outstanding teammate work when the bot opts in, then runs it after", () => fixture(async f => {
  const gate = join(f.dir, "parked-assignment-ready");
  f.plan[f.lead.id] = { gateFile: gate, reply: "CSV export implemented" };
  f.plan[f.chief.id] = { turns: [
    { steps: structuredClone(f.plan[f.chief.id].steps), reply: "Assigned to Engineering" },
    { reply: "The requested CSV export is implemented and verified" },
    { reply: "Noted; the export is UTF-8 too" },
  ] };
  await f.api(`/api/bots/${f.chief.id}`, { parkDirectMessages: true }, "PATCH");
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.parentId)?.status, { timeout: 15_000 }).toBe("running");
  const assignment = f.nodes().find((node: any) => node.parentId);
  await assigningTurnEnded(f);

  const receipt = await f.api(`/api/bots/${f.chief.id}/messages`, { text: "Also make sure the export is UTF-8.", threadId: f.chief.activeTaskId });
  expect(receipt.queued).toBe(true);
  expect(typeof receipt.queueId).toBe("string");
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "Also make sure the export is UTF-8.")).toBe(false);
  expect(f.evidence().filter((turn: any) => turn.botId === f.chief.id)).toHaveLength(1);
  expect(f.nodes().find((node: any) => node.id === assignment.id).status).toBe("running");
  writeFileSync(gate, "finish after the message was parked");

  expect((await f.wait()).status).toBe("settled");
  await expect.poll(() => f.evidence().filter((turn: any) => turn.botId === f.chief.id).length, { timeout: 20_000 }).toBe(3);
  const parked = f.evidence().filter((turn: any) => turn.botId === f.chief.id)[2];
  expect(parked.resumed).toBe(false);
  expect(told(parked)).not.toContain("Assignments you already sent are still outstanding");
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "Also make sure the export is UTF-8.")).toBe(true);
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "Noted; the export is UTF-8 too")).toBe(true);
}), 60_000);

it("runs a teammate's hand-off to the Chief in the Chief's work thread for that sender, cancelling no live coordination", () => fixture(async f => {
  const ops = (await f.cli("new-bot", "--name", "Ops", "--section", "Leadership")).bot;
  const assign = structuredClone(f.plan[f.chief.id].steps);
  const gate = join(f.dir, "export-ready");
  f.plan[f.lead.id] = { gateFile: gate, reply: "CSV export implemented" };
  // Turns whose order nothing pins pick their entry by what they were asked.
  f.plan[f.chief.id] = { script: [
    { key: "assign", match: ["Please have Engineering build"], steps: assign, reply: "Assigned to Engineering" },
    { key: "note", match: ["Nightly note: confirm the export owner."], reply: "The export owner is Engineering." },
    { key: "review", match: ["Your downstream room requests have settled."], reply: "The requested CSV export is implemented and verified" },
  ] };
  f.plan[ops.id] = { script: [
    { key: "send", match: ["Send the nightly note."], steps: [{ arguments: { bot_ids: [f.chief.id], message: "Nightly note: confirm the export owner." } }], reply: "Delegated the nightly note" },
    { key: "resume", match: ["Your downstream room requests have settled."], reply: "Recorded the outcome of the nightly note" },
  ] };
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.parentId)?.status, { timeout: 15_000 }).toBe("running");
  const assignment = f.nodes().find((node: any) => node.parentId);

  const { routine } = await f.api("/api/routines", { name: "Nightly note", prompt: "Send the nightly note.", botId: ops.id,
    enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  await f.api(`/api/routines/${routine.id}/run`, {});
  await expect.poll(() => f.evidence().some((turn: any) => turn.planKey === "note"), { timeout: 25_000 }).toBe(true);
  const note = f.evidence().find((turn: any) => turn.planKey === "note");
  expect(note.threadId).not.toBe(f.chief.activeTaskId);
  const chief = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id);
  expect(chief.tasks.find((task: any) => task.threadId === note.threadId)).toMatchObject({ title: "@Ops · work", openedBy: { botId: ops.id, kind: "work" } });
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.peerAsk?.botId === ops.id || String(message.text ?? "").includes("Nightly note"))).toBe(false);
  expect(f.nodes().find((node: any) => node.id === assignment.id).status).not.toBe("cancelled");
  writeFileSync(gate, "finish after the note was handled");

  await expect.poll(() => f.nodes().find((node: any) => node.id === assignment.id)?.status, { timeout: 25_000 }).toBe("completed");
  await expect.poll(async () => (await f.messages(f.chief.activeTaskId)).some((message: any) => message.tool?.name === "Engineering lead replied"), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => f.evidence().map((turn: any) => turn.planKey).filter(Boolean).sort(), { timeout: 20_000 }).toEqual(["assign", "note", "resume", "review", "send"]);
  // The last settlement lands a tick after its turn's end.
  await expect.poll(() => f.nodes().every((node: any) => node.status === "completed"), { timeout: 10_000 }).toBe(true);
}), 60_000);

it("stops a waiting source and the teammate already working for it, with no late result and no pill", () => fixture(async f => {
  const childGate = join(f.dir, "child-ready");
  f.plan[f.lead.id] = { gateFile: childGate, reply: "Finished after the source was stopped" };
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.parentId)?.status, { timeout: 15_000 }).toBe("running");
  await assigningTurnEnded(f);
  await f.api(`/api/bots/${f.chief.id}/interrupt`, { threadId: f.chief.activeTaskId });

  await expect.poll(() => f.nodes().map((node: any) => [Boolean(node.parentId), node.status])).toEqual([[false, "cancelled"], [true, "cancelled"]]);
  writeFileSync(childGate, "finish after the source was stopped");
  expect((await f.wait()).status).toBe("settled");
  await new Promise(resolve => setTimeout(resolve, 1_000));
  const rows = await f.messages(f.chief.activeTaskId);
  expect(rows.some((message: any) => message.tool?.name?.startsWith("Stopped here"))).toBe(false);
  expect(rows.some((message: any) => message.tool?.output?.includes("Finished after the source was stopped"))).toBe(false);
  expect(f.nodes().find((node: any) => node.parentId).status).toBe("cancelled");
  expect(f.evidence().filter((turn: any) => turn.botId === f.chief.id)).toHaveLength(1);
  expect(rows.some((message: any) => message.text === "The requested CSV export is implemented and verified")).toBe(false);
}), 60_000);

it("deleting the waiting source cancels its tree and never recreates the deleted conversation", () => fixture(async f => {
  // The teammate holds its reply until the source is gone, however slowly the runner settles the Chief's own turn.
  const childGate = join(f.dir, "child-ready");
  f.plan[f.lead.id] = { gateFile: childGate, reply: "Must not return to a deleted task" };
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.parentId)?.status, { timeout: 15_000 }).toBe("running");
  // A running task cannot be deleted (409): the source is "waiting" only once its own turn has settled.
  await expect.poll(async () => {
    const waiting = (await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === f.chief.id);
    return !waiting.busy && waiting.tasks.find((task: any) => task.threadId === f.chief.activeTaskId)?.waitingForTeammates;
  }, { timeout: 30_000 }).toBe(true);
  await f.api(`/api/bots/${f.chief.id}/tasks/${f.chief.activeTaskId}`, {}, "DELETE");
  await expect.poll(() => f.nodes().every((node: any) => node.status === "cancelled")).toBe(true);
  writeFileSync(childGate, "finish after the source was deleted");
  await expect.poll(async () => (await f.api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === f.lead.id).busy, { timeout: 15_000 }).toBe(false);
  expect(f.nodes().every((node: any) => node.status === "cancelled")).toBe(true);
  const chief = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id);
  expect(chief.tasks.some((task: any) => task.threadId === f.chief.activeTaskId)).toBe(false);
  expect(await f.messages(chief.threadId)).toEqual([]);
  for (const task of chief.tasks) {
    expect((await f.messages(task.threadId)).some((message: any) => message.text?.includes("Must not return to a deleted task"))).toBe(false);
  }
}), 45_000);

it("withholds direct results when the sender's peers list cuts the teammate off mid-turn", () => fixture(async f => {
  // Revoke while the teammate's engine is inside its turn: a "running" record is written at dispatch, before setup.
  const ready = join(f.dir, "private-work.ready");
  const gate = join(f.dir, "private-work.gate");
  f.plan[f.lead.id] = { readyFile: ready, gateFile: gate, reply: "PRIVATE_ENGINEERING_RESULT" };
  await f.start();
  await expect.poll(() => existsSync(ready), { timeout: 15_000 }).toBe(true);
  await f.api(`/api/bots/${f.chief.id}`, { visibility: "admins" }, "PATCH");
  writeFileSync(gate, "finish the private work after the teammate was cut off");
  expect((await f.wait()).status).toBe("settled");
  const resumed = f.evidence().find((turn: any) => turn.botId === f.chief.id && turn.resumed);
  expect(JSON.stringify(resumed), told(resumed).slice(-1_500)).not.toContain("PRIVATE_ENGINEERING_RESULT");
  const child = f.nodes().find((node: any) => node.parentId);
  expect(child.status, `${JSON.stringify(child)}\n${told(resumed).slice(-1_500)}`).toBe("failed");
  expect(resumed.prompt.message.content).toContain("Result withheld");
}), 45_000);

it("retains returned direct reports for follow-up turns but rechecks reach before replay", () => fixture(async f => {
  f.plan[f.lead.id] = { reply: "PRIVATE_ENGINEERING_FACT_8347" };
  f.plan[f.chief.id].resumeReply = "Finished";
  await f.start(); expect((await f.wait()).status).toBe("settled");
  f.plan[f.chief.id] = { reply: "Follow-up answered" };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Summarize the existing engineering report");
  expect((await f.wait()).status).toBe("settled");
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "Follow-up answered")).toBe(true);
  const followup = (await f.messages(f.chief.activeTaskId)).findLast((message: any) => message.role === "user");
  f.plan[f.chief.id].expectContextIncludes = ["PRIVATE_ENGINEERING_FACT_8347"];
  f.save();
  await f.api(`/api/bots/${f.chief.id}/messages/${followup.id}/edit`, { threadId: f.chief.activeTaskId, text: "Check the earlier engineering report" });
  expect((await f.wait()).status).toBe("settled");
  expect(f.evidence().filter((turn: any) => turn.botId === f.chief.id).at(-1).prompt.message.content).toContain("PRIVATE_ENGINEERING_FACT_8347");
  await f.api(`/api/bots/${f.chief.id}`, { visibility: "admins" }, "PATCH");
  f.plan[f.chief.id] = { reply: "Access removed", expectContextIncludes: ["Teammate result withheld"] };
  f.save();
  const edited = (await f.messages(f.chief.activeTaskId)).findLast((message: any) => message.role === "user");
  await f.api(`/api/bots/${f.chief.id}/messages/${edited.id}/edit`, { threadId: f.chief.activeTaskId, text: "What can you access now?" });
  expect((await f.wait()).status).toBe("settled");
  const final = f.evidence().filter((turn: any) => turn.botId === f.chief.id).at(-1);
  expect(final.prompt.message.content).toContain("Teammate result withheld");
  expect(JSON.stringify({ system: final.system, prompt: final.prompt })).not.toContain("PRIVATE_ENGINEERING_FACT_8347");
}), 45_000);

it("runs the owed direct follow-up while the same bot works in another thread", () => fixture(async f => {
  const gate = join(f.dir, "hold-gate");
  f.plan[f.chief.id] = { script: [
    { key: "hold", match: ["Run the long independent check."], gateFile: gate, reply: "The hold finished" },
    { key: "resume", match: ["Your downstream room requests have settled."], reply: "The follow-up ran while the hold worked" },
    { key: "assign", match: ["Assign the check, then open an independent job"], steps: [
      { tool: "coordinate_bots", arguments: { bot_ids: [f.specialist.id], message: "Independently verify the CSV export" } },
      { tool: "start_thread", arguments: { title: "Independent hold", message: "Run the long independent check." } },
    ], reply: "Assigned the check and opened the hold" },
  ] };
  f.save();
  await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", "Assign the check, then open an independent job that runs long.");
  const chiefTasks = async () => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.chief.id).tasks;
  const holdBusy = async () => (await chiefTasks()).find((task: any) => task.title === "Independent hold")?.busy;
  // The self-opened job stays mid-turn at its gate, so the whole-bot busy flag stays up for an unrelated thread.
  await expect.poll(holdBusy, { timeout: 20_000 }).toBe(true);
  const root = () => f.nodes().find((node: any) => !node.parentId);
  await expect.poll(() => root()?.status, { timeout: 15_000 }).toBe("completed");
  expect(await holdBusy()).toBe(true);
  const tasks = await chiefTasks();
  expect(tasks.find((task: any) => task.threadId === f.chief.activeTaskId).busy).toBe(false);
  writeFileSync(gate, "");
  await expect.poll(holdBusy, { timeout: 10_000 }).toBe(false);
  const plans = f.evidence().filter((turn: any) => turn.botId === f.chief.id).map((turn: any) => turn.planKey);
  expect(plans.sort()).toEqual(["assign", "hold", "resume"]);
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "The follow-up ran while the hold worked")).toBe(true);
}), 45_000);

it("sends each teammate result once in the turn that reviews it", () => fixture(async f => {
  f.plan[f.lead.id].resumeReply = "LEAD_RESULT_ONCE implemented and verified";
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  const text = String(f.evidence().filter((turn: any) => turn.botId === f.chief.id).at(-1).prompt.message.content);
  expect(text).toContain("Your downstream room requests have settled.");
  expect(text.split("LEAD_RESULT_ONCE").length - 1).toBe(1);
}), 45_000);

it("gives a teammate each request once, never also as a bare assistant line", () => fixture(async f => {
  f.plan[f.lead.id] = { reply: "round result" };
  for (const key of ["first", "second"]) {
    f.plan[f.chief.id] = { steps: [{ arguments: { bot_ids: [f.lead.id], message: `REQUEST_${key.toUpperCase()} please do it` } }], reply: "Assigned", resumeReply: "Done" };
    f.save();
    await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", `Delegate the ${key} request.`);
    expect((await f.wait()).status).toBe("settled");
  }
  const second = String(f.evidence().filter((turn: any) => turn.botId === f.lead.id).at(-1).prompt.message.content);
  expect(second.split("REQUEST_SECOND").length - 1).toBe(1);
  expect(second).not.toMatch(/^Assistant: @/m);
}, { FAKE_CLAUDE_MODE: "dead-session" }), 60_000);

/** The Engineering lead on a loopback OpenAI-compatible engine where `answer` replies to every chat request. */
async function onLoopbackEngine(f: any, answer: (res: ServerResponse) => void): Promise<() => Promise<void>> {
  const llm = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    // The chat engine asks a local server whether it is Ollama (/api/version); this one is not, and that is no model call.
    if (req.url?.endsWith("/api/version")) { res.statusCode = 404; res.end(); return; }
    // Naming the work thread the hand-off opened is a one-shot of its own, not a step of the turn: it gets no title.
    if (body.includes("Reply with only a short title")) { res.statusCode = 404; res.end(); return; }
    if (req.url?.endsWith("/models")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "loop-model" }] })); return; }
    answer(res);
  });
  await new Promise<void>(resolve => llm.listen(0, "127.0.0.1", resolve));
  const port = (llm.address() as { port: number }).port;
  await f.api("/api/config", { openaiCompat: { key: "fixture-loop-key", url: `http://127.0.0.1:${port}/v1`, model: "loop-model" } }, "PATCH");
  await f.cli("set-model", "--bot", f.lead.id, "--instance", "openaiCompat", "--model", "loop-model");
  return () => new Promise<void>(resolve => llm.close(() => resolve()));
}

it("continues a teammate's step cap in place and stops it once it makes no progress", () => fixtureOnOwnServer(async f => {
  let calls = 0;
  const close = await onLoopbackEngine(f, res => {
    // Never a final answer: one more tool call, every round.
    const call = { tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name: "missing_tool", arguments: JSON.stringify({ attempt: calls }) } }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: call, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    await f.start();
    expect((await f.wait()).status).toBe("settled");
    const leads = f.nodes().filter((node: any) => node.botId === f.lead.id);
    expect(leads).toHaveLength(1);
    const child = leads[0];
    expect(child).toMatchObject({ status: "failed", outcome: "stalled", executions: 2,
      result: expect.stringMatching(/^Stopped after 200 tool calls without a final answer\./) });
    expect(child.outcomeDetail).toMatch(/^Stopped after 2 continuations without progress: Stopped after 200 tool calls without a final answer\./);
    expect(child.result).not.toContain("assign what is left");
    expect(f.eventsOf(child.id).filter((kind: string) => kind === "continued")).toHaveLength(1);
    expect(f.eventsOf(child.id)).toContain("stalled");
    const resumed = f.evidence().find((turn: any) => turn.botId === f.chief.id && turn.resumed);
    expect(resumed.prompt.message.content).toContain("Stopped after 2 continuations without progress");
    expect(resumed.prompt.message.content).not.toContain("assign what is left");
    const chip = (await f.messages(f.chief.activeTaskId)).find((message: any) => message.roomRequest?.phase === "result");
    expect(chip.tool.name).toContain("Engineering lead — failed: Stopped after 200 tool calls without a final answer");
    expect((await f.messages(f.chief.activeTaskId)).filter((message: any) => message.roomRequest?.phase === "result")).toHaveLength(1);
    const lead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
    expect(lead.tasks.map((task: any) => task.title).filter((title: string) => title.startsWith("Continue:"))).toEqual([]);
    expect(calls).toBe(402);
  } finally { await close(); }
}), 90_000);

it("tells the Chief a teammate's provider refused the turn, in the provider's words", () => fixtureOnOwnServer(async f => {
  const close = await onLoopbackEngine(f, res => {
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Rate limit reached for loop-model: 30 requests per minute" } }));
  });
  try {
    await f.start();
    expect((await f.wait()).status).toBe("settled");
    const child = f.nodes().find((node: any) => node.botId === f.lead.id);
    expect(child.status).toBe("failed");
    expect(child.result).toContain("429");
    expect(child.result).toContain("Rate limit reached for loop-model: 30 requests per minute");
    const resumed = f.evidence().find((turn: any) => turn.botId === f.chief.id && turn.resumed);
    expect(resumed.prompt.message.content).toContain("Rate limit reached for loop-model");
  } finally { await close(); }
}), 45_000);

it("keeps a teammate working through a provider settings save that does not touch its engine", () => fixtureOnOwnServer(async f => {
  const gate = join(f.dir, "lead-ready");
  f.plan[f.lead.id] = { gateFile: gate, reply: "CSV export implemented and checked" };
  await f.start();
  await expect.poll(() => f.nodes().find((node: any) => node.botId === f.lead.id)?.status, { timeout: 15_000 }).toBe("running");
  const compat = async () => (await f.api("/api/instances")).instances.find((instance: any) => instance.instanceId === "openaiCompat");
  expect((await compat()).snapshot.state).toBe("unavailable");
  await f.api("/api/config", { openaiCompat: { key: "fixture-compat-key", url: "http://127.0.0.1:9/v1" } }, "PATCH");
  expect((await compat()).snapshot.state).toBe("available");
  await f.api("/api/config", { openaiCompat: { key: "fixture-compat-key", url: "http://127.0.0.1:9/v1" } }, "PATCH");
  expect(f.nodes().find((node: any) => node.botId === f.lead.id).status).toBe("running");
  writeFileSync(gate, "finish the teammate");
  expect((await f.wait()).status).toBe("settled");
  expect(f.nodes().find((node: any) => node.botId === f.lead.id)).toMatchObject({ status: "completed", result: "CSV export implemented and checked" });
  const lead = (await f.api("/api/bots")).bots.find((bot: any) => bot.id === f.lead.id);
  for (const task of lead.tasks) {
    expect((await f.messages(task.threadId)).some((message: any) => message.tool?.name?.includes("provider settings changed"))).toBe(false);
  }
}), 45_000);

it("tells the Chief a teammate's turn stopped because its engine's settings changed", () => fixtureOnOwnServer(async f => {
  const ready = join(f.dir, "lead-ready");
  f.plan[f.lead.id] = { readyFile: ready, gateFile: join(f.dir, "never"), reply: "Never reached" };
  await f.start();
  await expect.poll(() => existsSync(ready), { timeout: 15_000 }).toBe(true);
  await f.api("/api/config", { anthropic: { key: "fixture-anthropic-key" } }, "PATCH");
  expect((await f.wait()).status).toBe("settled");
  const child = f.nodes().find((node: any) => node.botId === f.lead.id);
  expect(child.status).toBe("failed");
  expect(child.result).toMatch(/^Turn interrupted — provider settings changed\.(?: |$)/);
  const resumed = f.evidence().find((turn: any) => turn.botId === f.chief.id && turn.resumed);
  expect(resumed.prompt.message.content).toContain("Turn interrupted — provider settings changed.");
  expect(resumed.prompt.message.content).not.toContain("The coordinated turn was interrupted");
}), 45_000);

/** The one-shot replies of this test: the first marker a prompt holds picks one. */
const answerOneShots = (routes: Record<string, string>) => {
  writeFileSync(textRoutes, JSON.stringify(routes));
  onTestFinished(() => rmSync(textRoutes, { force: true }));
};

it("names a thread a teammate opened from the job it was handed, once, unless the sender named it", () => fixture(async f => {
  // Each title reply is keyed to the job it names, so a thread named from the wrong message would show it.
  answerOneShots({
    "User: Implement the CSV export": "CSV export build",
    "User: Add the header row": "Header row follow-up",
    "User: Spec the PDF export": "PDF export spec",
    "User: Run the release QA": "Named by the model",
  });
  f.plan[f.lead.id] = { turns: [{ reply: "Export implemented" }, { reply: "Header row added" }] };
  f.plan[f.specialist.id] = { turns: [{ reply: "PDF spec written" }, { reply: "QA passed" }] };
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Implement the CSV export" } }], reply: "Assigned the build" },
    { reply: "The export is implemented" },
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Add the header row to that export" } }], reply: "Assigned the header row" },
    { reply: "The header row is in" },
    { steps: [
      { arguments: { bot_ids: [f.specialist.id], message: "Spec the PDF export", thread: "new", reply: "none" } },
      { arguments: { bot_ids: [f.specialist.id], message: "Run the release QA", thread: "new", title: "Release QA", reply: "none" } },
    ], reply: "Sent both" },
  ] };
  f.save();
  const send = async (text: string) => {
    await f.cli("send", "--bot", f.chief.id, "--task", f.chief.activeTaskId, "--text", text);
    expect((await f.wait()).status).toBe("settled");
  };
  const tasksOf = async (botId: string) => (await f.api("/api/bots")).bots.find((bot: any) => bot.id === botId).tasks;
  await send("Ask Engineering to build the CSV export.");
  const work = (await tasksOf(f.lead.id)).find((task: any) => task.openedBy?.kind === "work");
  await expect.poll(async () => (await tasksOf(f.lead.id)).find((task: any) => task.threadId === work.threadId)?.title, { timeout: 15_000 })
    .toBe("@Clive · CSV export build");
  await send("Now ask them to add the header row.");
  await send("Now have Reviewer spec the PDF export and run the release QA.");
  await expect.poll(async () => (await tasksOf(f.specialist.id)).map((task: any) => task.title), { timeout: 15_000 })
    .toEqual(expect.arrayContaining(["PDF export spec", "Release QA"]));
  expect((await tasksOf(f.lead.id)).find((task: any) => task.threadId === work.threadId).title).toBe("@Clive · CSV export build");
  expect((await tasksOf(f.specialist.id)).map((task: any) => task.title)).not.toContain("Named by the model");
}), 90_000);

// The small model's word is the fixture's: what matters here is what the runtime does with it.
const answerStatus = (answer: string) => answerOneShots({ "<teammate_reply>": answer });

it("spends no requester turn on a reply that only acknowledged, and the reply stays in its thread", () => fixture(async f => {
  answerStatus("ACK");
  f.plan[f.chief.id] = { steps: [{ arguments: { bot_ids: [f.lead.id], message: "FYI: the mailbox moved." } }], reply: "I told the lead.", resumeReply: "This is just a confirmation, no action needed." };
  f.plan[f.lead.id] = { reply: "Noted, thanks." };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  expect(f.evidence().filter((turn: any) => turn.botId === f.chief.id)).toHaveLength(1);
  const messages = await f.messages(f.chief.activeTaskId);
  expect(messages.some((message: any) => message.text === "This is just a confirmation, no action needed.")).toBe(false);
  expect(messages.find((message: any) => message.roomRequest?.phase === "result")?.tool?.output).toBe("Noted, thanks.");
  expect(f.nodes().every((node: any) => node.status === "completed")).toBe(true);
}));

it("wakes the requester for a reply that carries something, in any language", () => fixture(async f => {
  answerStatus("NEEDS");
  f.plan[f.chief.id] = { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Hast du die IMAP-Zugangsdaten?" } }], reply: "Ich habe gefragt.", resumeReply: "Es sind keine hinterlegt." };
  f.plan[f.lead.id] = { reply: "Nein, ich habe nichts gespeichert." };
  await f.start();
  expect((await f.wait()).status).toBe("settled");
  expect(f.evidence().filter((turn: any) => turn.botId === f.chief.id)).toHaveLength(2);
  expect((await f.messages(f.chief.activeTaskId)).some((message: any) => message.text === "Es sind keine hinterlegt.")).toBe(true);
}));

it("reviews independent direct jobs by default as each report arrives", () => fixture(async f => {
  const later = join(f.session.info.dataDir, "independent-later");
  f.plan[f.chief.id] = { turns: [
    { expectContextIncludes: ["Own the result."], steps: [
      { arguments: { bot_ids: [f.lead.id], message: "Check the catalog independently.", thread: "new" } },
      { arguments: { bot_ids: [f.specialist.id], message: "Check inventory independently.", thread: "new" } },
    ], reply: "Both checks started." },
    { expectContextIncludes: ["CATALOG_REPORT_READY"], reply: "Catalog verified early." },
    { expectContextIncludes: ["INVENTORY_REPORT_READY"], reply: "Inventory verified separately." },
  ] };
  f.plan[f.lead.id] = { reply: "CATALOG_REPORT_READY" };
  f.plan[f.specialist.id] = { gateFile: later, reply: "INVENTORY_REPORT_READY" };
  const visible = async () => (await f.messages(f.chief.activeTaskId)).filter((line: any) => line.role === "bot" && line.kind === "text").map((line: any) => line.text);
  try {
    await f.start();
    await expect.poll(visible, { timeout: 15_000 }).toContain("Catalog verified early.");
    expect(f.nodes().find((n: any) => n.botId === f.specialist.id)?.status).toBe("running");
    expect(await visible()).not.toContain("Inventory verified separately.");
    writeFileSync(later, "ready");
    await expect.poll(visible, { timeout: 15_000 }).toContain("Inventory verified separately.");
    const messages = await visible();
    expect(messages.filter((line: string) => line === "Catalog verified early.")).toHaveLength(1);
    expect(messages.filter((line: string) => line === "Inventory verified separately.")).toHaveLength(1);
    const evidence = f.evidence().filter((turn: any) => turn.botId === f.chief.id);
    const final = evidence.find((turn: any) => turn.resumed && told(turn).includes("INVENTORY_REPORT_READY"));
    expect(final).toBeTruthy();
    expect(told(final)).not.toContain("CATALOG_REPORT_READY");
  } finally { writeFileSync(later, "ready"); }
}), 60_000);

// The CLI ends between turns here, so the second start reads the chat's history instead of its session.
it("gives the Chief's second start the report whose review failed", () => fixture(async f => {
  f.plan[f.chief.id] = { turns: [
    { steps: [{ arguments: { bot_ids: [f.lead.id], message: "Check the catalog independently.", thread: "new" } }], reply: "Check started." },
    { expectContextIncludes: ["CATALOG_REPORT_READY"], failWith: "Scripted failure of the review" },
    { expectContextIncludes: [TRANSIENT_RETRY_TEXT, "CATALOG_REPORT_READY"], reply: "Catalog verified." },
  ] };
  f.plan[f.lead.id] = { reply: "CATALOG_REPORT_READY" };
  await f.start();
  await expect.poll(async () => (await f.messages(f.chief.activeTaskId)).map((line: any) => line.text), { timeout: 60_000 }).toContain("Catalog verified.");
}, { FAKE_CLAUDE_MODE: "dead-session", FAKE_CLAUDE_EXIT_AFTER_TURN: "1" }), 90_000);

it("drains twenty Chief chat messages together without stopping, losing, or duplicating background work", () => fixture(async f => {
  const chiefGate = join(f.session.info.dataDir, "chief-inbox-after-dispatch");
  const aGate = join(f.session.info.dataDir, "chief-inbox-job-a");
  const bGate = join(f.session.info.dataDir, "chief-inbox-job-b");
  const chiefFolder = join(f.session.info.dataDir, "workspaces", f.chief.id);
  mkdirSync(chiefFolder, { recursive: true });
  writeFileSync(join(chiefFolder, "inventory-draft.txt"), "draft");
  writeFileSync(join(chiefFolder, "inventory-reviewed.txt"), "reviewed");
  const chat = f.chief.activeTaskId;
  const send = (text: string, sendId: string, followUp?: "queue") => f.api(`/api/bots/${f.chief.id}/messages`, { text, threadId: chat, sendId, followUp });
  const visible = async () => (await f.messages(chat)).filter((line: any) => line.role === "bot" && line.kind === "text").map((line: any) => line.text);
  const job = (bot: string) => f.nodes().find((n: any) => n.parentId && n.botId === bot);
  const numbered = [
    "星期天办公室开门吗？", "目录加一列地区。",
    "预计多少行？", "另外单独核对上个月的库存。",
    "库存用最终台账，不要用草稿。", "目录标题短一点。",
    "下周一是几号？", "库存只能查，不要改。",
    "目录用公制。", "SKU 是什么意思？",
    "库存要把退货也算上。", "目录保存为 CSV。",
    "毛重和净重有什么区别？", "库存里数量为零的行保留。",
    "目录用 UTF-8 编码。", "表格软件能打开 CSV 吗？",
    "库存报告标出异常。", "空白单元格是什么意思？",
    "目录不要重新排序。", "那个改成蓝色。",
  ];
  try {
    f.plan[f.chief.id] = { script: [
      { key: "start", match: ["Please start the catalog."], steps: [
        { arguments: { bot_ids: [f.lead.id], message: "Build the catalog", thread: "new" } },
      ], gateFile: chiefGate, reply: "Catalog started." },
      { key: "review-a", match: ["CATALOG_CHECK_READY"], reply: "Catalog complete." },
      { key: "rework-b", match: ["INVENTORY_UNREVIEWED_DRAFT"], steps: [
        { tool: "attach_file", arguments: { path: "inventory-draft.txt" } },
        { arguments: { bot_ids: [f.specialist.id], message: "Verify the inventory anomalies against the final ledger", thread: "new", rework: true } },
      ], reply: "INVENTORY_CHIEF_DRAFT" },
      { key: "review-b", match: ["INVENTORY_CHECK_READY"], reply: "Inventory complete.",
        steps: [{ tool: "attach_file", arguments: { path: "inventory-reviewed.txt" } }] },
    ] };
    f.plan[f.lead.id] = { reply: "CATALOG_CHECK_READY", gateFile: aGate, echoSteered: true };
    f.plan[f.specialist.id] = { script: [
      { key: "inventory-draft", match: ["Check last month's inventory, read-only"], reply: "INVENTORY_UNREVIEWED_DRAFT", gateFile: bGate, echoSteered: true },
      { key: "inventory-amended", match: ["The requester added changes while you worked", "Inventory update: final ledger only"], reply: "INVENTORY_UNREVIEWED_DRAFT" },
      { key: "inventory-corrected", match: ["Verify the inventory anomalies against the final ledger"], reply: "INVENTORY_CHECK_READY" },
    ] };
    f.save();
    await send("Please start the catalog.", randomUUID());
    await expect.poll(() => job(f.lead.id)?.status, { timeout: 20_000 }).toBe("running");
    const a = job(f.lead.id);
    f.plan[f.chief.id].script.push({ key: "twenty", match: ["Message 1 of 20:", "Message 20 of 20:", numbered[0], numbered[19]],
      steps: [
        { arguments: { bot_ids: [f.lead.id], thread: a.threadId, amend: true, message: "Catalog update: regional column, short title, metric units, UTF-8 CSV, preserve row order." } },
        { arguments: { bot_ids: [f.specialist.id], thread: "new", message: "Check last month's inventory, read-only" },
          capture: { inventoryThread: '"threadId"\\s*:\\s*"([^"]+)"' } },
        { arguments: { bot_ids: [f.specialist.id], thread: "{{inventoryThread}}", amend: true, message: "Inventory update: final ledger only; include returns, zero quantities and anomalies." } },
      ], reply: "SKU 是库存单位。你想把哪个任务的内容改成蓝色？" });
    f.save();
    for (const [index, text] of numbered.entries()) {
      expect((await send(text, `chief-inbox-test-message-${index}`, index % 2 ? "queue" : undefined)).queued).toBe(true);
    }
    writeFileSync(chiefGate, "ready");
    await expect.poll(visible, { timeout: 25_000 }).toContain("SKU 是库存单位。你想把哪个任务的内容改成蓝色？");
    expect(job(f.lead.id)?.status).toBe("running");
    await expect.poll(() => job(f.specialist.id)?.status, { timeout: 20_000 }).toBe("running");
    const b = job(f.specialist.id);
    const userLines = (await f.messages(chat)).filter((line: any) => line.role === "user").map((line: any) => line.text);
    expect(userLines.slice(-20)).toEqual(numbered);
    const round = f.evidence().find((turn: any) => turn.planKey === "twenty");
    expect(round).toBeTruthy();
    numbered.forEach((line, i) => expect(told(round)).toContain(`Message ${i + 1} of 20:\n\n${line}`));
    const receipts = round.evidence.filter((entry: any) => entry.step).map((entry: any) => JSON.parse(entry.response.result.content[0].text).receipts[0]);
    expect(receipts[0]).toMatchObject({ requestId: a.id, outcome: "injected" });
    expect(receipts[2]).toMatchObject({ requestId: b.id, outcome: expect.stringMatching(/^(injected|queued)$/) });
    expect(f.nodes().filter((n: any) => n.parentId)).toHaveLength(2);
    writeFileSync(bGate, "ready");
    await expect.poll(visible, { timeout: 20_000 }).toContain("Inventory complete.");
    expect(job(f.lead.id)?.status).toBe("running");
    writeFileSync(aGate, "ready");
    await expect.poll(visible, { timeout: 20_000 }).toContain("Catalog complete.");
    await expect.poll(async () => (await f.messages(chat))
      .filter((line: any) => line.turnTerminal && Number.isFinite(line.turnCompletedAt))
      .map((line: any) => line.text), { timeout: 10_000 }).toEqual(expect.arrayContaining(["Inventory complete.", "Catalog complete."]));
    const results = await visible();
    const transcript = await f.messages(chat);
    expect(transcript.filter((line: any) => /INVENTORY_(UNREVIEWED|CHIEF)_DRAFT/.test(line.text ?? line.tool?.output ?? "")).map((line: any) => [line.kind, line.text, line.tool?.output, line.roomRequest])).toEqual([]);
    const files = transcript.flatMap((line: any) => (line.attachments ?? []).map((file: any) => file.name));
    expect(files).not.toContain("inventory-draft.txt");
    expect(files.filter((name: string) => name === "inventory-reviewed.txt")).toHaveLength(1);
    expect(results.filter((line: string) => line === "Catalog complete.")).toHaveLength(1);
    expect(results.filter((line: string) => line === "Inventory complete.")).toHaveLength(1);
  } finally {
    for (const gate of [chiefGate, aGate, bGate]) writeFileSync(gate, "ready");
  }
}), 90_000);
