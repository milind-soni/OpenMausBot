import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import type { DirectApply } from "./direct-apply.ts";
import { createBotHolds } from "./host/bot-holds.ts";
import { closeMessageDb } from "./message-db.ts";
import { hasTeamAuthority } from "./peer-roster.ts";
import { personKey } from "./person-key.ts";
import { createProfileEditRight } from "./profile-edit-right.ts";
import { closeThreadRows } from "./registry-dual.ts";
import { readPublishedTeam, restorePublishedTeam } from "./published-teams.ts";
import {
  ensureSections,
  readDepartmentCoordination,
  readDepartmentDefaults,
  readDepartmentMembers,
  readDepartmentMeta,
  readNoteReview,
  readSectionContext,
  sectionMemoryKey,
  writeDepartmentColor,
  writeDepartmentCoordination,
  writeDepartmentDefaults,
  writeDepartmentMembers,
  writeNoteReview,
  writeSectionContext,
} from "./section-context.ts";
import { Store } from "./store.ts";
import { TeamComputers } from "./team-computers.ts";
import { TEAM_SETUP_UNDO_FILE } from "./team-setup-departments.ts";
import { createTeamSetupDepartments, TeamSetupRequestService, type TeamSetupDepartments } from "./team-setup-requests.ts";

const SELECTION: ModelSelection = { instanceId: "claude", model: "sonnet" };
const specialist = (key: string, section: string) => ({
  action: "create",
  key,
  fields: { name: key, title: `${section} specialist`, soul: `Own ${section} tasks.`, section, modelSelection: SELECTION },
});

function createHarness(opts?: { wrapDepartments?: (base: TeamSetupDepartments) => TeamSetupDepartments; onDeleteBot?: (botId: string) => void | Promise<void> }) {
  const store = new Store(() => SELECTION);
  const teamComputers = new TeamComputers(join(DATA_DIR, "team-computers.json"), randomUUID());
  const holdsChanged = vi.fn();
  const botHolds = createBotHolds({
    dataDir: DATA_DIR,
    bots: () => store.bots,
    line: (_language, key, params) => `${key}:${params.bot}`,
    changed: holdsChanged,
  });
  const sectionEvents: Array<{ from: string; to: string | null }> = [];
  const sectionsRestored = vi.fn();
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
    await opts?.onDeleteBot?.(botId);
    revalidate();
    store.deleteBot(botId);
  });

  const baseDepartments = createTeamSetupDepartments({
    store,
    teamComputers,
    botHolds,
    onSectionChanged: (from, to) => {
      if (to) botHolds.rename(from, to);
      else botHolds.forget("department", from);
      sectionEvents.push({ from, to });
    },
    onSectionsRestored: sectionsRestored,
    broadcastSections: sectionsBroadcast,
  });
  const departments = opts?.wrapDepartments ? opts.wrapDepartments(baseDepartments) : baseDepartments;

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

  return { store, teamComputers, botHolds, holdsChanged, chief, opsBot, backendBot, privateBot, autoApply, busyThreads, targetBusy, deleteBot, sectionEvents, sectionsRestored, sectionsBroadcast, departments, service };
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
    expect(res.detail).toContain("Deleting a department also removes its people list, shared instructions, defaults, and color.");
    expect(res.detail).toContain('Reorder departments: "Platform" → "Operations".');
    expect(res.detail).toContain("Adding, deleting, renaming, or reordering any department later blocks Undo.");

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

    // Busy member bot blocks rename with a generic department message (never exposing bot names)
    h.store.patchBot(h.opsBot.id, { busy: true });
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Busy rename", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
    })).toThrow(/Stop department "LegacyOps"'s active work before renaming it/);
    h.store.patchBot(h.opsBot.id, { busy: false });

    // Busy hidden/restricted bot in source department does not leak its name in the error
    const hiddenBusy = h.store.createBot({ name: "HiddenSecretBot", section: "LegacyOps" });
    h.store.patchBot(hiddenBusy.id, { hidden: true, busy: true, visibility: "admins" });
    let hiddenError = "";
    try {
      h.service.propose({
        botId: h.chief.id, threadId: h.chief.threadId,
        plan: { reason: "Busy hidden rename", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
      });
    } catch (error) {
      hiddenError = error instanceof Error ? error.message : String(error);
    }
    expect(hiddenError).toContain('Stop department "LegacyOps"\'s active work before renaming it');
    expect(hiddenError).not.toContain("HiddenSecretBot");
    h.store.patchBot(hiddenBusy.id, { busy: false });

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
    expect(undone).toMatchObject({ claimed: true, state: "invalid", stale: true, error: expect.stringContaining("added, deleted, renamed, or reordered") });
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

  it("waits on an approval card when renameTeams or deleteEmptyTeams affects a non-member Chief outside the requester's audience", async () => {
    const h = createHarness();
    const adminChief = h.store.createBot({ name: "AdminChief", section: "Private" });
    h.store.patchBot(adminChief.id, { chiefOfStaff: true, visibility: "admins", managedSections: ["EmptyOld", "LegacyOps"] });

    // Deleting an empty department revokes AdminChief's managedSections grant -> must require owner approval card.
    const delRes = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Delete empty team with restricted holder", deleteEmptyTeams: ["EmptyOld"] },
    });
    expect(delRes).toMatchObject({ applied: false, state: "pending" });
    expect(h.store.sections).toContain("EmptyOld");

    // Renaming an empty department also affects AdminChief's managedSections -> must require owner approval card.
    const renameEmptyRes = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Rename empty team with restricted holder", renameTeams: [{ from: "EmptyOld", to: "RenamedEmpty" }] },
    });
    expect(renameEmptyRes).toMatchObject({ applied: false, state: "pending" });
    expect(h.store.sections).toContain("EmptyOld");

    // Renaming a non-empty department whose member bots ARE covered still waits because non-member AdminChief holds it.
    const renameNonEmptyRes = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Rename non-empty team with restricted holder", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
    });
    expect(renameNonEmptyRes).toMatchObject({ applied: false, state: "pending" });
    expect(h.store.sections).toContain("LegacyOps");
  });

  it("snapshots and fully restores deleted empty department metadata, memoryKey, noteReview, coordination links, and published-team key on Undo", async () => {
    const h = createHarness();
    const emptyMemKey = sectionMemoryKey("EmptyOld");
    writeSectionContext("EmptyOld", "Critical empty department handbook");
    writeDepartmentMembers("EmptyOld", [{ name: "Ada Lovelace", email: "ada@example.test", role: "Lead", lead: true }]);
    writeDepartmentDefaults("EmptyOld", { approvalMode: "ask", soul: "Default instructions for EmptyOld." });
    writeDepartmentColor("EmptyOld", "coral");
    writeNoteReview("EmptyOld", true);
    writeDepartmentCoordination({ enabled: true, mode: "chiefs", links: [["EmptyOld", "LegacyOps"]] });
    restorePublishedTeam("EmptyOld", {
      packageId: "pkg-empty-old",
      lastRelease: "1.2.3",
      keys: { bots: { b1: "k1" }, rooms: {}, routines: {} },
    });

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Rename LegacyOps and retire EmptyOld",
        renameTeams: [{ from: "LegacyOps", to: "Operations" }],
        deleteEmptyTeams: ["EmptyOld"],
      },
    });
    expect(res.applied).toBe(true);
    expect(h.store.sections).not.toContain("EmptyOld");
    expect(readSectionContext("EmptyOld")).toBeNull();
    expect(readDepartmentMembers("EmptyOld")).toEqual([]);
    expect(readDepartmentDefaults("EmptyOld")).toBeUndefined();
    expect(readDepartmentMeta().colors?.EmptyOld).toBeUndefined();
    expect(readPublishedTeam("EmptyOld")).toBeNull();

    // The chat card keeps only deleted department names; instructions, emails, defaults, and metadata stay server-only.
    const savedMsg = h.store.messagesFor(h.chief.threadId).find((m) => m.card?.requestId === res.requestId);
    const cardJson = JSON.stringify(savedMsg?.card);
    expect(savedMsg?.card?.teamSetupRequest?.undo?.deletedTeams).toEqual(["EmptyOld"]);
    expect(cardJson).not.toContain("deletedTeamSnapshots");
    expect(cardJson).not.toContain("Critical empty department handbook");
    expect(cardJson).not.toContain("ada@example.test");
    expect(cardJson).not.toContain("Default instructions for EmptyOld.");
    expect(cardJson).not.toContain("pkg-empty-old");
    const undoFile = join(DATA_DIR, TEAM_SETUP_UNDO_FILE);
    expect(existsSync(undoFile)).toBe(true);
    if (process.platform !== "win32") expect(statSync(undoFile).mode & 0o777).toBe(0o600);

    const undone = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(undone).toEqual({ claimed: true, state: "undone" });
    expect(JSON.parse(readFileSync(undoFile, "utf8")).entries[res.requestId]).toBeUndefined();
    expect(h.sectionsRestored).toHaveBeenCalledWith(["EmptyOld"]);
    expect(sectionMemoryKey("EmptyOld")).toBe(emptyMemKey);
    expect(readNoteReview("EmptyOld")).toBe(true);
    expect(readSectionContext("EmptyOld")?.text).toBe("Critical empty department handbook");
    expect(readDepartmentMembers("EmptyOld")).toEqual([
      expect.objectContaining({ name: "Ada Lovelace", email: "ada@example.test", role: "Lead", lead: true }),
    ]);
    expect(readDepartmentDefaults("EmptyOld")).toEqual({ approvalMode: "ask", soul: "Default instructions for EmptyOld." });
    expect(readDepartmentMeta().colors?.EmptyOld).toBe("coral");
    expect(readDepartmentCoordination().links).toEqual([["EmptyOld", "LegacyOps"]]);
    expect(readPublishedTeam("EmptyOld")).toEqual({
      packageId: "pkg-empty-old",
      lastRelease: "1.2.3",
      keys: { bots: { b1: "k1" }, rooms: {}, routines: {} },
    });
  });

  it("restores a deleted department's pause on Undo so paused bots stay paused", async () => {
    const h = createHarness();
    h.botHolds.set("department", "OldBackend", true);
    h.botHolds.set("department", "EmptyOld", true);
    expect(h.botHolds.held(h.backendBot.id)).toBe(true);

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Move ApiBot out and delete paused departments",
        operations: [{ action: "update", botId: h.backendBot.id, fields: { section: "LegacyOps" } }],
        deleteEmptyTeams: ["OldBackend", "EmptyOld"],
      },
    });
    expect(res.applied).toBe(true);
    expect(h.botHolds.state().departments).toEqual([]);
    expect(h.botHolds.held(h.backendBot.id)).toBe(false);
    // Pause metadata must not appear on the chat card either.
    const savedMsg = h.store.messagesFor(h.chief.threadId).find((m) => m.card?.requestId === res.requestId);
    expect(JSON.stringify(savedMsg?.card)).not.toContain('"paused"');

    const undone = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(undone).toEqual({ claimed: true, state: "undone" });
    expect(h.store.bot(h.backendBot.id)?.section).toBe("OldBackend");
    expect(h.botHolds.state().departments).toEqual(expect.arrayContaining(["OldBackend", "EmptyOld"]));
    expect(h.botHolds.held(h.backendBot.id)).toBe(true);
  });

  it("refuses Undo cleanly when the server-side deleted department snapshot is missing", async () => {
    const h = createHarness();
    writeSectionContext("EmptyOld", "Confidential guide");
    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Delete EmptyOld", deleteEmptyTeams: ["EmptyOld"] },
    });
    expect(res.applied).toBe(true);
    rmSync(join(DATA_DIR, TEAM_SETUP_UNDO_FILE), { force: true });

    const undone = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(undone).toMatchObject({ claimed: true, state: "invalid", status: 409, error: expect.stringContaining("no longer available") });
    expect(h.store.sections).not.toContain("EmptyOld");
  });

  it("blocks a Team Cloud member from renaming, deleting, or reordering departments through a Chief while allowing an admin", async () => {
    const h = createHarness();
    const adminKey = personKey({ id: "", email: "ada@acme.test" });
    const memberKey = personKey({ id: "", email: "bob@acme.test" });
    let behind: string[] = [memberKey];
    const editRight = createProfileEditRight({
      bot: (id) => h.store.bot(id),
      people: () => [
        { email: "ada@acme.test", role: "admin" },
        { email: "bob@acme.test", role: "member" },
      ],
      level: () => "edit",
      behind: () => behind,
      routine: () => undefined,
      running: () => undefined,
      fromOutside: () => false,
    });
    const turn = { threadId: h.chief.threadId, generation: "g1" };
    const refusal = (request: Parameters<typeof editRight.setup>[1]) => editRight.setup(turn, request);
    const sectionsBefore = [...h.store.sections];

    for (const plan of [
      { reason: "Member rename", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
      { reason: "Member delete", deleteEmptyTeams: ["EmptyOld"] },
      { reason: "Member reorder", sectionOrder: ["EmptyOld", "LegacyOps"] },
    ]) {
      await expect(h.service.submit({ botId: h.chief.id, threadId: h.chief.threadId, plan, refusal }))
        .rejects.toThrow(/Only an admin can rename, delete, or reorder departments/);
    }
    expect(h.store.sections).toEqual(sectionsBefore);
    expect(h.store.messagesFor(h.chief.threadId).filter((m) => m.card)).toEqual([]);

    // Switching the turn to an admin succeeds cleanly.
    behind = [adminKey];
    const adminRes = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Admin rename", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
      refusal,
    });
    expect(adminRes).toMatchObject({ applied: true, state: "applied" });
    expect(h.store.sections).toContain("Operations");
  });

  it("preserves committed department changes and creates an accurate partial Undo when a later deleteEmptySection throws", async () => {
    const h = createHarness({
      wrapDepartments: (base) => ({
        ...base,
        deleteEmptySection: (name) => {
          if (name === "EmptyOld") throw new Error("disk unavailable");
          return base.deleteEmptySection(name);
        },
      }),
    });
    const oldBackendKey = sectionMemoryKey("OldBackend");
    writeSectionContext("OldBackend", "OldBackend runbook");

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Partial cleanup failure test",
        newTeams: ["Platform"],
        renameTeams: [{ from: "LegacyOps", to: "Operations" }],
        operations: [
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
        renamedTeams: [{ from: "LegacyOps", to: "Operations" }],
        deletedTeams: ["OldBackend"],
        error: expect.stringContaining("disk unavailable"),
      },
    });
    const receipt = h.store.bot(h.chief.id)?.lastTeamSetupReceipt;
    expect(receipt?.incomplete).toBeUndefined();
    expect(receipt?.result.renamedTeams).toEqual([{ from: "LegacyOps", to: "Operations" }]);
    expect(receipt?.result.deletedTeams).toEqual(["OldBackend"]);

    // Undo is still available and cleanly reverses only the changes that actually committed.
    const undone = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(undone).toEqual({ claimed: true, state: "undone" });
    expect(h.store.sections).toContain("LegacyOps");
    expect(h.store.sections).toContain("OldBackend");
    expect(h.store.sections).toContain("EmptyOld");
    expect(sectionMemoryKey("OldBackend")).toBe(oldBackendKey);
    expect(readSectionContext("OldBackend")?.text).toBe("OldBackend runbook");
    expect(h.store.bot(h.backendBot.id)?.section).toBe("OldBackend");
  });

  it("resumes owed department steps on allow and warns truthfully on deny after an interrupted incomplete receipt", async () => {
    const h = createHarness();
    h.autoApply.mockReturnValue(null);

    const proposed = h.service.propose({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Crash recovery test",
        deleteEmptyTeams: ["EmptyOld"],
        sectionOrder: ["OldBackend", "LegacyOps"],
      },
    });
    // Simulate a crash right after Store.applyTeamSetup persisted an incomplete receipt before delete/reorder ran.
    const card = h.store.messagesFor(h.chief.threadId).find((m) => m.card?.requestId === proposed.requestId)?.card;
    const req = card!.teamSetupRequest!;
    h.store.applyTeamSetup(req);
    expect(h.store.bot(h.chief.id)?.lastTeamSetupReceipt?.incomplete).toBe(true);
    expect(h.store.sections).toContain("EmptyOld");

    const resumed = await h.service.resolve({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      requestId: proposed.requestId,
      behavior: "allow",
    });
    expect(resumed?.result).toMatchObject({
      state: "applied",
      deletedTeams: ["EmptyOld"],
      sectionOrder: ["OldBackend", "LegacyOps"],
    });
    expect(resumed?.result.error).toBeUndefined();
    expect(h.store.bot(h.chief.id)?.lastTeamSetupReceipt?.incomplete).toBeUndefined();
    expect(h.store.sections).not.toContain("EmptyOld");
    expect(h.store.sections.indexOf("OldBackend")).toBeLessThan(h.store.sections.indexOf("LegacyOps"));

    // Second interrupted card settled with deny must not execute owed department deletions and must report the interruption.
    ensureSections(["TempEmpty"]);
    h.store.patchBot(h.chief.id, { managedSections: [...(h.store.bot(h.chief.id)?.managedSections ?? []), "TempEmpty"] });
    const proposed2 = h.service.propose({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Deny interrupted test", deleteEmptyTeams: ["TempEmpty"] },
    });
    const req2 = h.store.messagesFor(h.chief.threadId).find((m) => m.card?.requestId === proposed2.requestId)!.card!.teamSetupRequest!;
    h.store.applyTeamSetup(req2);
    const denied = await h.service.resolve({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      requestId: proposed2.requestId,
      behavior: "deny",
    });
    expect(denied?.result.error).toContain("before interruption");
    expect(h.store.sections).toContain("TempEmpty");
    expect(h.store.bot(h.chief.id)?.lastTeamSetupReceipt?.incomplete).toBeUndefined();
  });

  it("rolls back earlier renames when a subsequent rename throws", async () => {
    const h = createHarness({
      wrapDepartments: (base) => ({
        ...base,
        renameSection: (from, to, ignoreBusyBotId) => {
          if (from === "EmptyOld") throw new Error("rename write failure");
          return base.renameSection(from, to, ignoreBusyBotId);
        },
      }),
    });

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Two renames where second throws",
        renameTeams: [
          { from: "LegacyOps", to: "Operations" },
          { from: "EmptyOld", to: "FreshTeam" },
        ],
      },
    });

    expect(res).toMatchObject({ applied: false, state: "failed" });
    expect(h.store.sections).toContain("LegacyOps");
    expect(h.store.sections).toContain("EmptyOld");
    expect(h.store.sections).not.toContain("Operations");
    expect(h.store.bot(h.opsBot.id)?.section).toBe("LegacyOps");
  });

  it("keeps Undo retryable when department restoration throws partway through", async () => {
    let failRestoreOnce = true;
    const h = createHarness({
      wrapDepartments: (base) => ({
        ...base,
        restoreSections: (snapshots) => {
          if (failRestoreOnce) {
            failRestoreOnce = false;
            throw new Error("temporary section-context write error");
          }
          base.restoreSections(snapshots);
        },
      }),
    });
    writeSectionContext("EmptyOld", "Saved handbook");

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Rename + delete for retryable undo",
        renameTeams: [{ from: "LegacyOps", to: "Operations" }],
        deleteEmptyTeams: ["EmptyOld"],
      },
    });
    expect(res.applied).toBe(true);

    const firstUndo = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(firstUndo).toMatchObject({ claimed: true, state: "invalid", error: expect.stringContaining("temporary section-context write error") });
    // Reverse rename was rolled back cleanly so state still matches pre-Undo expectations.
    expect(h.store.sections).toContain("Operations");
    expect(h.store.sections).not.toContain("LegacyOps");
    expect(h.store.sections).not.toContain("EmptyOld");

    const secondUndo = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(secondUndo).toEqual({ claimed: true, state: "undone" });
    expect(h.store.sections).toContain("LegacyOps");
    expect(h.store.sections).toContain("EmptyOld");
    expect(readSectionContext("EmptyOld")?.text).toBe("Saved handbook");
  });

  it("allows deleting one empty department and creating one new department at the 100-department cap", async () => {
    const h = createHarness();
    const extra = Array.from({ length: 97 }, (_, idx) => `Dept${idx + 1}`);
    ensureSections(extra);
    h.store.patchBot(h.chief.id, { managedSections: ["LegacyOps", "OldBackend", "EmptyOld", ...extra] });
    expect(h.store.bot(h.chief.id)?.managedSections).toHaveLength(100);

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Swap one empty department for a new staffed department at the 100 cap",
        newTeams: ["Dept101"],
        deleteEmptyTeams: ["EmptyOld"],
        operations: [specialist("FreshSpecialist", "Dept101")],
      },
    });

    expect(res).toMatchObject({ applied: true, state: "applied" });
    expect(h.store.bot(h.chief.id)?.managedSections).toHaveLength(100);
    expect(h.store.bot(h.chief.id)?.managedSections).toContain("Dept101");
    expect(h.store.bot(h.chief.id)?.managedSections).not.toContain("EmptyOld");
  });

  it("rechecks surviving manager snapshots after async bot deletions in Undo and preserves concurrent owner edits", async () => {
    let mutateDuringDelete: (() => void) | undefined;
    const h = createHarness({
      onDeleteBot: () => {
        mutateDuringDelete?.();
        mutateDuringDelete = undefined;
      },
    });
    const manager = h.store.createBot({ name: "OpsManager", section: "OldBackend" });
    h.store.patchBot(manager.id, { chiefOfStaff: true, managedSections: ["LegacyOps"] });

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Rename LegacyOps and create SRE",
        newTeams: ["Platform"],
        renameTeams: [{ from: "LegacyOps", to: "Operations" }],
        operations: [specialist("SRE", "Platform")],
      },
    });
    expect(res.applied).toBe(true);
    expect(h.store.bot(manager.id)?.managedSections).toEqual(["Operations"]);

    mutateDuringDelete = () => {
      h.store.patchBot(manager.id, { managedSections: ["Operations", "Private"] });
    };

    const undone = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(undone).toMatchObject({ claimed: true, state: "invalid", stale: true });
    // Concurrent owner edit on OpsManager must NOT be overwritten.
    expect(h.store.bot(manager.id)?.managedSections).toEqual(["Operations", "Private"]);
  });

  it("persists created-bot deletion progress in Undo so a concurrent sidebar change remains retryable after restoring order", async () => {
    let reorderDuringDelete: (() => void) | undefined;
    const h = createHarness({
      onDeleteBot: () => {
        reorderDuringDelete?.();
        reorderDuringDelete = undefined;
      },
    });

    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: {
        reason: "Create SRE and reorder departments",
        newTeams: ["Platform"],
        operations: [specialist("SRE", "Platform")],
        sectionOrder: ["Platform", "LegacyOps"],
      },
    });
    expect(res.applied).toBe(true);
    const appliedOrder = [...h.store.sections];

    reorderDuringDelete = () => {
      h.store.reorderSections(["Private", "Platform"], false);
    };

    const firstUndo = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(firstUndo).toMatchObject({ claimed: true, state: "invalid", stale: true });
    expect(h.store.bots.some((b) => b.name === "SRE")).toBe(false);

    // Restoring the expected sidebar order lets the persisted Undo finish instead of wedging on the deleted SRE bot.
    h.store.reorderSections(appliedOrder, false);
    const retryUndo = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(retryUndo).toEqual({ claimed: true, state: "undone" });
    expect(h.store.sections).not.toContain("Platform");
  });

  it("refuses rename Undo as stale when another idle bot is moved into the renamed department after apply", async () => {
    const h = createHarness();
    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Rename LegacyOps", renameTeams: [{ from: "LegacyOps", to: "Operations" }] },
    });
    expect(res.applied).toBe(true);

    // Operator later moves an unrelated idle bot into Operations.
    h.store.patchBot(h.backendBot.id, { section: "Operations" });

    const undone = await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId });
    expect(undone).toMatchObject({ claimed: true, state: "invalid", stale: true });
    expect(h.store.bot(h.backendBot.id)?.section).toBe("Operations");
    expect(h.store.sections).toContain("Operations");
  });

  it("rejects persisted team setup cards saved with an unsupported schema version on resolve and undo", async () => {
    const h = createHarness();
    const res = await h.service.submit({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Reorder", sectionOrder: ["EmptyOld", "LegacyOps"] },
    });
    const appliedMsg = h.store.messagesFor(h.chief.threadId).find((m) => m.card?.requestId === res.requestId)!;
    h.store.patchMessage(h.chief.threadId, appliedMsg.id, {
      card: { ...appliedMsg.card!, teamSetupRequest: { ...appliedMsg.card!.teamSetupRequest!, version: 2 as unknown as 1 } },
    });
    expect(await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: res.requestId }))
      .toMatchObject({ claimed: true, state: "invalid", status: 409, error: expect.stringContaining("different version") });

    h.autoApply.mockReturnValue(null);
    const pending = h.service.propose({
      botId: h.chief.id,
      threadId: h.chief.threadId,
      plan: { reason: "Pending reorder", sectionOrder: ["LegacyOps", "EmptyOld"] },
    });
    const pendingMsg = h.store.messagesFor(h.chief.threadId).find((m) => m.card?.requestId === pending.requestId)!;
    h.store.patchMessage(h.chief.threadId, pendingMsg.id, {
      card: { ...pendingMsg.card!, teamSetupRequest: { ...pendingMsg.card!.teamSetupRequest!, version: 2 as unknown as 1 } },
    });
    await expect(h.service.resolve({ botId: h.chief.id, threadId: h.chief.threadId, requestId: pending.requestId, behavior: "allow" }))
      .rejects.toThrow(/different version/);
  });
});
