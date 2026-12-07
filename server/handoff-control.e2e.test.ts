// Lead hands Writer an essay; the stop and continue calls are the scripted engine's real tool calls, and the person's
// Stop is the app's own route.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";

async function team() {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  try {
    return await setUp(session);
  } catch (error) {
    await session.close();
    throw error;
  }
}

async function setUp(session: Awaited<ReturnType<typeof launchVerificationServer>>) {
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, init?: { method: string; body: unknown }) =>
    request(path, init ? { method: init.method, body: JSON.stringify(init.body) } : {}, session.info.url) as Promise<any>;
  const lead = (await cli("new-bot", "--name", "Lead", "--section", "Team")).bot;
  const writer = (await cli("new-bot", "--name", "Writer", "--section", "Team")).bot;
  await api(`/api/bots/${lead.id}`, { method: "PATCH", body: { chiefOfStaff: true, managedSections: ["Team"], acknowledgePeerScope: true } });
  const plan = join(session.info.dataDir, "room-plan.json"), gate = join(session.info.dataDir, "writer-gate");
  const rows = async (threadId: string) => (await api(`/api/threads/${threadId}/messages?limit=300`)).messages as any[];
  const sent = async () => (await rows(lead.activeTaskId)).filter((message) => message.threadRef?.botId === writer.id && message.handoff);
  const leadIdle = async () => !((await api("/api/bots?messages=0")).bots as any[]).find((bot) => bot.id === lead.id)?.busy;
  const leadSaid = async () => (await rows(lead.activeTaskId)).filter((message) => message.role === "bot" && message.kind === "text").map((message) => message.text as string);
  const writePlan = (id?: string, stop = true) => writeFileSync(plan, JSON.stringify({
    [lead.id]: { script: [
      { key: "start", match: ["PERSON-START"], steps: [{ arguments: { bot_ids: [writer.id], message: "Write the essay ESSAY-1" } }], reply: "Asked Writer" },
      ...(stop ? [{ key: "stop", match: ["PERSON-STOP"], steps: [{ tool: "handoff", arguments: { action: "stop", id } }], reply: "Stopped Writer" }] : []),
      { key: "continue", match: ["PERSON-CONTINUE"], steps: [{ tool: "handoff", arguments: { action: "continue", id, follow_up: "Carry on from where you stopped FOLLOW-2" } }], reply: "Writer carries on" },
      { key: "after", match: ["Your downstream room requests have settled", "Essay finished"], reply: "Follow-up read" },
    ] },
    [writer.id]: { script: [
      { key: "essay", match: ["ESSAY-1"], gateFile: gate, reply: "First half written." },
      { key: "follow", match: ["FOLLOW-2"], reply: "Essay finished." },
    ] },
  }));
  writePlan();
  await cli("send", "--bot", lead.id, "--task", lead.activeTaskId, "--text", "PERSON-START have Writer write the essay.");
  await expect.poll(async () => (await sent())[0]?.handoff.state, { timeout: 30_000, interval: 100 }).toBe("working");
  await expect.poll(leadSaid, { timeout: 30_000, interval: 100 }).toContain("Asked Writer");
  const first = (await sent())[0]!;
  return { session, cli, api, lead, writer, rows, sent, leadSaid, leadIdle, first, writePlan };
}

it("stops a running hand-off at once, says Writer was stopped, and continues it in its own thread", async () => {
  const t = await team();
  try {
    t.writePlan(t.first.handoff.id);
    await t.cli("send", "--bot", t.lead.id, "--task", t.lead.activeTaskId, "--text", "PERSON-STOP stop Writer.");
    await expect.poll(t.leadSaid, { timeout: 30_000, interval: 100 }).toContain("Stopped Writer");
    await expect.poll(async () => (await t.sent())[0]?.handoff, { timeout: 30_000, interval: 100 }).toMatchObject({ state: "failed", why: "Stopped" });
    await expect.poll(async () => (await t.rows(t.lead.activeTaskId)).some((message) => message.tool?.name === "Writer — stopped"), { timeout: 30_000, interval: 100 }).toBe(true);
    await expect.poll(t.leadIdle, { timeout: 30_000, interval: 100 }).toBe(true);

    await t.cli("send", "--bot", t.lead.id, "--task", t.lead.activeTaskId, "--text", "PERSON-CONTINUE have Writer carry on.");
    await expect.poll(t.leadSaid, { timeout: 30_000, interval: 100 }).toContain("Follow-up read");
    const work = await t.rows(t.first.threadRef.threadId);
    expect(work.findLast((message) => message.role === "bot" && message.kind === "text")?.text).toContain("Essay finished");
    expect((await t.sent()).every((message) => message.threadRef.threadId === t.first.threadRef.threadId)).toBe(true);
  } finally {
    await t.session.close();
  }
}, 180_000);

it("continues a hand-off the person stopped with Stop, in its own thread", async () => {
  const t = await team();
  try {
    t.writePlan(t.first.handoff.id, false);
    await t.api("/api/turns/stop", { method: "POST", body: { botIds: [t.writer.id] } });
    await expect.poll(async () => (await t.sent())[0]?.handoff.state, { timeout: 30_000, interval: 100 }).toBe("failed");
    await expect.poll(t.leadIdle, { timeout: 30_000, interval: 100 }).toBe(true);

    await t.cli("send", "--bot", t.lead.id, "--task", t.lead.activeTaskId, "--text", "PERSON-CONTINUE have Writer carry on from where it stopped.");
    await expect.poll(t.leadSaid, { timeout: 30_000, interval: 100 }).toContain("Follow-up read");
    const work = await t.rows(t.first.threadRef.threadId);
    expect(work.findLast((message) => message.role === "bot" && message.kind === "text")?.text).toContain("Essay finished");
  } finally {
    await t.session.close();
  }
}, 180_000);
