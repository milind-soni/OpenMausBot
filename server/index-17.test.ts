import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { api, drainSharedServer, fakeClaudeDump, home, releaseTurn, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer({ hooks: ["dispatch-setup-faults.mjs"] });

type Row = { kind: string; tool?: { name?: string; ok?: boolean } };

describe("a room turn whose dispatch setup throws synchronously", () => {
  afterEach(drainSharedServer);

  const answerRoom = async () => {
    const { body: fleet } = await api("GET", "/api/instances");
    const claude = fleet.instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: claude.instanceId, model: claude.models.default },
      requireAvailableModel: true,
    });
    const bot = created.body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Dispatch fault room",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    return { bot, room };
  };
  const groupState = async (roomId: string) =>
    (await api("GET", "/api/bots")).body.groups.find((candidate: { id: string }) => candidate.id === roomId);
  const rows = async (roomId: string): Promise<Row[]> => (await groupState(roomId)).messages;
  const failedRows = (messages: Row[]) =>
    messages.filter((row) => row.kind === "activity" && typeof row.tool?.name === "string" && row.tool.name.startsWith("error:"));
  const botState = async (botId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: { id: string }) => candidate.id === botId);
  const armFault = (name: string) => writeFileSync(join(home, name), "arm");
  const disarmFaults = () => {
    for (const name of ["dispatch-fault-sendturn-sync", "dispatch-fault-failure-row"]) rmSync(join(home, name), { force: true });
  };

  it("releases the room at once without reaching the provider, and takes the next turn", async () => {
    const { bot, room } = await answerRoom();
    rmSync(fakeClaudeDump, { force: true });
    armFault("dispatch-fault-sendturn-sync");
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "fall over now" })).status).toBe(202);
      await expect.poll(async () => failedRows(await rows(room.id)).length, { timeout: 8_000 }).toBe(1);
      expect(existsSync(fakeClaudeDump)).toBe(false);
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 8_000 }).toBe(false);
      await expect.poll(async () => (await groupState(room.id))?.working, { timeout: 8_000 }).toBe(false);

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "please continue" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 15_000 }).toBe(true);
      await releaseTurn(bot.id);
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 15_000 }).toBe(false);
      expect(failedRows(await rows(room.id)).length).toBe(1);
    } finally {
      disarmFaults();
    }
  }, 60_000);

  it("still idles the room at once when writing the failure row throws too", async () => {
    const { bot, room } = await answerRoom();
    rmSync(fakeClaudeDump, { force: true });
    armFault("dispatch-fault-sendturn-sync");
    armFault("dispatch-fault-failure-row");
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "fall over again" })).status).toBe(202);
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 8_000 }).toBe(false);
      await expect.poll(async () => (await groupState(room.id))?.working, { timeout: 8_000 }).toBe(false);
      expect(failedRows(await rows(room.id)).length).toBe(0);
      expect(existsSync(fakeClaudeDump)).toBe(false);

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "and again" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 15_000 }).toBe(true);
      await releaseTurn(bot.id);
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 15_000 }).toBe(false);
    } finally {
      disarmFaults();
    }
  }, 60_000);

  it("reports the original dispatch failure to the routine even if the activity cannot be saved", async () => {
    const { bot, room } = await answerRoom();
    const created = await api("POST", "/api/routines", {
      name: "Dispatch check", prompt: "@everyone report", target: "room-message", groupId: room.id, botId: bot.id,
      runOn: "maus", schedule: { type: "once", at: Date.now() + 600_000 },
    });
    expect(created.status).toBe(201);
    armFault("dispatch-fault-sendturn-sync");
    armFault("dispatch-fault-failure-row");
    try {
      const started = await api("POST", `/api/routines/${created.body.routine.id}/run`);
      expect(started.status).toBe(201);
      const read = async () => (await api("GET", "/api/routines")).body.runs.find((run: { id: string }) => run.id === started.body.run.id);
      await expect.poll(async () => (await read())?.status, { timeout: 8_000 }).not.toBe("running");
      expect(await read()).toMatchObject({ status: "failed", error: "test fault: the dispatch setup throws synchronously" });
    } finally {
      disarmFaults();
      await api("DELETE", `/api/routines/${created.body.routine.id}`);
    }
  }, 60_000);

  it("leaves a later speaker busy while the failed turn's cleanup lands", async () => {
    const { bot, room } = await answerRoom();
    armFault("dispatch-fault-sendturn-sync");
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "first one fails" })).status).toBe(202);
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 8_000 }).toBe(false);
      disarmFaults();

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hang a while" })).status).toBe(202);
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 15_000 }).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect((await botState(bot.id)).busy).toBe(true);
      await releaseTurn(bot.id);
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 15_000 }).toBe(false);
    } finally {
      disarmFaults();
    }
  }, 60_000);
});
