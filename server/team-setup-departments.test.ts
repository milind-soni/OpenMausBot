import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import type { DirectApply } from "./direct-apply.ts";
import { closeMessageDb } from "./message-db.ts";
import { hasTeamAuthority } from "./peer-roster.ts";
import { closeThreadRows } from "./registry-dual.ts";
import { ensureSections, sectionMemoryKey, writeDepartmentColor, writeSectionContext } from "./section-context.ts";
import { Store } from "./store.ts";
import { TeamComputers } from "./team-computers.ts";
import { createTeamSetupDepartments, TeamSetupRequestService } from "./team-setup-requests.ts";

const SELECTION: ModelSelection = { instanceId: "claude", model: "sonnet" };
const specialist = (key: string, section: string) => ({
  action: "create",
  key,
  fields: { name: key, title: `${section} specialist`, soul: `Own ${section} tasks.`, section, modelSelection: SELECTION },
});

function createHarness() {
  const store = new Store(() => SELECTION);
  const teamComputers = new TeamComputers(join(DATA_DIR, "team-computers.json"), randomUUID());
  const sectionEvents: Array<{ from: string; to: string | null }> = [];
  const sectionsBroadcast = vi.fn();

  ensureSections(["LegacyOps", "OldBackend", "EmptyOld", "Private"]);

  const chief = store.createBot({ name: "Clive", title: "Chief of Staff", section: "" });
  store.patchBot(chief.id, { chiefOfStaff: true, managedSections: ["LegacyOps", "OldBackend", "EmptyOld"] });
  const opsBot = store.createBot({ name: "OpsBot", title: "Ops", section: "LegacyOps" });
  const backendBot = store.createBot({ name: "ApiBot", title: "API", section: "OldBackend" });
  const privateBot = store.createBot({ name: "SecretBot", title: "Secret", section: "Private" });

  const autoApply = vi.fn((): DirectApply | null => "level");
  const busyThreads = new Map<string, Set<string>>();
  const targetBusy = vi.fn((botId: string, sourceThreadId?: string) => {
    const active = busyThreads.get(botId);
    if (active?.size) return [...active].some((tid) => tid !== sourceThreadId);
    const bot = store.bot(botId);
    if (!bot) return false;
    if (sourceThreadId) return Boolean(bot.tasks?.some((t) => t.threadId !== sourceThreadId && t.busy));
    return Boolean(bot.busy || bot.tasks?.some((t) => t.busy));
  });
  const deleteBot = vi.fn(async (botId: string, revalidate: () => void) => {
    revalidate();
    store.deleteBot(botId);
  });

  const departments = createTeamSetupDepartments({
    store,
    teamComputers,
    onSectionChanged: (from, to) => sectionEvents.push({ from, to }),
    broadcastSections: sectionsBroadcast,
  });

  const service = new TeamSetupRequestService({
    store,
    teams: () => [...new Set(["", ...store.sections, ...store.bots.map((b) => b.section?.trim() || ""), ...store.groups.map((g) => g.section?.trim() || "")])],
    hasTeamAuthority,
    canPersist: () => ({ ok: true }),
    validateModel: (sel) => (sel.instanceId === "claude" && (sel.model === "sonnet" || sel.model === "opus") ? null : "Model is not in the current catalog"),
    targetBusy,
    autoApply,
    maxBots: 100,
    ownsThread: (botId, threadId) => store.bot(botId)?.threadId === threadId,
    deleteBot,
    deletionRefusal: () => null,
    departments,
  });

  return { store, teamComputers, chief, opsBot, backendBot, privateBot, autoApply, busyThreads, targetBusy, deleteBot, sectionEvents, sectionsBroadcast, service };
}

describe("propose_team_setup department lifecycle ops", () => {
  const cleanDataDir = () => {
    closeMessageDb();
    closeThreadRows();
    rmSync(DATA_DIR, { recursive: true, force: true });
  };
  beforeEach(cleanDataDir);
  afterEach(cleanDataDir);

  it("renames, moves bots, creates new team, deletes newly-empty teams, and reorders in one atomic plan, then undoes cleanly", async () => {
    const h = createHarness();
    const legacyMemoryKey = sectionMemoryKey("LegacyOps");
    writeSectionContext("LegacyOps", "Shared operations guide");
    writeDepartmentColor("LegacyOps", "blue");
    const sectionsBefore = [...h.store.sections];

    // Simulate Chief running its own active turn while submitting the plan immediately.
    h.store.patchBot(h.chief.id, { busy: true });
    h.busyThreads.set(h.chief.id, new Set([h.chief.threadId]));

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Consolidate departments into Operations and Platform",
        newTeams: ["Platform"],
        renameTeams: [{ from: "LegacyOps", to: "Operations" }],
        operations: [
          // OpsBot stays in LegacyOps -> Operations while getting a title update (no explicit section needed).
          { action: "update", botId: h.opsBot.id, fields: { title: "Operations Lead" } },
          // ApiBot moves out of OldBackend -> Operations, emptying OldBackend for deletion in the same plan.
          { action: "update", botId: h.backendBot.id, fields: { section: "Operations" } },
          specialist("SRE", "Platform"),
        ],
        deleteEmptyTeams: ["OldBackend", "EmptyOld"],
        sectionOrder: ["Platform", "Operations"],
      },
    });

    expect(res).toMatchObject({
      applied: true,
      state: "applied",
      result: {
        state: "applied",
        newTeams: ["Platform"],
        renamedTeams: [{ from: "LegacyOps", to: "Operations" }],
        deletedTeams: ["OldBackend", "EmptyOld"],
        sectionOrder: ["Platform", "Operations"],
      },
    });
    expect(res.detail).toContain('Rename departments: "LegacyOps" → "Operations".');
    expect(res.detail).toContain('Delete empty departments: "OldBackend", "EmptyOld".');
    expect(res.detail).toContain('Reorder departments: "Platform" → "Operations".');

    // Verify resulting state: Private stayed untouched in its relative slot, renamed key preserved, deleted keys gone.
    expect(h.store.sections).toEqual(["Platform", "Private", "Operations"]);
    expect(sectionMemoryKey("Operations")).toBe(legacyMemoryKey);
    expect(h.store.bot(h.opsBot.id)).toMatchObject({ section: "Operations", title: "Operations Lead" });
    expect(h.store.bot(h.backendBot.id)).toMatchObject({ section: "Operations" });
    expect(h.store.bots.find((b) => b.name === "SRE")).toMatchObject({ section: "Platform" });
    expect(h.store.bot(h.chief.id)?.managedSections).toEqual(expect.arrayContaining(["Operations", "Platform"]));
    expect(h.store.bot(h.chief.id)?.managedSections).not.toContain("LegacyOps");
    expect(h.store.bot(h.chief.id)?.managedSections).not.toContain("OldBackend");
    expect(h.store.bot(h.chief.id)?.managedSections).not.toContain("EmptyOld");
    expect(h.sectionEvents).toEqual([
      { from: "LegacyOps", to: "Operations" },
      { from: "OldBackend", to: null },
      { from: "EmptyOld", to: null },
    ]);
    expect("result" in res && res.result).toEqual(h.store.bot(h.chief.id)?.lastTeamSetupReceipt?.result);

    // Finish the Chief's turn before Undo.
    h.store.patchBot(h.chief.id, { busy: false });
    h.busyThreads.clear();

    const undone = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(undone).toEqual({ claimed: true, state: "undone" });

    expect(h.store.sections).toEqual(sectionsBefore);
    expect(sectionMemoryKey("LegacyOps")).toBe(legacyMemoryKey);
    expect(h.store.bot(h.opsBot.id)).toMatchObject({ section: "LegacyOps", title: "Ops" });
    expect(h.store.bot(h.backendBot.id)).toMatchObject({ section: "OldBackend" });
    expect(h.store.bots.some((b) => b.name === "SRE")).toBe(false);
    expect(h.store.bot(h.chief.id)?.managedSections).toEqual(["LegacyOps", "OldBackend", "EmptyOld"]);
  });

  it("supports department-only plans without bot operations and preserves Chief grant when renaming an empty department", async () => {
    const h = createHarness();
    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Rename empty department and reorder",
        renameTeams: [{ from: "EmptyOld", to: "FreshTeam" }],
        sectionOrder: ["FreshTeam", "LegacyOps"],
      },
    });
    expect(res.applied).toBe(true);
    expect(h.store.sections).toEqual(["FreshTeam", "OldBackend", "LegacyOps", "Private"]);
    expect(h.store.bot(h.chief.id)?.managedSections).toContain("FreshTeam");
    expect(h.store.bot(h.chief.id)?.managedSections).not.toContain("EmptyOld");
    expect(await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId })).toEqual({ claimed: true, state: "undone" });
    expect(h.store.sections).toEqual(["LegacyOps", "OldBackend", "EmptyOld", "Private"]);
    expect(h.store.bot(h.chief.id)?.managedSections).toEqual(["LegacyOps", "OldBackend", "EmptyOld"]);
  });

  it("rejects empty plans with neither bot operations nor department changes", () => {
    const h = createHarness();
    expect(() => h.service.propose({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Nothing to do" },
    })).toThrow(/at least one bot operation or department change/);
  });

  it("enforces empty, archived-bot, group-chat, team-computer, and authority guards on deleteEmptyTeams", () => {
    const h = createHarness();
    // Active bot still in OldBackend
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Delete non-empty", deleteEmptyTeams: ["OldBackend"] },
    })).toThrow(/Move all bots \(including archived bots\)/);

    // Archived (hidden) bot still in EmptyOld
    const archived = h.store.createBot({ name: "ArchivedBot", section: "EmptyOld" });
    h.store.patchBot(archived.id, { hidden: true });
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Delete with archived bot", deleteEmptyTeams: ["EmptyOld"] },
    })).toThrow(/Move all bots \(including archived bots\)/);
    h.store.patchBot(archived.id, { section: undefined });

    // Group chat still in EmptyOld
    const room = h.store.createGroup("EmptyOld Chat", [h.chief.id], false, "EmptyOld");
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Delete with room", deleteEmptyTeams: ["EmptyOld"] },
    })).toThrow(/Move all group chats/);
    h.store.patchGroup(room.id, { section: undefined });

    // Team computer assigned to EmptyOld
    const computer = h.teamComputers.create("Team Box");
    h.teamComputers.assign(computer.id, "EmptyOld");
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Delete with team computer", deleteEmptyTeams: ["EmptyOld"] },
    })).toThrow(/Unassign the team computer/);

    // Unauthorized department
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Delete private", deleteEmptyTeams: ["Private"] },
    })).toThrow(/Private department, which Clive is not in charge of/);
  });

  it("enforces authority, duplicate/chain/busy guards on renameTeams and sectionOrder", async () => {
    const h = createHarness();
    // Unauthorized rename
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Rename private", renameTeams: [{ from: "Private", to: "Public" }] },
    })).toThrow(/Private department, which Clive is not in charge of/);

    // Unauthorized sectionOrder entry
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Reorder private", sectionOrder: ["Private", "LegacyOps"] },
    })).toThrow(/Private department, which Clive is not in charge of/);

    // Chained rename rejected
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Chain", renameTeams: [{ from: "LegacyOps", to: "OldBackend" }] },
    })).toThrow(/already exists/);
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Chain", renameTeams: [{ from: "LegacyOps", to: "Mid" }, { from: "Mid", to: "End" }] },
    })).toThrow(/chain or swap/);

    // Target operation using old name of a renamed department is refused clearly
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: {
        reason: "Move to old name",
        renameTeams: [{ from: "LegacyOps", to: "Operations" }],
        operations: [{ action: "update", botId: h.backendBot.id, fields: { section: "LegacyOps" } }],
      },
    })).toThrow(/being renamed to "Operations"/);

    // Busy member bot blocks rename
    h.store.patchBot(h.opsBot.id, { busy: true });
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Busy rename", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
    })).toThrow(/Stop @OpsBot's work before renaming/);
    h.store.patchBot(h.opsBot.id, { busy: false });

    // Busy room in source department blocks rename
    const room = h.store.createGroup("Ops Room", [h.opsBot.id], false, "LegacyOps");
    h.store.patchGroup(room.id, { busyBotId: h.opsBot.id });
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Busy room rename", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
    })).toThrow(/active work before renaming/);
  });

  it("refuses Undo as stale when departments change after a department lifecycle setup", async () => {
    const h = createHarness();
    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Reorder teams", sectionOrder: ["EmptyOld", "LegacyOps"] },
    });
    expect(res.applied).toBe(true);

    // Someone manually adds a department later -> Undo must refuse without clobbering.
    ensureSections(["LaterTeam"]);
    const undone = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(undone).toMatchObject({ claimed: true, state: "invalid", stale: true });
    expect(h.store.sections).toEqual(["EmptyOld", "OldBackend", "LegacyOps", "Private", "LaterTeam"]);
  });

  it("waits on an approval card instead of auto-applying when renameTeams affects a restricted bot", async () => {
    const h = createHarness();
    // Chief is visible to everyone (default); OpsBot is restricted to admins only -> not covered by chief's audience.
    h.store.patchBot(h.opsBot.id, { visibility: "admins" });

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Rename dept with restricted bot", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
    });
    expect(res).toMatchObject({ applied: false, state: "pending", title: "Apply department setup?" });
    expect(h.store.sections).toContain("LegacyOps");

    const approved = await h.service.resolve({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId, behavior: "allow" });
    expect(approved?.result).toMatchObject({ state: "applied", renamedTeams: [{ from: "LegacyOps", to: "Operations" }] });
    expect(h.store.bot(h.opsBot.id)?.section).toBe("Operations");
  });

  it("refuses workspace department lifecycle mutations from personal owned Chiefs and non-Chief MausBots", () => {
    const h = createHarness();
    // Team Cloud personal owned Chief placed in LegacyOps: only answers for its owner's bots, never workspace departments.
    const ownedChief = h.store.createBot({ name: "AdasChief", section: "LegacyOps", reportsTo: "ada@example.test" } as never);
    h.store.patchBot(ownedChief.id, { chiefOfStaff: true });
    for (const plan of [
      { reason: "Rename", renameTeams: [{ from: "LegacyOps", to: "AdasOps" }] },
      { reason: "Delete", deleteEmptyTeams: ["EmptyOld"] },
      { reason: "Order", sectionOrder: ["LegacyOps"] },
    ]) {
      expect(() => h.service.propose({ botId: ownedChief.id, threadId: ownedChief.threadId, plan }))
        .toThrow(/Personal Chiefs cannot rename, delete, or reorder workspace departments/);
    }

    // Non-Chief MausBot holding chiefLevel(maus) without chiefOfStaff: true
    const maus = h.store.createBot({ name: "Maus", section: "EmptyOld" });
    h.store.patchBot(maus.id, { defaultBot: {} });
    expect(() => h.service.propose({
      botId: maus.id,
      threadId: maus.threadId,
      plan: { reason: "Rename as MausBot", renameTeams: [{ from: "EmptyOld", to: "MausTeam" }] },
    })).toThrow(/Only a Chief of Staff can rename, delete, or reorder departments/);
  });
});
