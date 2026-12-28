// A person's delete removes the conversation they named and nothing else. The conversations it opened on other bots
// (`openedBy.threadId`) stay: a pinned one, a running one, and an ordinary one alike. A cascade is not built; whoever
// builds one must change this test on purpose, with the owner's rules for pinned, running and other people's
// conversations decided first (docs/design/threads-in-sqlite.md, section 13, "Delete").
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";

it("deleting a conversation leaves the pinned, running and ordinary conversations it opened on other bots", async () => {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const base = session.info.url;
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: base } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, base) as Promise<any>;
  const bot = async (id: string) => (await api("/api/bots")).bots.find((candidate: any) => candidate.id === id);
  const remove = (botId: string, threadId: string) => fetch(`${base}/api/bots/${botId}/tasks/${threadId}`, { method: "DELETE" });
  const rows = (threadId: string) => {
    const db = new DatabaseSync(join(session.info.dataDir, "messages.db"), { readOnly: true });
    try { return Number((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?").get(threadId) as { n: number }).n); } finally { db.close(); }
  };
  const gate = join(session.info.dataDir, "sent-work-ready");
  try {
    const chief = (await cli("new-bot", "--name", "Clive", "--section", "Leadership")).bot;
    const lead = (await cli("new-bot", "--name", "Engineering lead", "--section", "Engineering")).bot;
    const reviewer = (await cli("new-bot", "--name", "Reviewer", "--section", "Engineering")).bot;
    await api(`/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true }, "PATCH");
    writeFileSync(join(session.info.dataDir, "room-plan.json"), JSON.stringify({
      [chief.id]: { steps: [{ arguments: { bot_ids: [lead.id], message: "Own the release and send final QA to Reviewer.", thread: "new", reply: "none" } }], reply: "Release sent" },
      [lead.id]: { steps: [{ arguments: { bot_ids: [reviewer.id], message: "Own final release QA.", thread: "new", reply: "none" } }], reply: "QA sent onward" },
      [reviewer.id]: { gateFile: gate, reply: "Release QA complete" },
    }));
    const root = chief.activeTaskId as string;
    await cli("send", "--bot", chief.id, "--task", root, "--text", "Please have Engineering ship the release. Own the result.");
    expect((await cli("wait", "--bot", chief.id, "--task", root, "--timeout", "30")).status).toBe("settled");
    await expect.poll(async () => (await bot(reviewer.id))?.busy, { timeout: 30_000 }).toBe(true);
    const leadThread = (await bot(lead.id)).tasks.find((task: any) => task.openedBy?.threadId === root);
    expect(leadThread, "the lead's conversation was opened by the chief's").toBeTruthy();
    await expect.poll(async () => (await bot(lead.id)).tasks.find((task: any) => task.threadId === leadThread.threadId)?.busy ?? false, { timeout: 30_000 }).toBe(false);
    const qaThread = (await bot(reviewer.id)).tasks.find((task: any) => task.openedBy?.threadId === leadThread.threadId);
    expect(qaThread, "the reviewer's conversation was opened by the lead's").toBeTruthy();
    expect((await api(`/api/bots/${lead.id}/tasks/${leadThread.threadId}`, { pinned: true }, "PATCH")).task.pinned).toBe(true);
    const leadRows = rows(leadThread.threadId), qaRows = rows(qaThread.threadId);
    expect(leadRows).toBeGreaterThan(0);
    expect(qaRows).toBeGreaterThan(0);

    // Deleting the running conversation directly is refused.
    const direct = await remove(reviewer.id, qaThread.threadId);
    expect(direct.status).toBe(409);
    expect(((await direct.json()) as { error?: string }).error).toContain("running");

    // Deleting the conversation that opened them removes that one only.
    expect((await remove(chief.id, root)).status).toBe(200);
    expect((await bot(chief.id)).tasks.some((task: any) => task.threadId === root)).toBe(false);
    expect(rows(root)).toBe(0);
    const pinned = (await bot(lead.id)).tasks.find((task: any) => task.threadId === leadThread.threadId);
    expect(pinned?.pinned, "the pinned conversation on another bot stays").toBe(true);
    const running = await bot(reviewer.id);
    expect(running.tasks.some((task: any) => task.threadId === qaThread.threadId), "the running conversation on another bot stays").toBe(true);
    expect(running.busy, "and its turn is still running").toBe(true);
    expect(rows(leadThread.threadId)).toBe(leadRows);
    expect(rows(qaThread.threadId)).toBeGreaterThanOrEqual(qaRows);

    // Once it has finished it is an ordinary conversation another bot opened: deleting its opener still leaves it.
    writeFileSync(gate, "finish");
    await expect.poll(async () => (await bot(reviewer.id))?.busy, { timeout: 30_000 }).toBe(false);
    const finishedRows = rows(qaThread.threadId);
    expect((await remove(lead.id, leadThread.threadId)).status).toBe(200);
    expect((await bot(lead.id)).tasks.some((task: any) => task.threadId === leadThread.threadId)).toBe(false);
    expect((await bot(reviewer.id)).tasks.some((task: any) => task.threadId === qaThread.threadId), "the ordinary conversation on another bot stays").toBe(true);
    expect(rows(qaThread.threadId)).toBe(finishedRows);
    const db = new DatabaseSync(join(session.info.dataDir, "messages.db"), { readOnly: true });
    try { expect(db.prepare("SELECT COUNT(*) AS n FROM thread_purges").get()).toEqual({ n: 0 }); } finally { db.close(); }
  } finally {
    writeFileSync(gate, "finish");
    await session.close();
  }
}, 120_000);
