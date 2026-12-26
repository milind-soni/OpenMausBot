// Part 12 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse } from "./testing/sse.ts";
import { BASE, api, drainSharedServer, fakeClaudeDump, fakeDockerFixture, fakeDockerLog, fakeSshLog, fakeSshUnavailable, fakeVpsFixture, home, managedVpsNameForFixture, mintTestCapability, readJsonFileWhenReady, storedMessageCount, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("never removes an unmanaged container that squats on a bot's exact Local VM name", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", "/api/config", {
        localVm: { mode: "per-bot", maxInstances: 2 },
      })).status).toBe(200);
      const status = await api("GET", `/api/bots/${bot.id}/local-computer`);
      expect(status.status).toBe(200);
      writeFileSync(fakeDockerFixture, status.body.container_name);
      rmSync(fakeDockerLog, { force: true });

      const inventory = await api("GET", "/api/local-computer/instances");
      expect(inventory.status).toBe(200);
      expect(inventory.body.instances).toContainEqual(expect.objectContaining({
        botId: bot.id,
        managed: false,
      }));

      const removed = await api("POST", `/api/bots/${bot.id}/local-computer/remove`, {});
      expect(removed.status).toBe(409);
      expect(removed.body.error).toMatch(/not created by OpenMausBot.*remove it manually/i);
      expect(readFileSync(fakeDockerLog, "utf8").split("\n")).not.toContain(
        `rm -f ${status.body.container_name}`,
      );
    } finally {
      rmSync(fakeDockerFixture, { force: true });
      rmSync(fakeDockerLog, { force: true });
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } }).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("removes a managed per-bot Local VM and its private files with the bot", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    let workspacePath = "";
    try {
      expect((await api("PATCH", "/api/config", {
        localVm: { mode: "per-bot", maxInstances: 2 },
      })).status).toBe(200);
      const status = await api("GET", `/api/bots/${bot.id}/local-computer`);
      expect(status.status).toBe(200);
      workspacePath = status.body.workspace_path;
      mkdirSync(workspacePath, { recursive: true });
      writeFileSync(join(workspacePath, "private-session.txt"), "delete me");
      writeFileSync(fakeDockerFixture, JSON.stringify({
        name: status.body.container_name,
        workspace: workspacePath,
        targetLabel: String(status.body.target_key).replace(/^bot:/, ""),
        managed: true,
      }));
      rmSync(fakeDockerLog, { force: true });

      const deleted = await api("DELETE", `/api/bots/${bot.id}`);

      expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
      expect(readFileSync(fakeDockerLog, "utf8").split("\n")).toContain(
        `rm -f ${status.body.container_name}`,
      );
      expect(existsSync(workspacePath)).toBe(false);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);
    } finally {
      rmSync(fakeDockerFixture, { force: true });
      rmSync(fakeDockerLog, { force: true });
      if (workspacePath) rmSync(workspacePath, { recursive: true, force: true });
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } }).catch(() => undefined);
    }
  });

  it("removes the exact managed VPS computer with its bot", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const containerId = "a".repeat(64);
    const containerName = managedVpsNameForFixture(bot.id);
    try {
      expect((await api("PUT", "/api/config", {
        vps: { sshAlias: "fixture-vps" },
      })).status).toBe(200);
      writeFileSync(fakeVpsFixture, JSON.stringify({ id: containerId, name: containerName }));
      rmSync(fakeDockerLog, { force: true });

      const deleted = await api("DELETE", `/api/bots/${bot.id}`);

      expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
      expect(deleted.body).not.toHaveProperty("notice");
      expect(readFileSync(fakeDockerLog, "utf8").split("\n")).toContain(
        `-H ssh://fixture-vps rm -f ${containerId}`,
      );
      expect(existsSync(fakeVpsFixture)).toBe(false);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);
    } finally {
      rmSync(fakeVpsFixture, { force: true });
      rmSync(fakeDockerLog, { force: true });
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PUT", "/api/config", { vps: { sshAlias: "" } }).catch(() => undefined);
    }
  });

  it.skipIf(process.platform === "win32")("saves a first VPS alias offline and reports its computer left behind on SSH failure", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const containerName = managedVpsNameForFixture(bot.id);
    try {
      writeFileSync(fakeSshUnavailable, "");
      rmSync(fakeSshLog, { force: true });
      rmSync(fakeDockerLog, { force: true });

      const saved = await api("PUT", "/api/config", { vps: { sshAlias: "fixture-vps" } });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(existsSync(fakeSshLog)).toBe(false);
      writeFileSync(fakeVpsFixture, JSON.stringify({ id: "a".repeat(64), name: containerName }));

      const deleted = await api("DELETE", `/api/bots/${bot.id}`);
      expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
      expect(deleted.body.notice).toContain("fixture-vps could not be reached");
      expect(deleted.body.notice).toContain(`docker -H ssh://fixture-vps rm -f ${containerName}`);
      expect(existsSync(fakeVpsFixture)).toBe(true);
      expect(existsSync(fakeDockerLog)).toBe(false);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(false);

      // A server that answers with a list that can't be verified still keeps the alias.
      rmSync(fakeSshUnavailable, { force: true });
      writeFileSync(fakeVpsFixture, JSON.stringify({ id: "z".repeat(64), name: containerName }));
      const unverified = await api("PUT", "/api/config", { vps: { sshAlias: "" } });
      expect(unverified.status, JSON.stringify(unverified.body)).toBe(503);
      expect(unverified.body.error).toContain("Keep the current SSH config alias");
      expect((await api("GET", "/api/config")).body.vps.sshAlias).toBe("fixture-vps");
      writeFileSync(fakeSshUnavailable, "");
      writeFileSync(fakeVpsFixture, JSON.stringify({ id: "a".repeat(64), name: containerName }));

      const environmentId = readFileSync(join(home, ".openmausbot", "environment-id"), "utf8").trim();
      const cleared = await api("PUT", "/api/config", { vps: { sshAlias: "" } });
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
      expect(cleared.body.notice).toContain("Removed. fixture-vps could not be reached");
      expect(cleared.body.notice).toContain(`docker -H ssh://fixture-vps ps -a --filter label=com.openmausbot.environment=${environmentId} `);
      expect(cleared.body.notice).toContain("docker -H ssh://fixture-vps rm -f <name>");
      expect(cleared.body.notice).toContain("docker -H ssh://fixture-vps ps -a --filter label=com.openmausbot.vps=1 lists every managed one");
      expect(cleared.body.notice).toContain("A name that only starts with openmausbot-vps- does not prove it is this installation's: if you have nothing more, leave it");
      expect((await api("GET", "/api/config")).body.vps.sshAlias).toBe("");
      expect(existsSync(fakeVpsFixture)).toBe(true);
    } finally {
      rmSync(fakeSshUnavailable, { force: true });
      rmSync(fakeVpsFixture, { force: true });
      rmSync(fakeDockerLog, { force: true });
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      expect((await api("PUT", "/api/config", { vps: { sshAlias: "" } })).status).toBe(200);
    }
  });

  it.skipIf(process.platform === "win32")("replaces an unreachable VPS SSH alias without requiring the old host", async () => {
    try {
      expect((await api("PUT", "/api/config", { vps: { sshAlias: "" } })).status).toBe(200);
      writeFileSync(fakeSshUnavailable, "");
      rmSync(fakeSshLog, { force: true });

      const saved = await api("PUT", "/api/config", { vps: { sshAlias: "rockpi4" } });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect((await api("GET", "/api/config")).body.vps.sshAlias).toBe("rockpi4");

      const replaced = await api("PUT", "/api/config", { vps: { sshAlias: "dietpi" } });
      expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
      expect((await api("GET", "/api/config")).body.vps.sshAlias).toBe("dietpi");

      const cleared = await api("PUT", "/api/config", { vps: { sshAlias: "" } });
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
      expect(cleared.body.notice).toContain("Removed. dietpi could not be reached");
      expect((await api("GET", "/api/config")).body.vps.sshAlias).toBe("");
    } finally {
      rmSync(fakeSshUnavailable, { force: true });
      expect((await api("PUT", "/api/config", { vps: { sshAlias: "" } })).status).toBe(200);
    }
  });

  it("keeps an active turn alive when only the room timeout changes", async () => {
    const created = await api("POST", "/api/bots", {});
    const botId = created.body.bot.id;
    const room = (await api("POST", "/api/groups", {
      name: "Room timeout capture",
      memberIds: [botId],
    })).body.group;
    const ready = await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" });
    expect(ready.status).toBe(200);
    try {
      const selected = await api("PATCH", `/api/bots/${botId}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      });
      expect(selected.status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: "stay active" });
      expect(sent.status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const before = (await api("GET", "/api/bots")).body;
      expect(before.bots.find((bot: { id: string }) => bot.id === botId)?.busy).toBe(true);
      expect(before.groups.find((group: { id: string }) => group.id === room.id)?.busyBotId).toBe(botId);

      const saved = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 20 } });
      expect(saved.status).toBe(200);

      const after = (await api("GET", "/api/bots")).body;
      expect(after.bots.find((bot: { id: string }) => bot.id === botId)?.busy).toBe(true);
      const activeRoom = after.groups.find((group: { id: string }) => group.id === room.id);
      expect(activeRoom?.busyBotId).toBe(botId);
      expect(activeRoom.messages.some((message: { tool?: { name?: string } }) =>
        message.tool?.name?.includes("provider settings changed"),
      )).toBe(false);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return {
          botBusy: state.bots.find((bot: { id: string }) => bot.id === botId)?.busy,
          roomBusyBotId: state.groups.find((group: { id: string }) => group.id === room.id)?.busyBotId,
        };
      }, { timeout: 5_000 }).toEqual({ botBusy: false, roomBusyBotId: null });
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 5 } });
    }
  });

  it("tracks and interrupts the whole queued channel turn", async () => {
    const first = (await api("POST", "/api/bots", {})).body.bot;
    const second = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Queued channel turn",
      memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
    })).body.group;
    try {
      for (const bot of [first, second]) {
        const selected = await api("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        });
        expect(selected.status).toBe(200);
      }

      const sent = await api("POST", `/api/groups/${room.id}/messages`, {
        text: "both bots should answer",
        threadId: room.threadId,
      });
      expect(sent.status).toBe(202);

      const immediate = (await api("GET", "/api/bots?messages=0")).body;
      expect(immediate.groups.find((group: { id: string }) => group.id === room.id)?.working).toBe(true);
      expect((await api("PATCH", `/api/groups/${room.id}/tasks/${room.threadId}`, { title: "Mid turn" })).status).toBe(200);
      expect((await api("PATCH", `/api/groups/${room.id}`, { memberIds: [first.id] })).status).toBe(409);

      const interrupted = await api("POST", `/api/groups/${room.id}/interrupt`, {
        threadId: room.threadId,
      });
      expect(interrupted.status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const currentRoom = state.groups.find((group: { id: string }) => group.id === room.id);
        return {
          working: currentRoom?.working,
          busyBotId: currentRoom?.busyBotId,
          busyBots: state.bots
            .filter((bot: { id: string; busy: boolean }) =>
              (bot.id === first.id || bot.id === second.id) && bot.busy,
            )
            .map((bot: { id: string }) => bot.id),
        };
      }, { timeout: 5_000 }).toEqual({ working: false, busyBotId: null, busyBots: [] });

      await new Promise((resolve) => setTimeout(resolve, 250));
      const settled = (await api("GET", "/api/bots?messages=0")).body;
      expect(settled.groups.find((group: { id: string }) => group.id === room.id)?.working).toBe(false);
      expect(settled.bots.filter((bot: { id: string; busy: boolean }) =>
        (bot.id === first.id || bot.id === second.id) && bot.busy,
      )).toHaveLength(0);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${first.id}`);
      await api("DELETE", `/api/bots/${second.id}`);
    }
  });

  it("keeps a room credential card owned by the member that raised it", async () => {
    const first = (await api("POST", "/api/bots", {})).body.bot;
    const second = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Credential continuation",
      memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.id } },
    })).body.group;
    try {
      for (const bot of [first, second]) {
        const selected = await api("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        });
        expect(selected.status).toBe(200);
      }

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "start the lead" })).status).toBe(202);
      const firstDump = await readJsonFileWhenReady<{
        pid: number;
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(firstDump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      const token = await mintTestCapability(BASE, second.id, room.threadId);

      const requested = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: second.id,
          fromThreadId: room.threadId,
          credentialId: "openaiImageApiKey",
          reason: "needed for the queued task",
        }),
      });
      expect(requested.status).toBe(201);
      const { messageId } = (await requested.json()) as { messageId: string };

      const roomCard = (await api("GET", "/api/bots?messages=20")).body.groups
        .find((candidate: { id: string }) => candidate.id === room.id)?.messages
        .find((message: { id: string }) => message.id === messageId);
      expect(roomCard).toMatchObject({
        kind: "secret",
        text: "Securely provide the OpenAI API key from OpenMausBot on your phone or computer. It is never added to chat.",
        from: { botId: second.id, name: second.name, color: second.color },
      });

      const wrongOwner = await api("POST", `/api/bots/${first.id}/secret-cards/${messageId}/dismiss`, {
        threadId: room.threadId,
      });
      expect(wrongOwner.status).toBe(404);
      const wrongOwnerPhone = await fetch(
        `${BASE}/api/bots/${first.id}/secret-cards/${messageId}/provide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-openmausbot-companion": "1",
            "x-openmausbot-companion-device": "phone-1",
          },
          body: JSON.stringify({
            version: 1,
            threadId: room.threadId,
            keyId: "A".repeat(22),
            deviceId: "phone-1",
            target: "openaiImageApiKey",
            requestKey: roomCard.secret.requestKey,
            encapsulatedKey: "A".repeat(87),
            ciphertext: "A".repeat(23),
          }),
        },
      );
      expect(wrongOwnerPhone.status).toBe(404);

      const dismissed = await api("POST", `/api/bots/${second.id}/secret-cards/${messageId}/dismiss`, {
        threadId: room.threadId,
      });
      expect(dismissed).toEqual({ status: 200, body: { dismissed: true, resumed: false } });
      const roomState = (await api("GET", "/api/bots?messages=0")).body;
      expect(roomState.groups.find((group: { id: string }) => group.id === room.id)?.busyBotId).toBe(first.id);
      expect(Boolean(roomState.bots.find((bot: { id: string }) => bot.id === second.id)?.busy)).toBe(false);

      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return {
          working: state.groups.find((group: { id: string }) => group.id === room.id)?.working,
          secondBusy: Boolean(state.bots.find((bot: { id: string }) => bot.id === second.id)?.busy),
        };
      }, { timeout: 5_000 }).toEqual({ working: false, secondBusy: false });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(JSON.parse(readFileSync(fakeClaudeDump, "utf8")).pid).toBe(firstDump.pid);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.groups.find((group: { id: string }) => group.id === room.id)?.working;
      }, { timeout: 5_000 }).toBe(false);
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${first.id}`);
      await api("DELETE", `/api/bots/${second.id}`);
    }
  });

  it("records where the person stopped reading a thread", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const task = async () => (await api("GET", "/api/bots")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        .tasks.find((candidate: { threadId: string }) => candidate.threadId === bot.threadId);
      const newest = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages.at(-1)?.id;
      expect(newest).toBeTruthy();
      expect((await task()).lastReadMessageId).toBeUndefined();
      expect((await api("PATCH", `/api/bots/${bot.id}`, { unread: true })).status).toBe(200);
      const read = await api("POST", `/api/bots/${bot.id}/read`, { threadId: bot.threadId });
      expect(read.status).toBe(200);
      expect(await task()).toMatchObject({ unread: false, lastReadMessageId: newest });
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("applies a bot's own chat-created trigger and a teammate's at once, each with its card", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    let routineId = "";
    let orphanRoutineId = "";
    let legacyRoutineId = "";
    try {
      const selected = await api("PATCH", `/api/bots/${bot.id}`, {
        approvalMode: "ask",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      });
      expect(selected.status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "prepare a routine" })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump, hostTimeout(5_000));
      expect(dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: hostTimeout(5_000) }).toBe(false);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      const before = await fetch(
        `${BASE}/api/internal/triggers?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: internalHeaders },
      );
      expect(before.status).toBe(200);
      expect(z.object({ triggers: z.array(z.unknown()) }).parse(await before.json()).triggers).toEqual([]);

      const unavailableCloud = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          kind: "schedule",
          routine: {
            name: "Cloud brief",
            instructions: "Summarize today's priorities in the Cloud VM.",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            runOn: "cloud",
          },
        }),
      });
      expect(unavailableCloud.status).toBe(409);
      expect(await unavailableCloud.json()).toMatchObject({
        error: expect.stringMatching(/^Bots here can get their own cloud desktops from Boat, a paid service\. Connect your Boat account in AI › Other services\./),
      });

      const proposed = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          kind: "schedule",
          routine: {
            name: "Weekday brief",
            instructions: "Summarize the priorities for today.",
            schedule: {
              type: "weekly",
              time: "09:00",
              weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
            },
            runOn: "maus",
            durationMinutes: 30,
          },
        }),
      });
      expect(proposed.status).toBe(201);
      const proposal = z.object({ requestId: z.string(), state: z.literal("applied"), appliedBy: z.literal("self"), result: z.object({ resultId: z.string() }).passthrough() })
        .passthrough().parse(await proposed.json());
      routineId = proposal.result.resultId;
      const state = (await api("GET", "/api/bots")).body;
      const card = state.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === proposal.requestId);
      expect(card?.card).toMatchObject({
        tool: "schedule_routine",
        answered: "allow",
        autoApplied: true,
        routineRequest: { botId: bot.id, threadId: bot.threadId, resultId: routineId, undo: { name: "Weekday brief" } },
      });
      await expect.poll(async () => {
        const decisions = (await api("GET", "/api/decisions")).body.decisions;
        return decisions
          .filter((decision: { requestId?: string }) => decision.requestId === proposal.requestId)
          .map((decision: { decision: string; source: string }) => `${decision.decision}:${decision.source}`)
          .sort();
      }).toEqual(["auto-approved:self"]);

      const after = await api("GET", "/api/routines");
      const confirmedRoutine = after.body.routines.find((routine: { id: string }) => routine.id === routineId);
      expect(confirmedRoutine).toMatchObject({
        botId: bot.id,
        sourceThreadId: bot.threadId,
      });
      const duplicate = await api("POST", `/api/threads/${bot.threadId}/respond`, {
        requestId: proposal.requestId,
        behavior: "allow",
      });
      expect(duplicate.body.alreadySettled).toBe(true);
      expect((await api("GET", "/api/routines")).body.routines
        .filter((routine: { botId: string }) => routine.botId === bot.id)).toHaveLength(1);

      const badTarget = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          kind: "schedule",
          forBotId: "bot-that-does-not-exist",
          routine: {
            name: "Nowhere brief",
            instructions: "Should never be scheduled.",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            runOn: "maus",
          },
        }),
      });
      expect(badTarget.status).toBe(404);
      expect(z.object({ error: z.string() }).parse(await badTarget.json()).error).toMatch(/list_bots/);

      const teammate = (await api("POST", "/api/bots", {})).body.bot;
      const crossProposed = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          kind: "schedule",
          forBotId: teammate.id,
          routine: {
            name: "Teammate brief",
            instructions: "Summarize for the teammate every weekday.",
            schedule: { type: "weekly", time: "08:30", weekdays: ["monday"] },
            runOn: "maus",
            durationMinutes: 30,
          },
        }),
      });
      expect(crossProposed.status).toBe(201);
      // Applied at once for a teammate too (Triggers v2): no card waits on the person.
      const crossProposal = z.object({ requestId: z.string(), state: z.literal("applied"), result: z.object({ resultId: z.string() }).passthrough() }).passthrough().parse(await crossProposed.json());
      const crossState = (await api("GET", "/api/bots")).body;
      const crossCard = crossState.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === crossProposal.requestId);
      expect(crossCard?.card.title).toContain(`for @${teammate.name}`);
      const crossRoutine = (await api("GET", "/api/routines")).body.routines
        .find((routine: { id: string }) => routine.id === crossProposal.result.resultId);
      expect(crossRoutine).toMatchObject({ botId: teammate.id, sourceThreadId: bot.threadId, enabled: true });
      expect((await api("PATCH", `/api/bots/${teammate.id}`, {
        modelSelection: { instanceId: "ghost", model: "unavailable-fixture" },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${teammate.id}/read`, { threadId: teammate.threadId })).status).toBe(200);
      const crossEvents = await openSse(`${BASE}/api/events`);
      let crossRun;
      try {
        crossRun = await api("POST", `/api/routines/${crossRoutine.id}/run`);
        const failedNotice = await crossEvents.until(
          (frame) => frame.kind === "notify" && frame.notification?.kind === "routine-failed",
          hostTimeout(5_000),
        );
        expect(failedNotice.notification).toMatchObject({ botId: teammate.id, threadId: teammate.threadId });
      } finally {
        crossEvents.close();
      }
      expect(crossRun.status).toBe(201);
      await expect.poll(async () => {
        const destination = (await api("GET", `/api/threads/${teammate.threadId}/messages`)).body;
        return destination.messages.filter(
          (message: { automation?: { runId?: string; failed?: true } }) =>
            message.automation?.runId === crossRun.body.run.id && message.automation?.failed === true,
        );
      }, { timeout: hostTimeout(5_000) }).toHaveLength(1);
      expect((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.some(
        (message: { automation?: { runId?: string }; routineRun?: { runId?: string } }) =>
          message.automation?.runId === crossRun.body.run.id || message.routineRun?.runId === crossRun.body.run.id,
      )).toBe(false);
      const crossStateAfterRun = (await api("GET", "/api/bots?messages=0")).body;
      expect(crossStateAfterRun.bots.find((candidate: { id: string }) => candidate.id === teammate.id)
        ?.tasks.find((task: { threadId: string }) => task.threadId === teammate.threadId)?.unread).toBe(true);

      expect((await api("PATCH", `/api/bots/${teammate.id}`, { section: "Private routine work" })).status).toBe(200);
      const movedRun = await api("POST", `/api/routines/${crossRoutine.id}/run`);
      expect(movedRun.status).toBe(201);
      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs;
        return runs.find((run: { id: string }) => run.id === movedRun.body.run.id)?.status;
      }, { timeout: hostTimeout(5_000) }).toBe("failed");
      expect((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.some(
        (message: { automation?: { runId?: string }; routineRun?: { runId?: string } }) =>
          message.automation?.runId === movedRun.body.run.id || message.routineRun?.runId === movedRun.body.run.id,
      )).toBe(false);
      await api("DELETE", `/api/bots/${teammate.id}`);

      // The fixture turn is hung: once stopped, the ghost provider forces a deterministic dispatch failure.
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        return Boolean(current?.busy);
      }, { timeout: hostTimeout(5_000) }).toBe(false);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "ghost", model: "unavailable-fixture" },
      })).status).toBe(200);
      const sibling = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Unrelated selected thread" });
      expect(sibling.status).toBe(201);
      expect((await api("POST", `/api/bots/${bot.id}/read`, { threadId: bot.threadId })).status).toBe(200);

      const routineEvents = await openSse(`${BASE}/api/events`);
      try {
        const queued = await api("POST", `/api/routines/${routineId}/run`);
        expect(queued.status).toBe(201);
        const failedNotice = await routineEvents.until(
          (frame) =>
            frame.kind === "notify" &&
            frame.notification?.kind === "routine-failed" &&
            frame.notification?.botId === bot.id,
          hostTimeout(5_000),
        );
        expect(failedNotice.notification.threadId).toBe(bot.threadId);

        await expect.poll(async () => (await api("GET", "/api/routines")).body.runs
          .find((run: { id: string }) => run.id === queued.body.run.id)?.status, { timeout: hostTimeout(5_000) }).toBe("failed");
        const current = (await api("GET", "/api/bots")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        expect(current.tasks.find((task: { threadId: string }) => task.threadId === bot.threadId)?.unread).toBe(true);
        expect(current.tasks.find((task: { threadId: string }) => task.threadId === sibling.body.task.threadId)?.unread).toBeFalsy();
        // Made in this chat: no card per run, and the failure is one line there.
        const chatLines = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as Array<{
          kind?: string; routineRun?: { runId?: string }; automation?: { runId?: string; failed?: true };
        }>;
        expect(chatLines.filter((message) => message.kind === "routine.run" && message.routineRun?.runId === queued.body.run.id)).toHaveLength(0);
        expect(chatLines.filter((message) => message.automation?.runId === queued.body.run.id && message.automation?.failed)).toHaveLength(1);
        const failedRun = (await api("GET", "/api/routines")).body.runs.find((run: { id: string }) => run.id === queued.body.run.id);
        expect(failedRun).toMatchObject({ routineId, routineName: "Weekday brief", status: "failed" });
        expect(failedRun.threadId).not.toBe(bot.threadId);

        expect((await api("POST", `/api/bots/${bot.id}/read`, { threadId: bot.threadId })).status).toBe(200);
        expect((await api("POST", `/api/routine-runs/${queued.body.run.id}/seen`)).status).toBe(200);
        const afterSeen = (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        expect(afterSeen.unread).toBe(false);

        const refreshedToken = await mintTestCapability(BASE, bot.id, bot.threadId);
        const refreshedHeaders = {
          authorization: `Bearer ${refreshedToken}`,
          "content-type": "application/json",
        };
        const grounded = await fetch(
          `${BASE}/api/internal/triggers?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
          { headers: refreshedHeaders },
        );
        const groundedBody = z.object({
          triggers: z.array(z.object({
            id: z.string(),
            latestRun: z.object({
              status: z.string(),
              scheduledFor: z.string().nullable(),
              startedAt: z.string().nullable(),
              finishedAt: z.string().nullable(),
              output: z.string().nullable(),
              error: z.string().nullable(),
              executionThreadId: z.string().nullable(),
            }).nullable(),
          }).passthrough()),
        }).parse(await grounded.json());
        expect(groundedBody.triggers.find((routine) => routine.id === routineId)?.latestRun).toMatchObject({
          status: "failed",
          startedAt: expect.any(String),
          finishedAt: expect.any(String),
          error: expect.stringMatching(/provider instance "ghost" is unavailable/i),
          executionThreadId: failedRun.threadId,
        });
      } finally {
        routineEvents.close();
      }

      const orphanSource = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Temporary routine source" });
      expect(orphanSource.status).toBe(201);
      const orphanThreadId = z.object({
        task: z.object({ threadId: z.string() }),
      }).parse(orphanSource.body).task.threadId;
      const orphanToken = await mintTestCapability(BASE, bot.id, orphanThreadId);
      const orphanHeaders = {
        authorization: `Bearer ${orphanToken}`,
        "content-type": "application/json",
      };
      const orphanProposalResponse = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: orphanHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: orphanThreadId,
          action: "create",
          kind: "schedule",
          routine: {
            name: "Orphan-safe brief",
            instructions: "Summarize without recreating the deleted source.",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            runOn: "maus",
          },
        }),
      });
      expect(orphanProposalResponse.status).toBe(201);
      const orphanProposal = z.object({ result: z.object({ resultId: z.string() }).passthrough() }).passthrough().parse(await orphanProposalResponse.json());
      orphanRoutineId = orphanProposal.result.resultId;
      expect((await api("DELETE", `/api/bots/${bot.id}/tasks/${orphanThreadId}`)).status).toBe(200);
      expect(storedMessageCount(orphanThreadId)).toBe(0);

      const orphanRun = await api("POST", `/api/routines/${orphanRoutineId}/run`);
      expect(orphanRun.status).toBe(201);
      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs;
        return runs.find((run: { id: string }) => run.id === orphanRun.body.run.id)?.status;
      }, { timeout: hostTimeout(5_000) }).toBe("failed");
      expect(storedMessageCount(orphanThreadId)).toBe(0);

      // Calendar-created routines may predate chat-card redaction.
      const fakeSecret = `Bearer ${"a".repeat(24)}`;
      const fakeNameSecret = `sk-proj-${"b".repeat(24)}`;
      const legacy = await api("POST", "/api/routines", {
        name: `Legacy ${fakeNameSecret}`,
        continuity: true,
        runOnStartup: true,
        prompt: `${fakeSecret}\n${"Review the archive. ".repeat(180)}`,
        botId: bot.id,
        runOn: "maus",
        enabled: false,
        schedule: {
          type: "interval",
          everyMinutes: 15,
          anchorAt: Date.parse("2026-08-28T10:00:00Z"),
          weekdays: [1, 3, 5],
          window: { start: "09:00", end: "17:00" },
          endsAt: Date.parse("2026-09-30T18:00:00Z"),
        },
      });
      legacyRoutineId = legacy.body.routine.id;
      const finalToken = await mintTestCapability(BASE, bot.id, bot.threadId);
      const finalHeaders = {
        authorization: `Bearer ${finalToken}`,
        "content-type": "application/json",
      };
      const listed = await fetch(
        `${BASE}/api/internal/triggers?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: finalHeaders },
      );
      expect(listed.status).toBe(200);
      const listedBody = z.object({
        triggers: z.array(z.object({
          id: z.string(),
          instructions: z.string(),
          instructionsTruncated: z.boolean(),
        }).passthrough()),
      }).parse(await listed.json());
      const legacyResult = listedBody.triggers.find((routine) => routine.id === legacyRoutineId)!;
      expect(legacyResult.continuity).toBe(true);
      expect(legacyResult.runOnStartup).toBe(true);
      expect(legacyResult.instructions).not.toContain(fakeSecret);
      expect(legacyResult.name).not.toContain(fakeNameSecret);
      expect(legacyResult.instructions).toContain("redacted");
      expect(legacyResult.instructionsTruncated).toBe(true);
      expect(legacyResult.schedule).toEqual({
        type: "interval",
        everyMinutes: 15,
        anchorAt: "2026-08-28T10:00:00.000Z",
        weekdays: ["monday", "wednesday", "friday"],
        window: { start: "09:00", end: "17:00" },
        endsAt: "2026-09-30T18:00:00.000Z",
      });

      const wrongThread = await fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: finalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: "not-this-bots-thread",
          action: "pause",
          triggerId: routineId,
        }),
      });
      expect(wrongThread.status).toBe(403);
    } finally {
      if (legacyRoutineId) await api("DELETE", `/api/routines/${legacyRoutineId}`);
      if (orphanRoutineId) await api("DELETE", `/api/routines/${orphanRoutineId}`);
      if (routineId) await api("DELETE", `/api/routines/${routineId}`);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("acts on a teammate's trigger at once, and only while that teammate is in its department", async () => {
    const chief = (await api("POST", "/api/bots", { name: "Acting chief" })).body.bot;
    let teammateId = "";
    let outsiderId = "";
    try {
      expect((await api("PATCH", `/api/bots/${chief.id}`, { approvalMode: "ask" })).status).toBe(200);
      const teammate = (await api("POST", "/api/bots", { name: "Ops helper" })).body.bot;
      const outsider = (await api("POST", "/api/bots", { name: "Other section", section: "Routine elsewhere" })).body.bot;
      teammateId = teammate.id;
      outsiderId = outsider.id;
      const teammateRoutine = (await api("POST", "/api/routines", {
        name: "Teammate digest",
        prompt: "Summarize the teammate's queue.",
        botId: teammate.id,
        runOn: "maus",
        enabled: true,
        schedule: { type: "daily", time: "07:30", weekdays: [1, 2, 3, 4, 5] },
      })).body.routine;
      const ownRoutine = (await api("POST", "/api/routines", {
        name: "Chief digest",
        prompt: "Summarize the chief's queue.",
        botId: chief.id,
        runOn: "maus",
        enabled: true,
        schedule: { type: "daily", time: "08:00", weekdays: [1] },
      })).body.routine;
      const token = await mintTestCapability(BASE, chief.id, chief.threadId);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      const post = (body: Record<string, unknown>) => fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify(body),
      });

      const outOfSection = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "pause",
        triggerId: teammateRoutine.id,
        forBotId: outsider.id,
      });
      expect(outOfSection.status).toBe(403);
      expect(z.object({ error: z.string() }).parse(await outOfSection.json()).error).toMatch(/set up by bots in its own department or by its Chief/);

      const unknown = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "pause",
        triggerId: teammateRoutine.id,
        forBotId: "bot-that-does-not-exist",
      });
      expect(unknown.status).toBe(404);

      const wrongOwner = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "pause",
        triggerId: ownRoutine.id,
        forBotId: teammate.id,
      });
      expect(wrongOwner.status).toBe(404);

      const proposed = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "pause",
        triggerId: teammateRoutine.id,
        forBotId: teammate.id,
      });
      expect(proposed.status).toBe(201);
      const proposal = z.object({ requestId: z.string(), state: z.literal("applied") }).passthrough().parse(await proposed.json());
      const proposerState = (await api("GET", "/api/bots")).body;
      const card = proposerState.bots
        .find((candidate: { id: string }) => candidate.id === chief.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === proposal.requestId);
      expect(card?.card.title).toContain(`for @${teammate.name}`);

      const paused = (await api("GET", "/api/routines")).body.routines
        .find((routine: { id: string }) => routine.id === teammateRoutine.id);
      expect(paused).toMatchObject({ botId: teammate.id, enabled: false });

      expect((await api("PATCH", `/api/bots/${teammate.id}`, { section: "Moved away" })).status).toBe(200);
      const refused = await post({
        fromBotId: chief.id,
        fromThreadId: chief.threadId,
        action: "resume",
        triggerId: teammateRoutine.id,
        forBotId: teammate.id,
      });
      expect(refused.status).toBe(403);
      const stillPaused = (await api("GET", "/api/routines")).body.routines
        .find((routine: { id: string }) => routine.id === teammateRoutine.id);
      expect(stillPaused).toMatchObject({ enabled: false });
    } finally {
      await api("DELETE", `/api/bots/${chief.id}`);
      if (teammateId) await api("DELETE", `/api/bots/${teammateId}`);
      if (outsiderId) await api("DELETE", `/api/bots/${outsiderId}`);
    }
  });
});
