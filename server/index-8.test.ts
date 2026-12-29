// Part 8 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSse } from "./testing/sse.ts";
import { STARTER_COLORS } from "./bot-look.ts";
import { DEFAULT_MASCOT_BODY } from "../shared/mascot-bodies.ts";
import { BASE, api, boatRouteCalls, drainSharedServer, fakeClaudeDump, fx, home, managedBoatNameForFixture, readJsonFileWhenReady, setupAnswersDump, setupAnswersFile, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("refuses to interrupt a conversation after its active task changed", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Exact stop", memberIds: [bot.id] })).body.group;
    try {
      const wrongBot = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: "old-task" });
      expect(wrongBot.status).toBe(409);
      const wrongRoom = await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: "old-task" });
      expect(wrongRoom.status).toBe(409);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      for (const route of [`/api/bots/${bot.id}/interrupt`, `/api/groups/${room.id}/interrupt`]) {
        const compatibleNull = await fetch(`${BASE}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "null",
        });
        expect(compatibleNull.status).toBe(200);
        const rejectedArray = await fetch(`${BASE}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "[]",
        });
        expect(rejectedArray.status).toBe(400);
      }
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("pins sends to the expected task and offers compact switch responses", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Pinned sends", memberIds: [bot.id] })).body.group;
    try {
      const wrongBot = await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "Do not reroute me",
        threadId: "old-task",
      });
      expect(wrongBot.status).toBe(409);
      expect(wrongBot.body.error).toMatch(/switched tasks/i);

      const wrongRoom = await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Do not reroute me",
        threadId: "old-task",
      });
      expect(wrongRoom.status).toBe(409);
      expect(wrongRoom.body.error).toMatch(/switched tasks/i);

      const botOriginal = bot.threadId;
      const botTask = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second" });
      expect(botTask.status).toBe(201);
      const compactBot = await api("POST", `/api/bots/${bot.id}/tasks/${botOriginal}?messages=0`, {});
      expect(compactBot.status).toBe(200);
      expect(compactBot.body.bot.threadId).toBe(botOriginal);
      expect(compactBot.body.bot.tasks).toHaveLength(2);
      expect(compactBot.body.bot).not.toHaveProperty("messages");
      expect(compactBot.body.bot).not.toHaveProperty("activeLeafId");

      const roomOriginal = room.threadId;
      const roomTask = await api("POST", `/api/groups/${room.id}/tasks`, { title: "Second" });
      expect(roomTask.status).toBe(201);
      const compactRoom = await api("POST", `/api/groups/${room.id}/tasks/${roomOriginal}?messages=0`, {});
      expect(compactRoom.status).toBe(200);
      expect(compactRoom.body.group.threadId).toBe(roomOriginal);
      expect(compactRoom.body.group.tasks).toHaveLength(2);
      expect(compactRoom.body.group).not.toHaveProperty("messages");
      expect(compactRoom.body.group).not.toHaveProperty("activeLeafId");
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {});
      await api("DELETE", `/api/groups/${room.id}`);
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("leaves a bot with no effort level untouched", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    expect(bot.modelSelection.effort).toBeUndefined();

    const renamed = await api("PATCH", `/api/bots/${bot.id}`, { name: "Plain" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.bot.modelSelection.effort).toBeUndefined();
  });

  // This fixture's one unknown driver never resolves: these cover pass-through and replace semantics, not a live engine's list.
  it("round-trips an effort level and clears it when the key is dropped", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const selection = { instanceId: "ghost", model: "ghost-1" };

    const set = await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { ...selection, effort: "high" },
    });
    expect(set.status).toBe(200);
    expect(set.body.bot.modelSelection.effort).toBe("high");

    const reread = (await api("GET", "/api/bots")).body.bots.find((b: { id: string }) => b.id === bot.id);
    expect(reread.modelSelection.effort).toBe("high");

    // The panel's Default button spreads effort: undefined, which JSON.stringify drops from the request.
    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: selection });
    expect(cleared.status).toBe(200);

    const after = (await api("GET", "/api/bots")).body.bots.find((b: { id: string }) => b.id === bot.id);
    expect(after.modelSelection).toEqual(selection);
    expect(after.modelSelection.effort).toBeUndefined();
  });

  it("preserves an opaque variant separately from effort and rejects ambiguous or malformed selections", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const selection = { instanceId: "ghost", model: "ghost-1" };
    for (const variant of ["minimal", "none", "default", "custom-variant"]) {
      const set = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { ...selection, variant } });
      expect(set.status).toBe(200);
      expect(set.body.bot.modelSelection).toEqual({ ...selection, variant });
    }
    for (const variant of ["", " low", "a\nb", 42, null]) {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { ...selection, variant } })).status).toBe(400);
    }
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { ...selection, variant: "low", effort: "high" } })).status).toBe(400);
    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: selection });
    expect(cleared.status).toBe(200);
    expect(cleared.body.bot.modelSelection).toEqual(selection);
  });

  it("grants Auto on this computer only through the warning acknowledgement", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true })).body.bot.autoApprove).toBe(
      true,
    );

    const blind = await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" });
    expect(blind.status).toBe(400);
    const oneShot = await api("PATCH", `/api/bots/${bot.id}`, { computer: "local", autoApprove: true });
    expect(oneShot.status).toBe(400);
    const after = (await api("GET", "/api/bots")).body.bots.find((b: { id: string }) => b.id === bot.id);
    expect(after.computer).not.toBe("local");

    const local = await api("PATCH", `/api/bots/${bot.id}`, { computer: "local", acknowledgeLocalAuto: true });
    expect(local.status).toBe(200);
    expect(local.body.bot).toMatchObject({ computer: "local", autoApprove: true });
    expect(local.body.bot.acknowledgeLocalAuto).toBeUndefined();

    const enabled = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.bot.autoApprove).toBe(true);

    await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
    const autoBlind = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
    expect(autoBlind.status).toBe(400);
    const autoAcked = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, acknowledgeLocalAuto: true });
    expect(autoAcked.status).toBe(200);

    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off" });
    const back = await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" });
    expect(back.status).toBe(400);
    await api("DELETE", `/api/bots/${bot.id}`);
  });

  it("stores safe approval levels and Full over HTTP, and keeps Custom on the desktop", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "codex", model: "fixture-codex-model" },
    })).body.bot;
    try {
      for (const approvalMode of ["automatic", "unsafe", true, null]) {
        const invalid = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode });
        expect(invalid.status, String(approvalMode)).toBe(400);
      }

      const auto = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "auto" });
      expect(auto.status).toBe(200);
      expect(auto.body.bot).toMatchObject({ approvalMode: "auto", autoApprove: true });
      const ask = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" });
      expect(ask.status).toBe(200);
      expect(ask.body.bot).toMatchObject({ approvalMode: "ask", autoApprove: false });

      const full = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full" });
      expect(full.status).toBe(200);
      expect(full.body.bot).toMatchObject({ approvalMode: "full", autoApprove: false });
      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);

      for (const body of [{ approvalMode: "custom" }, { approvalMode: "custom", acknowledgeFullAccess: true }]) {
        const rejected = await api("PATCH", `/api/bots/${bot.id}`, body);
        expect(rejected.status, JSON.stringify(body)).toBe(403);
        expect(rejected.body.error).toMatch(/desktop app/i);
      }
      const thread = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { approvalMode: "custom" });
      expect(thread.status).toBe(403);
      expect(thread.body.error).toMatch(/Custom access requires trusted desktop confirmation/);

      const stored = (await api("GET", "/api/bots")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(stored).toMatchObject({ approvalMode: "ask", autoApprove: false });
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("applies Full access over HTTP at once, and the bot's next turns run at Full", async () => {
    const created: string[] = [];
    const permissionModeOf = async (botId: string, threadId: string) => {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botId}/messages`, { text: "check the level", threadId })).status).toBe(202);
      // The first turn on a fresh engine waits on its CLI probes.
      const { argv } = await readJsonFileWhenReady<{ argv: string[] }>(fakeClaudeDump, 15_000);
      expect((await api("POST", `/api/bots/${botId}/interrupt`, { threadId })).status).toBe(200);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((entry: { id: string }) => entry.id === botId)?.tasks
        .find((task: { threadId: string }) => task.threadId === threadId)?.busy, { timeout: 5_000 }).toBe(false);
      return argv[argv.indexOf("--permission-mode") + 1];
    };
    const threadMode = (bot: { tasks: Array<{ threadId: string; approvalMode?: string }> }, threadId: string) =>
      bot.tasks.find((task) => task.threadId === threadId)?.approvalMode;
    try {
      const bot = (await api("POST", "/api/bots", {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).body.bot;
      created.push(bot.id);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);
      const older = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Older Ask thread" })).body.task;
      expect(older.approvalMode).toBe("ask");

      const full = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full" });
      expect(full.status).toBe(200);
      expect(full.body.bot).toMatchObject({ approvalMode: "full", autoApprove: false });
      expect(threadMode(full.body.bot, bot.threadId) ?? full.body.bot.approvalMode).toBe("full");
      expect(threadMode(full.body.bot, older.threadId)).toBe("ask");
      expect(await permissionModeOf(bot.id, bot.threadId)).toBe("bypassPermissions");
      expect(await permissionModeOf(bot.id, older.threadId)).toBe("default");

      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full", applyToAllThreads: "yes" })).status).toBe(400);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { applyToAllThreads: true })).status).toBe(400);
      const everywhere = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full", applyToAllThreads: true });
      expect(everywhere.status).toBe(200);
      expect(everywhere.body.bot.tasks.map((task: { approvalMode?: string }) => task.approvalMode)).toEqual(["full", "full"]);
      expect(await permissionModeOf(bot.id, older.threadId)).toBe("bypassPermissions");

      expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${older.threadId}`, { approvalMode: "ask" })).status).toBe(200);
      const thread = await api("PATCH", `/api/bots/${bot.id}/tasks/${older.threadId}`, { approvalMode: "full" });
      expect(thread.status).toBe(200);
      expect(thread.body.task).toMatchObject({ approvalMode: "full", autoApprove: false });
      expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${older.threadId}`, { approvalMode: "ask" })).status).toBe(200);
      const refreshed = await api("PATCH", `/api/bots/${bot.id}/tasks/${older.threadId}`, { refreshPermissions: true });
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.task).toMatchObject({ approvalMode: "full" });

      const custom = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "custom" });
      expect(custom.status).toBe(400);
      expect(custom.body.error).toMatch(/does not support/i);

      const born = await api("POST", "/api/bots", {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, settings: { approvalMode: "full" },
      });
      expect(born.status).toBe(201);
      created.push(born.body.bot.id);
      expect(born.body.bot).toMatchObject({ approvalMode: "full", autoApprove: false });
      expect(await permissionModeOf(born.body.bot.id, born.body.bot.threadId)).toBe("bypassPermissions");
      const customBirth = await api("POST", "/api/bots", {
        modelSelection: { instanceId: "codex", model: "fixture-codex-model" }, settings: { approvalMode: "custom" },
      });
      expect(customBirth.status).toBe(403);
    } finally {
      for (const id of created) await api("DELETE", `/api/bots/${id}`);
    }
  }, 60_000);

  it("sets a team-wide level on every thread, New-thread threads included, the same way for every level", async () => {
    const permissionModeOf = async (botId: string, threadId: string) => {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botId}/messages`, { text: "check the level", threadId })).status).toBe(202);
      const { argv } = await readJsonFileWhenReady<{ argv: string[] }>(fakeClaudeDump, 15_000);
      expect((await api("POST", `/api/bots/${botId}/interrupt`, { threadId })).status).toBe(200);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((entry: { id: string }) => entry.id === botId)?.tasks
        .find((task: { threadId: string }) => task.threadId === threadId)?.busy, { timeout: 5_000 }).toBe(false);
      return argv[argv.indexOf("--permission-mode") + 1];
    };
    type WireBot = { approvalMode?: string; tasks: Array<{ threadId: string; approvalMode?: string }> };
    const bot = (await api("POST", "/api/bots", { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot;
    const opened: string[] = [];
    const levels = (saved: WireBot) => [bot.threadId, ...opened].map((threadId) =>
      saved.tasks.find((task) => task.threadId === threadId)?.approvalMode ?? saved.approvalMode);
    try {
      for (const title of ["New thread one", "New thread two"]) {
        const task = (await api("POST", `/api/bots/${bot.id}/tasks`, { title })).body.task;
        expect(task.approvalMode).toBe("full");
        opened.push(task.threadId);
      }
      const panel = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "auto" });
      expect(panel.status).toBe(200);
      expect(levels(panel.body.bot)).toEqual(["auto", "full", "full"]);

      expect((await api("PATCH", `/api/bots/${bot.id}`, { applyToAllThreads: true })).status).toBe(400);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "auto", applyToAllThreads: "yes" })).status).toBe(400);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { alwaysAllow: ["Read"] })).status).toBe(200);
      for (const mode of ["auto", "edits", "ask", "full"] as const) {
        const team = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: mode, applyToAllThreads: true });
        expect(team.status, mode).toBe(200);
        expect(team.body.bot, mode).toMatchObject({ approvalMode: mode, autoApprove: mode === "auto" });
        expect(levels(team.body.bot), mode).toEqual([mode, mode, mode]);
        expect(team.body.bot.alwaysAllow, `${mode}: saved grants stay at every level, unused at Full access`).toEqual(["Read"]);
        const saved = (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id);
        expect(levels(saved), mode).toEqual([mode, mode, mode]);
        if (mode === "auto") expect(await permissionModeOf(bot.id, opened[0]!)).toBe("auto");
      }
      expect(await permissionModeOf(bot.id, opened[1]!)).toBe("bypassPermissions");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 60_000);

  it("asks for the local-computer warning when a team-wide Auto reaches a thread not on Auto yet", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const opened = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "New thread" })).body.task;
      expect(opened.approvalMode).toBe("full");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "local", approvalMode: "auto", acknowledgeLocalAuto: true })).status).toBe(200);
      const blind = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "auto", applyToAllThreads: true });
      expect(blind.status).toBe(400);
      expect(blind.body.error).toMatch(/acknowledgeLocalAuto/);
      const confirmed = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "auto", applyToAllThreads: true, acknowledgeLocalAuto: true });
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.bot.tasks.every((task: { approvalMode?: string }) => (task.approvalMode ?? "auto") === "auto")).toBe(true);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "auto", applyToAllThreads: true })).status).toBe(200);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("moves a team's following threads to a new bot model and leaves each thread's own model, on screen or not", async () => {
    const claude = (model: string) => ({ instanceId: "claude", model });
    type WireBot = { modelSelection: { model: string }; tasks: Array<{ threadId: string; modelSelection: { model: string }; followsBotModel: boolean }> };
    const thread = (bot: WireBot, threadId: string) => {
      const task = bot.tasks.find((candidate) => candidate.threadId === threadId)!;
      return { model: task.modelSelection.model, follows: task.followsBotModel };
    };
    const bot = (await api("POST", "/api/bots", { modelSelection: claude("team-start") })).body.bot;
    try {
      const own = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Own model, not on screen" })).body.task;
      const onScreen = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Own model, on screen" })).body.task;
      const follower = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Follows the bot" })).body.task;
      for (const picked of [own, onScreen]) {
        expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${picked.threadId}`, { modelSelection: claude("thread-pick") })).status).toBe(200);
      }
      expect((await api("POST", `/api/bots/${bot.id}/tasks/${onScreen.threadId}?messages=0`)).body.bot.threadId).toBe(onScreen.threadId);

      expect((await api("PATCH", `/api/bots/${bot.id}`, { keepThreadModels: true })).status).toBe(400);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: claude("team-pick"), keepThreadModels: "yes" })).status).toBe(400);
      for (const model of ["team-pick", "team-start"]) {
        const team = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: claude(model), keepThreadModels: true });
        expect(team.status, model).toBe(200);
        expect(team.body.bot.modelSelection.model).toBe(model);
        expect(thread(team.body.bot, onScreen.threadId), model).toEqual({ model: "thread-pick", follows: false });
        expect(thread(team.body.bot, own.threadId), model).toEqual({ model: "thread-pick", follows: false });
        expect(thread(team.body.bot, follower.threadId), model).toEqual({ model, follows: true });
        expect(thread(team.body.bot, bot.threadId), model).toEqual({ model, follows: true });
      }
      const panel = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: claude("panel-pick") });
      expect(panel.status).toBe(200);
      expect(thread(panel.body.bot, onScreen.threadId)).toEqual({ model: "panel-pick", follows: true });
      expect(thread(panel.body.bot, own.threadId)).toEqual({ model: "thread-pick", follows: false });
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("pins provider approval support at the thread settings gate", async () => {
    const codex = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "codex", model: "fixture-codex-model" },
    })).body.bot;
    try {
      // Codex has no auto-accept-edits mode, so the thread-level PATCH must refuse Edits before any store write.
      const refused = await api("PATCH", `/api/bots/${codex.id}/tasks/${codex.threadId}`, { approvalMode: "edits" });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatch(/This provider does not support the selected approval level/);
    } finally {
      await api("DELETE", `/api/bots/${codex.id}`);
    }
    const claude = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "fixture-claude-model" },
    })).body.bot;
    try {
      // Claude's engine implements acceptEdits, so the same PATCH applies.
      const applied = await api("PATCH", `/api/bots/${claude.id}/tasks/${claude.threadId}`, { approvalMode: "edits" });
      expect(applied.status).toBe(200);
      expect(applied.body.task).toMatchObject({ approvalMode: "edits", autoApprove: false });
    } finally {
      await api("DELETE", `/api/bots/${claude.id}`);
    }
  });

  it("maps legacy autoApprove PATCHes to safe Auto or Ask", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const auto = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
    expect(auto.status).toBe(200);
    expect(auto.body.bot).toMatchObject({ approvalMode: "auto", autoApprove: true });

    const ask = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
    expect(ask.status).toBe(200);
    expect(ask.body.bot).toMatchObject({ approvalMode: "ask", autoApprove: false });
    await api("DELETE", `/api/bots/${bot.id}`);
  });

  it("saves an approval-level change while a bot is working", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: claude.instanceId, model: claude.models.default },
      approvalMode: "ask",
    })).body.bot;
    try {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "keep working" })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(true);

      const changed = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "auto" });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      const stored = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(stored.busy).toBe(true);
      expect(stored.approvalMode).toBe("auto");
      expect(stored.autoApprove).toBe(true);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBeFalsy();
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("offers an idempotent stop boundary for active local turns", async () => {
    const unsupported = await api("POST", "/api/local-computer/interrupt");
    expect(unsupported).toEqual({
      status: 415,
      body: { error: "content-type must be application/json" },
    });
    const stopped = await api("POST", "/api/local-computer/interrupt", {});
    expect(stopped).toEqual({ status: 200, body: { ok: true } });
  });

  it("a new bot opens with one greeting and no quiz card", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Fresh" })).body.bot;
    try {
      expect(bot.messages).toHaveLength(1);
      expect(bot.messages[0]).toMatchObject({ role: "bot", kind: "text" });
      expect(bot.messages[0].text).toBe("Hi, I'm Fresh. What would you like me to do?");
      expect(bot.messages.some((m: { kind: string }) => m.kind === "options")).toBe(false);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("a new bot greets its person by first name and is announced in its chosen look, or a fresh one, from the first frame", async () => {
    const before = (await api("GET", "/api/config")).body.profile?.name ?? "";
    expect((await api("PUT", "/api/config", { profile: { name: "Milind Soni" } })).status).toBe(200);
    const stream = await openSse(`${BASE}/api/events`);
    let id = "";
    try {
      await stream.until((frame) => frame.kind === "hello");
      const bot = (await api("POST", "/api/bots", { name: "Scout", useDefaults: false, settings: { color: "purple", mascotBody: "star" } })).body.bot;
      id = bot.id;
      expect(bot.messages[0].text).toBe("Hi Milind, I'm Scout. What would you like me to do?");
      const announced = await stream.until((frame) => frame.kind === "bot" && frame.bot?.id === id);
      expect(announced.bot).toMatchObject({ color: "purple", mascotBody: "star" });
      const plain = (await api("POST", "/api/bots", { name: "Wren", useDefaults: false })).body.bot;
      await api("DELETE", `/api/bots/${plain.id}`);
      const fresh = (await stream.until((frame) => frame.kind === "bot" && frame.bot?.id === plain.id)).bot;
      expect(fresh.mascotBody).toBe(DEFAULT_MASCOT_BODY);
      expect(STARTER_COLORS).toContain(fresh.color);
    } finally {
      stream.close();
      if (id) await api("DELETE", `/api/bots/${id}`);
      await api("PUT", "/api/config", { profile: { name: before } });
    }
  });

  it("writes a new bot's setup answers with its own engine on Haiku 5.5 without thinking, and keeps the fixed ones when that fails", async () => {
    const before = (await api("GET", "/api/config")).body.profile?.name ?? "";
    const answers = ["Sort my receipts", "Check my unpaid invoices", "Draft a payment reminder", "Find a missing expense", "Remind me of tax deadlines"];
    const ids: string[] = [];
    const greeting = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages[0];
    const create = async (name: string) => {
      const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
      expect(created.status).toBe(201);
      ids.push(created.body.bot.id);
      return created.body.bot;
    };
    expect((await api("PUT", "/api/config", { profile: { name: "Milind Soni" }, features: { smartSetupChoices: true } })).status).toBe(200);
    try {
      writeFileSync(setupAnswersFile, `${JSON.stringify(answers)}\n`);
      rmSync(setupAnswersDump, { force: true });
      const bot = await create("Bookkeeper");
      expect(bot.messages[0]).toMatchObject({ setupOffer: true, setupChoicesPending: true });
      await expect.poll(async () => (await greeting(bot.threadId)).setupChoicesPending ?? null, { timeout: 10_000 }).toBeNull();
      expect((await greeting(bot.threadId)).setupChoices).toEqual(answers);
      const seen = await readJsonFileWhenReady<{ argv: string[]; env: Record<string, string | undefined>; prompt: string }>(setupAnswersDump);
      expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("claude-haiku-5-5");
      expect(JSON.parse(seen.argv[seen.argv.indexOf("--settings") + 1]!)).toEqual({ alwaysThinkingEnabled: false, disableAllHooks: true });
      expect(seen.argv).not.toContain("--effort");
      expect(seen.env.MAX_THINKING_TOKENS).toBeUndefined();
      expect(seen.prompt).toContain("Bot name: Bookkeeper");
      expect(seen.prompt).not.toContain("Milind");
      const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const usage = await (await fetch(`${BASE}/api/usage.csv?from=${day(-1)}&to=${day(1)}`)).text();
      expect(usage.split("\n").some((line) => line.includes("Bookkeeper") && line.includes(",setup-suggestions-"))).toBe(true);

      rmSync(setupAnswersFile, { force: true });
      const other = await create("Gardener");
      expect(other.messages[0].setupChoicesPending).toBe(true);
      await expect.poll(async () => (await greeting(other.threadId)).setupChoicesPending ?? null, { timeout: 10_000 }).toBeNull();
      expect((await greeting(other.threadId)).setupChoices).toEqual(other.messages[0].setupChoices);
    } finally {
      rmSync(setupAnswersFile, { force: true });
      for (const id of ids) await api("DELETE", `/api/bots/${id}`);
      await api("PUT", "/api/config", { profile: { name: before }, features: { smartSetupChoices: false } });
    }
  });

  it("writes a new bot's setup answers again when it is renamed before anyone answers, and without the name for a picked one", async () => {
    const hiring = ["Screen my new candidates", "Draft a job post", "Schedule my interviews", "Find candidates on job sites", "Remind me to follow up"];
    const everyday = ["Find cheap flights", "Sort my inbox", "Check my calendar", "Draft a cover letter", "Remind me to pay bills"];
    const greeting = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages[0];
    const settled = async (threadId: string) => {
      await expect.poll(async () => { const line = await greeting(threadId); return line.setupChoicesPending ?? line.setupChoicesUpdating ?? null; }, { timeout: 10_000 }).toBeNull();
      return greeting(threadId);
    };
    const answer = (choices: string[]) => { writeFileSync(setupAnswersFile, `${JSON.stringify(choices)}\n`); rmSync(setupAnswersDump, { force: true }); };
    let id = "";
    expect((await api("PUT", "/api/config", { features: { smartSetupChoices: true } })).status).toBe(200);
    try {
      rmSync(setupAnswersFile, { force: true });
      const created = await api("POST", "/api/bots", { name: "Pepper", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
      expect(created.status).toBe(201);
      id = created.body.bot.id;
      const { threadId } = created.body.bot;
      const fixed = created.body.bot.messages[0].setupChoices;
      expect((await settled(threadId)).setupChoices).toEqual(fixed);

      answer(hiring);
      expect((await api("PATCH", `/api/bots/${id}`, { name: "Recruiter" })).status).toBe(200);
      expect((await greeting(threadId)).setupChoicesUpdating).toEqual(expect.any(Number));
      expect((await settled(threadId)).setupChoices).toEqual(hiring);
      expect((await readJsonFileWhenReady<{ prompt: string }>(setupAnswersDump)).prompt).toContain("Bot name: Recruiter");

      answer(everyday);
      expect((await api("PATCH", `/api/bots/${id}`, { name: "Pesto" })).status).toBe(200);
      const unnamed = await settled(threadId);
      const rewritten = existsSync(setupAnswersDump) ? await readJsonFileWhenReady<{ prompt: string }>(setupAnswersDump) : null;
      expect(unnamed.setupChoices).toEqual(rewritten ? everyday : fixed);
      expect(rewritten?.prompt ?? "").not.toContain("Bot name:");
    } finally {
      rmSync(setupAnswersFile, { force: true });
      if (id) await api("DELETE", `/api/bots/${id}`);
      await api("PUT", "/api/config", { features: { smartSetupChoices: false } });
    }
  });

  it("validates approval decisions and reports a request that is no longer open", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots[0];

    const invalid = await api("POST", `/api/bots/${bot.id}/respond`, {
      requestId: "gone",
      behavior: "approve-everything",
    });
    expect(invalid.status).toBe(400);

    const unavailable = await api("POST", `/api/bots/${bot.id}/respond`, {
      requestId: "gone",
      behavior: "allow",
    });
    expect(unavailable.status).toBe(200);
    expect(unavailable.body).toEqual({ ok: true, outcome: "unavailable" });

    const reread = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
    expect(reread.messages.at(-1).tool).toMatchObject({ ok: false });
    expect(reread.messages.at(-1).tool.name).toContain("request is no longer open");
  });

  it("answers a room approval whose turn is already over instead of stranding the room", async () => {
    // busyBotId lives in memory only, so a card that outlives its turn has no speaker; the room must stay answerable.
    const answered = await api("POST", "/api/threads/test-stranded-room-thread/respond", {
      requestId: "stranded-request",
      behavior: "allow",
    });
    expect(answered.status).toBe(200);
    expect(answered.body).toEqual({ ok: true, outcome: "unavailable" });

    const room = (await api("GET", "/api/bots")).body.groups.find(
      (group: { id: string }) => group.id === "test-stranded-room",
    );
    const card = room.messages.find((message: { id: string }) => message.id === "stranded-card").card;
    expect(card.dismissed).toBe(true);
    expect(card.answered).toBe("unavailable");

    const nothing = await api("POST", "/api/threads/test-pinned-room-thread/respond", {
      requestId: "never-existed",
      behavior: "allow",
    });
    expect(nothing.status).toBe(404);
  });

  it("closes cancelled approvals but preserves unanswered questions", async () => {
    const stopped = await api("POST", "/api/groups/test-cancel-room/interrupt");
    expect(stopped.status).toBe(200);

    const room = (await api("GET", "/api/bots")).body.groups.find(
      (group: { id: string }) => group.id === "test-cancel-room",
    );
    const card = room.messages.find((message: { id: string }) => message.id === "cancel-card").card;
    expect(card.dismissed).toBe(true);
    expect(card.answered).toBe("unavailable");

    const question = room.messages.find((message: { id: string }) => message.id === "cancel-question-card").card;
    expect(question).toMatchObject({ requestType: "question", requestId: "cancel-question-request" });
    expect(question.answered).toBeUndefined();
    expect(question.dismissed).toBeUndefined();

    const dismissed = await api("POST", "/api/threads/test-cancel-room-thread/respond", {
      requestId: "cancel-question-request",
      behavior: "answer",
      message: "The user closed this question without answering. Use your best judgment and continue.",
      dismiss: true,
    });
    expect(dismissed.status).toBe(409);

    const reread = (await api("GET", "/api/bots")).body.groups.find(
      (group: { id: string }) => group.id === "test-cancel-room",
    );
    const stillOpen = reread.messages.find((message: { id: string }) => message.id === "cancel-question-card").card;
    expect(stillOpen.answered).toBeUndefined();
    expect(stillOpen.dismissed).toBeUndefined();

    try {
      const answered = await api("POST", "/api/threads/test-cancel-room-thread/respond", {
        requestId: "cancel-question-request",
        behavior: "answer",
        message: "README",
      });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body).toMatchObject({ ok: true, outcome: "answered", late: true });
      await expect.poll(async () => {
        const groups = (await api("GET", "/api/bots")).body.groups;
        return groups.find((group: { id: string }) => group.id === "test-cancel-room")?.working;
      }, { timeout: 5_000 }).toBe(true);
      const afterAnswer = (await api("GET", "/api/bots")).body.groups.find(
        (group: { id: string }) => group.id === "test-cancel-room",
      );
      const settled = afterAnswer.messages.find((message: { id: string }) => message.id === "cancel-question-card");
      expect(settled.card).toMatchObject({ answered: "answer", answeredText: "README", dismissed: false });
      expect(afterAnswer.messages).toContainEqual(expect.objectContaining({
        role: "user",
        kind: "text",
        text: "@Test bot A: README",
        replyToId: "cancel-question-card",
      }));
    } finally {
      expect((await api("POST", "/api/groups/test-cancel-room/interrupt")).status).toBe(200);
      await expect.poll(async () => {
        const groups = (await api("GET", "/api/bots")).body.groups;
        return groups.find((group: { id: string }) => group.id === "test-cancel-room")?.working;
      }, { timeout: 5_000 }).toBe(false);
    }
  });

  it("rejects an empty message and explains an unavailable provider", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots[0];

    const empty = await api("POST", `/api/bots/${bot.id}/messages`, { text: "   " });
    expect(empty.status).toBe(400);

    const send = await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello?" });
    expect(send.status).toBe(409);
    expect(send.body.error).toContain("unavailable");
    const afterFail = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
    expect(afterFail.messages.some((m: { role: string }) => m.role === "user")).toBe(false);
  });

  it("refuses to fork a message when the provider is unavailable, without mutating", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots[0];
    const before = bot.messages.length;

    const greeting = bot.messages.find((m: { role: string }) => m.role === "bot");
    const notUser = await api("POST", `/api/bots/${bot.id}/messages/${greeting.id}/edit`, { text: "x" });
    expect(notUser.status).toBe(404);

    const empty = await api("POST", `/api/bots/${bot.id}/messages/${greeting.id}/edit`, { text: "  " });
    expect(empty.status).toBe(400);

    const after = await api("GET", "/api/bots");
    expect(after.body.bots[0].messages.length).toBe(before);
  });

  it("switches the active branch and reports the new leaf", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots[0];
    expect(bot.activeLeafId).toBe(bot.messages.at(-1).id);

    const res = await api("POST", `/api/bots/${bot.id}/active-branch`, { messageId: bot.messages[0].id });
    expect(res.status).toBe(200);
    expect(res.body.activeLeafId).toBe(bot.messages.at(-1).id);

    const missing = await api("POST", `/api/bots/${bot.id}/active-branch`, { messageId: "nope" });
    expect(missing.status).toBe(404);
  });

  it("answers the daily snapshot's computer counts from the real server, without and with a Boat account", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const teams = (await api("GET", "/api/team-computers")).body.computers.length;
      boatRouteCalls.length = 0;
      const none = await fetch(`${BASE}/api/computers/usage`);
      expect(none.status).toBe(200);
      expect(none.headers.get("cache-control")).toBe("private, no-store");
      expect(await none.json()).toEqual({ cloudComputers: 0, teamComputers: teams });

      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      botId = (await api("POST", "/api/bots")).body.bot.id;
      fx.managedBoatRows = [
        { id: "bx_23456789", name: managedBoatNameForFixture(botId), state: "idle" },
        { id: "bx_jkmnpqrs", name: "someone-elses-box", state: "idle" },
      ];
      boatRouteCalls.length = 0;
      const counted = await fetch(`${BASE}/api/computers/usage`);
      expect(counted.status).toBe(200);
      expect(counted.headers.get("cache-control")).toBe("private, no-store");
      expect(await counted.json()).toEqual({ cloudComputers: 1, teamComputers: teams });
      expect(boatRouteCalls).toEqual([{ method: "GET", path: "/sandboxes?limit=200&namePrefix=ogb-" }]);
    } finally {
      fx.managedBoatRows = [];
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } });
      boatRouteCalls.length = 0;
    }
  });

  it("refuses a box token the provider rejects, at the point of pasting", async () => {
    // the stub answers 401 for anything but the good token
    const bad = await api("PUT", "/api/config", { box: { token: "box_wrong" } });
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toMatch(/rejected/i);
    expect(bad.body.code).toBe("key_rejected");
    const unchecked = await api("PUT", "/api/config", { box: { token: "box_unavailable" } });
    expect(unchecked.status).toBe(400);
    expect(unchecked.body).toEqual({ error: "boat.dev returned 500 for that token — try again in a moment." });
    const after = await api("GET", "/api/config");
    expect(after.body.box).toEqual({ configured: false });
  });

  it("saves config keys write-only and reports booleans", async () => {
    const before = await api("GET", "/api/config");
    expect(before.body.box).toEqual({ configured: false });

    const put = await api("PUT", "/api/config", { box: { token: "box_good" } });
    expect(put.status).toBe(200);
    expect(put.body.box).toEqual({ configured: true });
    expect(JSON.stringify(put.body)).not.toContain("box_good");

    const after = await api("GET", "/api/config");
    expect(after.body.box).toEqual({ configured: true });
    expect(JSON.stringify(after.body)).not.toContain("box_good");

    const nothing = await api("PUT", "/api/config", {});
    expect(nothing.status).toBe(400);
  });

  it.each(["fish", "xai"])("clears incompatible default and per-agent voices when switching to %s", async (provider) => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", {
        tts: { provider: "elevenlabs", voice: "eleven-default" },
      })).status).toBe(200);
      const created = await api("POST", "/api/bots");
      botId = created.body.bot.id;
      expect((await api("PATCH", `/api/bots/${botId}/profile`, {
        voice: "eleven-agent",
      })).status).toBe(200);

      const changed = await api("PUT", "/api/config", { tts: { provider } });
      expect(changed.status).toBe(200);
      expect(changed.body.tts).toMatchObject({ provider, voice: "", ready: false });
      const bot = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === botId,
      );
      expect(bot).not.toHaveProperty("voice");
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(disk.tts).toMatchObject({ provider, voice: "" });
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { tts: { provider: "elevenlabs", voice: "" } }).catch(() => undefined);
    }
  });

  it("saves Fish Audio synthesis settings and keeps them across provider switches", async () => {
    try {
      const fish = await api("PUT", "/api/config", { tts: { provider: "fish" } });
      expect(fish.status).toBe(200);
      expect(fish.body.tts).toMatchObject({ provider: "fish", fishModel: "s2.1-pro" });

      const free = await api("PUT", "/api/config", { tts: { fishModel: "s2.1-pro-free" } });
      expect(free.status).toBe(200);
      expect(free.body.tts).toMatchObject({ provider: "fish", fishModel: "s2.1-pro-free" });
      const s3Free = await api("PUT", "/api/config", { tts: { fishModel: "s3-pro-free" } });
      expect(s3Free.status).toBe(200);
      expect(s3Free.body.tts).toMatchObject({ provider: "fish", fishModel: "s3-pro-free" });
      expect((await api("PUT", "/api/config", { tts: { fishModel: "s1" } })).status).toBe(400);

      const fishSynthesis = { temperature: 0.6, speed: 1.5 };
      const tuned = await api("PUT", "/api/config", { tts: { fishModel: "drama-3", fishSynthesis } });
      expect(tuned.status).toBe(200);
      expect(tuned.body.tts).toMatchObject({ fishModel: "drama-3", fishSynthesis });
      const away = await api("PUT", "/api/config", { tts: { provider: "elevenlabs" } });
      expect(away.body.tts).not.toHaveProperty("fishModel");
      expect(away.body.tts).not.toHaveProperty("fishSynthesis");
      const back = await api("PUT", "/api/config", { tts: { provider: "fish" } });
      expect(back.body.tts).toMatchObject({ provider: "fish", fishModel: "drama-3", fishSynthesis });
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(disk.tts).toMatchObject({ provider: "fish", fishModel: "drama-3", fishSynthesis });
      const reset = await api("PUT", "/api/config", { tts: { fishSynthesis: {} } });
      expect(reset.body.tts.fishSynthesis).toEqual({});
    } finally {
      await api("PUT", "/api/config", { tts: { provider: "elevenlabs", voice: "", fishModel: "s2.1-pro", fishSynthesis: {} } }).catch(() => undefined);
    }
  });

  it("does not switch voice providers when per-agent voices cannot be cleared", async () => {
    let botId = "";
    const botsPath = join(home, ".openmausbot", "bots.json");
    const backupPath = `${botsPath}.voice-switch-test`;
    let blocked = false;
    try {
      expect((await api("PUT", "/api/config", {
        tts: { provider: "elevenlabs", voice: "eleven-default" },
      })).status).toBe(200);
      const created = await api("POST", "/api/bots");
      botId = created.body.bot.id;
      expect((await api("PATCH", `/api/bots/${botId}/profile`, {
        voice: "eleven-agent",
      })).status).toBe(200);

      renameSync(botsPath, backupPath);
      mkdirSync(botsPath);
      blocked = true;
      const changed = await api("PUT", "/api/config", { tts: { provider: "fish" } });
      expect(changed.status).toBe(500);
      const config = await api("GET", "/api/config");
      expect(config.body.tts).toMatchObject({ provider: "elevenlabs", voice: "eleven-default" });
      const bot = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === botId,
      );
      expect(bot).toMatchObject({ voice: "eleven-agent" });
    } finally {
      if (blocked) {
        rmSync(botsPath, { recursive: true, force: true });
        renameSync(backupPath, botsPath);
      }
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { tts: { provider: "elevenlabs", voice: "" } }).catch(() => undefined);
    }
  });

  it("keeps Boat resources attached while allowing a proven same-account token rotation", async () => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const name = managedBoatNameForFixture(bot.id);
      fx.managedBoatRows = [{ id: "bx_23456789", name, state: "idle" }];

      const cleared = await api("PUT", "/api/config", { box: { token: "" } });
      expect(cleared.status).toBe(409);
      expect(cleared.body.error).toMatch(/remove.*cloud computers/i);
      const otherAccount = await api("PUT", "/api/config", { box: { token: "box_good" } });
      expect(otherAccount.status).toBe(409);
      expect(otherAccount.body.error).toMatch(/remove.*cloud computers/i);

      const rotated = await api("PUT", "/api/config", { box: { token: " box_route_rotated " } });
      expect(rotated.status).toBe(200);
      expect(rotated.body.box).toEqual({ configured: true, last4: "ated" });
      expect(JSON.stringify(rotated.body)).not.toContain("box_route_rotated");

      expect((await api("POST", "/api/computers/boxes/bx_23456789/delete", { confirmName: name })).status).toBe(202);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      botId = "";
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
    } finally {
      fx.managedBoatRows = [];
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
    }
  });
});
