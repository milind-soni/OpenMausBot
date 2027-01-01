import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TeamSetupError, TeamSetupRequestService } from "./team-setup-requests.ts";
import { botFolder } from "./bot-folder.ts";
import { flushProfileHistory, readHistory } from "./profile-versions.ts";
import { hasTeamAuthority } from "./peer-roster.ts";
import type { BotRecord, OptionCardData } from "./store.ts";
import type { TeamSetupRequest, TeamSetupResult } from "../shared/team-setup.ts";
import type { DirectApply } from "./direct-apply.ts";

function harness(caps?: Record<string, { driverKind: string; agentsMcp: boolean }>, newBotApproval?: () => "ask" | "auto" | "full" | undefined) {
  const bots: BotRecord[] = [];
  const messages: Array<{ id: string; role?: string; card?: OptionCardData }> = [];
  const teams = ["", "Work", "Engineering", "Private"];
  const bot = (id: string, overrides: Partial<BotRecord> = {}) => {
    const value: BotRecord = { id, threadId: `${id}-thread`, name: id, title: "", description: "", soul: "", section: "Work",
      notifications: true, color: "blue", unread: false, createdAt: 1, resumeCursors: {}, modelSelection: { instanceId: "claude", model: "sonnet" },
      ...overrides };
    bots.push(value); return value;
  };
  const chief = bot("Clive", { chiefOfStaff: true, managedSections: ["Engineering"] });
  const peer = bot("Ada");
  const apply = vi.fn((request: TeamSetupRequest, _approval?: string, mcpOptIns?: ReadonlyMap<string, readonly string[]>): TeamSetupResult => {
    const result: TeamSetupResult = { state: "applied", newTeams: request.newTeams, bots: request.operations.map((op) => {
      const target = bots.find((item) => item.id === op.botId) ?? bot(op.botId);
      Object.assign(target, op.fields);
      if (op.fields.mcpServers !== undefined) {
        if (!Array.isArray(target.mcpServers)) delete target.mcpServers;
        const picks = mcpOptIns?.get(target.id);
        if (picks?.length) target.mcpOptIns = [...picks]; else delete target.mcpOptIns;
      }
      return { id: target.id, name: target.name, action: op.action === "create" ? "created" : "updated" };
    }) };
    chief.lastTeamSetupReceipt = { requestId: request.requestId, result }; return result;
  });
  const store = { bots, bot: (id: string) => bots.find((item) => item.id === id), messagesFor: () => messages,
    appendMessage: (_thread: string, input: { card: OptionCardData }) => { const message = { id: `message-${messages.length}`, card: input.card }; messages.push(message); return message; },
    patchMessage: (_thread: string, id: string, patch: { card: OptionCardData }) => { const message = messages.find((item) => item.id === id); if (!message) return null; Object.assign(message, patch); return message; },
    applyTeamSetup: apply,
    patchBot: (id: string, patch: Partial<BotRecord>) => Object.assign(bots.find((item) => item.id === id)!, patch),
  };
  let sourceExists = true;
  const deletionRefusal = vi.fn((_id: string): string | null => null);
  const deleteBot = vi.fn(async (id: string, revalidate: () => void, request?: TeamSetupRequest): Promise<string | void> => {
    revalidate();
    const refusal = deletionRefusal(id);
    if (refusal) throw new TeamSetupError(refusal, 409);
    const target = bots.find((item) => item.id === id)!;
    if (request) chief.lastTeamSetupReceipt = { requestId: request.requestId, result: { state: "applied", bots: [{ id, name: target.name, action: "deleted" }], newTeams: [] } };
    bots.splice(bots.indexOf(target), 1);
  });
  // null: a Cloud turn its owner did not drive, the one place the owner still confirms team setup on a card.
  const autoApply = vi.fn((): DirectApply | null => null);
  const targetBusy = vi.fn((id: string, _sourceThreadId?: string) => Boolean(store.bot(id)?.busy));
  const validateChange = vi.fn();
  const canPersist = vi.fn((): { ok: true } | { ok: false; status: number; error: string } => ({ ok: true }));
  const selectedOnly = new Set<string>();
  const service = new TeamSetupRequestService({ store, teams: () => teams, maxBots: 100, hasTeamAuthority,
    canPersist, ownsThread: () => sourceExists, targetBusy, deleteBot, deletionRefusal, autoApply, validateChange,
    mcpServerProblem: (name, botId) => {
      const servers: Record<string, { bot?: string }> = { hindsight: {}, linear: {}, vinted: {}, "clive-notes": { bot: "Clive" },
        ...Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`server${i}`, {}])) };
      if (!servers[name]) return "no such server";
      return !servers[name].bot || servers[name].bot === botId ? null : "that server belongs to another bot";
    },
    selectedOnly: (name) => selectedOnly.has(name),
    validateModel: (selection, current) => {
      if (!({ claude: ["sonnet", "opus"], codex: ["gpt-fixture"] }[selection.instanceId]?.includes(selection.model))) return "Model is not in the current catalog";
      return current?.approvalMode === "full" && selection.instanceId !== current.modelSelection.instanceId ? "Existing permissions are incompatible" : null;
    },
    ...(caps ? { driverCapabilities: (instanceId: string) => caps[instanceId] } : {}), ...(newBotApproval ? { newBotApproval } : {}),
  });
  const propose = (operations: unknown[], newTeams: string[] = []) => service.propose({ botId: chief.id, threadId: chief.threadId, plan: { reason: "Requested specialist setup", operations, newTeams } });
  const submit = (operations: unknown[], newTeams: string[] = []) => service.submit({ botId: chief.id, threadId: chief.threadId, plan: { reason: "Requested specialist setup", operations, newTeams } });
  const resolve = (requestId: string, behavior = "allow") => service.resolve({ botId: chief.id, threadId: chief.threadId, requestId, behavior });
  return { service, store, chief, peer, bot, teams, propose, submit, resolve, apply, selectedOnly, deleteBot, deletionRefusal, messages, autoApply, targetBusy, validateChange, canPersist, removeSource: () => { sourceExists = false; } };
}
const specialist = (key: string, section: string, modelSelection = { instanceId: "claude", model: "sonnet" }) => ({ action: "create", key,
  fields: { name: key, title: "Specialist", soul: "Finish the assigned work.", section, modelSelection } });

describe("reviewed Chief team setup", () => {
  it("applies a reviewed setup with the saved New bot level for the bots it creates", async () => {
    const h = harness(undefined, () => "auto");
    const request = h.propose([specialist("Analyst", "Engineering")]);
    expect((await h.resolve(request.requestId))?.result.state).toBe("applied");
    expect(h.apply).toHaveBeenCalledWith(expect.objectContaining({ requestId: request.requestId }), "auto", undefined);
  });

  it("reviews promotion in an authorized team without changing anything on denial", async () => {
    const h = harness(); h.peer.section = "Engineering";
    const before = structuredClone(h.store.bots);
    const request = h.propose([{ action: "update", botId: h.peer.id, fields: { chiefOfStaff: true } }]);
    expect(request.detail).toContain("Chief of Staff: No → Yes");
    expect(request.detail).toContain("May coordinate and configure bots in this department");
    expect(h.store.bots).toEqual(before);
    expect((await h.resolve(request.requestId, "deny"))?.result.state).toBe("denied");
    expect(h.store.bots).toEqual(before);
  });
  it("warns what an engine switch gains and loses beyond the label", () => {
    const h = harness({
      claude: { driverKind: "claudeAgent", agentsMcp: true },
      codex: { driverKind: "codex", agentsMcp: false },
    });
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { modelSelection: { instanceId: "codex", model: "gpt-fixture" } } }]);
    expect(card.detail).toContain("Default AI and model");
    expect(card.detail).toContain("Loses peer coordination and every team tool");
    expect(card.detail).toContain("coordinate_bots");
    expect(card.detail).toContain("Loses approval levels: edits.");
    expect(card.detail).toContain("Gains approval levels: custom.");
  });
  it("renders nothing extra for a model-only change on the same engine", () => {
    const h = harness({ claude: { driverKind: "claudeAgent", agentsMcp: true } });
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { modelSelection: { instanceId: "claude", model: "opus" } } }]);
    expect(card.detail).toContain("Default AI and model");
    expect(card.detail).not.toContain("peer coordination");
    expect(card.detail).not.toContain("approval levels");
  });
  it("explains at proposal time that a team listed as new already exists, instead of the stale-card message", async () => {
    const h = harness();
    const before = h.messages.length;
    expect(() => h.propose([specialist("Mira", "Private")], ["Private"]))
      .toThrow(/^Team "Private" already exists, so it can't be a new team\. That is the Private department, which Clive is not in charge of\. .*Nothing was proposed\.$/);
    expect(() => h.propose([specialist("Mira", "Engineering")], ["Engineering"]))
      .toThrow(/^Team "Engineering" already exists, so it can't be a new team\. Leave it out of newTeams and use it as an existing team\. Nothing was proposed\.$/);
    await expect(h.submit([specialist("Mira", "Private")], ["Private"])).rejects.toThrow(/already exists/);
    expect(h.messages.length).toBe(before);
  });
  it("creates a Chief in a new team and permits explicit replacement regardless of operation order", async () => {
    const h = harness();
    const next = specialist("Mira", "Research");
    const card = h.propose([{ ...next, fields: { ...next.fields, chiefOfStaff: true } }], ["Research"]);
    expect((await h.resolve(card.requestId))?.result.state).toBe("applied");
    expect(h.store.bots.find(bot => bot.name === "Mira")).toMatchObject({ chiefOfStaff: true, section: "Research" });
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { chiefOfStaff: true } }])).toThrow(/one Chief/);
    const replace = h.propose([
      { action: "update", botId: h.peer.id, fields: { chiefOfStaff: true } },
      { action: "update", botId: h.chief.id, fields: { chiefOfStaff: false } },
    ]);
    expect(replace.detail).toContain("Access to additional departments is removed");
    expect((await h.resolve(replace.requestId))?.result.state).toBe("applied");
    expect(h.chief.chiefOfStaff).toBe(false);
    expect(h.peer.chiefOfStaff).toBe(true);
    expect((await h.resolve(replace.requestId))?.duplicate).toBe(true);
  });
  it.each(["conflict", "scope", "busy", "revision"])("cancels promotion after a %s change without partial mutation", async change => {
    const h = harness(); h.peer.section = "Engineering";
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { chiefOfStaff: true } }]);
    if (change === "conflict") h.bot("New Chief", { section: "Engineering", chiefOfStaff: true });
    if (change === "scope") h.chief.managedSections = [];
    if (change === "busy") h.peer.busy = true;
    if (change === "revision") h.peer.chiefOfStaff = true;
    const before = structuredClone(h.store.bots);
    expect((await h.resolve(card.requestId))?.result.state).toBe("cancelled");
    expect(h.store.bots).toEqual(before);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it("rejects malformed leadership and promotion outside the team", () => {
    const h = harness();
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { chiefOfStaff: "true" } }])).toThrow();
    h.peer.section = "Private";
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { chiefOfStaff: true } }])).toThrow(/Private department, which Clive is not in charge of/);
    h.peer.section = "Engineering";
    h.chief.chiefOfStaff = false;
    expect(() => h.propose([{ action: "update", botId: h.chief.id, fields: { chiefOfStaff: true } }])).toThrow(/Only an active Chief/);
    expect(h.messages).toHaveLength(0);
  });
  it("does not advertise new team access for a Chief being demoted in the same plan", () => {
    const h = harness();
    const card = h.propose([specialist("Mira", "Research"), { action: "update", botId: h.chief.id, fields: { chiefOfStaff: false } }], ["Research"]);
    expect(card.detail).toContain('Create departments: "Research"');
    expect(card.detail).not.toContain("Authorize @Clive");
  });
  it("shows what stays owner-owned after creation on create cards, and keeps update cards lean", () => {
    const h = harness();
    const create = h.propose([specialist("Mira", "Work")]);
    expect(create.detail).toContain("New bots stay owner-owned after creation: the same connected apps as @Clive, the workspace's default access level, a private workspace by default, avatar untouched.");
    expect(create.detail).toContain("Existing execution permissions are unchanged.");
    const update = h.propose([{ action: "update", botId: h.peer.id, fields: { title: "Research lead" } }]);
    expect(update.detail).not.toContain("owner-owned");
    expect(update.detail).toContain("Existing execution permissions are unchanged.");
  });
  it("accepts a working folder on create only, with the profile path's exact validation copy", () => {
    const h = harness();
    const mira = specialist("Mira", "Work");
    const folder = mkdtempSync(join(tmpdir(), "omb-team-cwd-"));
    const withFolder = h.propose([{ ...mira, fields: { ...mira.fields, cwd: folder } }]);
    expect(withFolder.detail).toContain(`Working folder: "${folder}"`);
    expect(() => h.propose([{ ...mira, fields: { ...mira.fields, cwd: "relative/path" } }]))
      .toThrow("working folder must be an absolute path");
    expect(() => h.propose([{ ...mira, fields: { ...mira.fields, cwd: join(folder, "missing") } }]))
      .toThrow(`that folder doesn't exist: ${join(folder, "missing")}`);
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { cwd: folder } }]))
      .toThrow("A working folder can only be chosen when creating a bot; propose_profile changes it later");
  });
  it("carries a model variant through the plan instead of dropping it", () => {
    const h = harness();
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { modelSelection: { instanceId: "claude", model: "sonnet", variant: "stable" } } }]);
    expect(card.detail).toContain("Default AI and model:");
    expect(card.detail).toContain("claude/sonnet (no variant) → claude/sonnet (variant stable)");
  });
  it("coalesces each bot's fields into one review and applies once with a durable receipt", async () => {
    const h = harness();
    const request = h.propose([
      { action: "update", botId: h.peer.id, fields: { title: "Research lead" } },
      { action: "update", botId: h.peer.id, fields: { soul: "Verify sources.", modelSelection: { instanceId: "codex", model: "gpt-fixture" } } },
    ]);
    expect(h.messages).toHaveLength(1);
    expect(request.title).toBe("Apply setup for 1 bot?");
    expect(h.messages[0].card?.teamSetupRequest?.operations).toHaveLength(1);
    expect(request.detail).toContain("Every existing thread keeps its current model and permissions");
    expect(h.peer.title).toBe("");
    expect((await h.resolve(request.requestId))?.result.state).toBe("applied");
    expect(h.peer).toMatchObject({ title: "Research lead", soul: "Verify sources.", modelSelection: { instanceId: "codex", model: "gpt-fixture" } });
    expect((await h.resolve(request.requestId))?.duplicate).toBe(true);
    expect(h.apply).toHaveBeenCalledTimes(1);
  });
  it("reviews Research, Engineering and Growth with multiple providers and explicit new-team access", async () => {
    const h = harness();
    const request = h.propose([specialist("Mira", "Research"), specialist("Patch", "Engineering", { instanceId: "codex", model: "gpt-fixture" }), specialist("Quill", "Growth")], ["Research", "Growth"]);
    expect(request.detail).toContain('Create departments: "Research", "Growth"');
    expect(request.detail).toContain("Authorize @Clive");
    expect(h.store.bots).toHaveLength(2);
    expect((await h.resolve(request.requestId))?.result.bots).toHaveLength(3);
  });
  it("denial leaves all bots and scopes unchanged and closes the card", async () => {
    const h = harness(); const before = structuredClone(h.store.bots);
    const request = h.propose([specialist("Mira", "Research")], ["Research"]);
    expect((await h.resolve(request.requestId, "deny"))?.result.state).toBe("denied");
    expect(h.store.bots).toEqual(before); expect(h.apply).not.toHaveBeenCalled();
    expect((await h.resolve(request.requestId))?.result.state).toBe("denied");
  });
  it.each(["approvalMode", "autoApprove", "managedSections", "peers", "composio", "cwd"])("rejects injected %s with no card", (field) => {
    const h = harness();
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { [field]: true } }])).toThrow();
    expect(h.messages).toHaveLength(0);
  });
  it("gives a bot more than 20 MCP servers, up to as many as the install holds", () => {
    const h = harness();
    const names = (count: number) => Array.from({ length: count }, (_, i) => `server${i}`);
    expect(h.propose([{ action: "update", botId: h.peer.id, fields: { mcpServers: names(30) } }]).requestId).toBeTruthy();
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { mcpServers: names(101) } }])).toThrow(/Select at most 100 MCP servers\./);
  });
  it("names where an unknown key is and what that level takes", () => {
    const h = harness();
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { model: "gpt" } }]))
      .toThrow(/^operations\.0\.fields: Unrecognized key: "model"\. It takes chiefOfStaff, name, title, description, soul, soulAppend, cwd, section, modelSelection, fallback, mcpServers, mascotBody, mascotExpression\.$/);
    expect(() => h.service.propose({ botId: h.chief.id, threadId: h.chief.threadId, plan: { reason: "Requested", operations: [{ action: "update", botId: h.peer.id, fields: { title: "Lead" } }], teams: [] } }))
      .toThrow(/^Unrecognized key: "teams"\. It takes reason, newTeams, renameTeams, deleteEmptyTeams, sectionOrder, operations\.$/);
  });
  it("names where a wrong action or a missing fields object is, for a model shown a shortened schema", () => {
    const h = harness();
    expect(() => h.propose([{ kind: "move", botId: h.peer.id, team: "Engineering" }]))
      .toThrow(/^operations\.0\.action: .+\. It takes action, key \(create\) or botId \(update\), fields\.$/);
    expect(() => h.propose([{ action: "update", botId: h.peer.id }]))
      .toThrow(/^operations\.0\.fields: .+\. It takes chiefOfStaff, name, title, description, soul, soulAppend, cwd, section, modelSelection, fallback, mcpServers, mascotBody, mascotExpression\.$/);
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { modelSelection: { instanceId: "codex" } } }]))
      .toThrow(/^operations\.0\.fields\.modelSelection\.model: .+\. It takes instanceId, model, effort, variant\.$/);
    expect(() => h.service.propose({ botId: h.chief.id, threadId: h.chief.threadId, plan: { operations: [{ action: "update", botId: h.peer.id, fields: { title: "Lead" } }] } }))
      .toThrow(/^reason: .+\. It takes reason, newTeams, renameTeams, deleteEmptyTeams, sectionOrder, operations\.$/);
    expect(() => h.service.propose({ botId: h.chief.id, threadId: h.chief.threadId, plan: { reason: "Rename", renameTeams: [{ old: "Work", to: "Ops" }] } }))
      .toThrow(/It takes from, to\.$/);
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { section: "x".repeat(61) } }])).toThrow(/^operations\.0\.fields\.section: [^.]+$/);
  });
  it("rejects unknown models, foreign teams, missing specialists and duplicate names", () => {
    const h = harness();
    expect(() => h.propose([specialist("Mira", "Engineering", { instanceId: "codex", model: "made-up" })])).toThrow(/catalog/);
    expect(() => h.propose([specialist("Mira", "Private")])).toThrow(/Private department, which Clive is not in charge of/);
    expect(() => h.propose([specialist("Mira", "Private")], ["Private"])).toThrow(/exists/);
    expect(() => h.propose([specialist("Mira", "Engineering")], ["Growth"])).toThrow(/needs a specialist/);
    expect(() => h.propose([specialist("Ada", "Work")])).toThrow(/already exists/);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it.each(["target", "chief", "team", "scope", "busy", "source"])("cancels a %s change while the review was open, without any batch mutation", async (change) => {
    const h = harness();
    const request = h.propose([{ action: "update", botId: h.peer.id, fields: { title: "Researcher", section: "Engineering" } }, specialist("Mira", "Research")], ["Research"]);
    if (change === "target") h.peer.title = "newer user edit";
    if (change === "chief") h.chief.chiefOfStaff = false;
    if (change === "team") h.teams.push("Research");
    if (change === "scope") h.chief.managedSections = [];
    if (change === "busy") h.peer.busy = true;
    if (change === "source") h.removeSource();
    const before = structuredClone(h.store.bots);
    expect((await h.resolve(request.requestId))?.result.state).toBe("cancelled");
    expect(h.store.bots).toEqual(before); expect(h.apply).not.toHaveBeenCalled();
    expect(h.messages[0].card?.expired).toBe(true);
    expect(h.messages[0].card?.options).toEqual([]);
    expect(h.messages[0].card?.answered).toBeUndefined();
    expect(h.messages[0].card?.held).toBeTruthy();
  });
  it("applies a one-field plan despite unrelated drift on the target and the Chief", async () => {
    const h = harness();
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { modelSelection: { instanceId: "codex", model: "gpt-fixture" } } }]);
    h.peer.soul = "newer user edit";
    h.peer.description = "also newer";
    h.chief.title = "Renamed meanwhile";
    expect((await h.resolve(card.requestId))?.result.state).toBe("applied");
    expect(h.peer.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fixture" });
    expect(h.peer.soul).toBe("newer user edit");
    expect(h.chief.title).toBe("Renamed meanwhile");
  });
  it("still cancels when a field the plan touches drifts, on the target and on the Chief", async () => {
    const h = harness();
    const target = h.propose([{ action: "update", botId: h.peer.id, fields: { modelSelection: { instanceId: "codex", model: "gpt-fixture" } } }]);
    h.peer.modelSelection = { instanceId: "claude", model: "opus" };
    expect((await h.resolve(target.requestId))?.result).toMatchObject({ state: "cancelled", error: "@Ada changed. This setup was cancelled; review a new proposal." });
    const chief = h.propose([{ action: "update", botId: h.chief.id, fields: { title: "Chief of Staff" } }]);
    h.chief.title = "Owner renamed the Chief";
    expect((await h.resolve(chief.requestId))?.result).toMatchObject({ state: "cancelled", error: "The Chief's settings changed. This setup was cancelled; review a new proposal." });
    expect(h.apply).not.toHaveBeenCalled();
  });
  it("keeps a plan that never touches the Chief valid across the Chief's own drift", async () => {
    const h = harness();
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { title: "Researcher" } }]);
    h.chief.soul = "Chief drifted elsewhere";
    h.chief.modelSelection = { instanceId: "codex", model: "gpt-fixture" };
    expect((await h.resolve(card.requestId))?.result.state).toBe("applied");
    expect(h.peer.title).toBe("Researcher");
  });
  it("cancels when the section a card displayed moves, even though the plan did not change it", async () => {
    const h = harness();
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { title: "Researcher" } }]);
    h.peer.section = "Engineering";
    expect((await h.resolve(card.requestId))?.result).toMatchObject({ state: "cancelled", error: "@Ada changed. This setup was cancelled; review a new proposal." });
    expect(h.apply).not.toHaveBeenCalled();
  });
  it("preserves existing elevated permissions", () => {
    const h = harness(); h.peer.approvalMode = "full";
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { modelSelection: { instanceId: "codex", model: "gpt-fixture" } } }])).toThrow(/incompatible/);
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { fallback: [{ instanceId: "codex", model: "gpt-fixture" }] } }])).toThrow(/incompatible/);
  });
  it("routes separately confirmed deletion through lifecycle guards once and never permits self-deletion", async () => {
    const h = harness();
    expect(() => h.service.proposeDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.chief.id, reason: "remove" })).toThrow(/authorized/);
    const request = h.service.proposeDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.peer.id, reason: "User asked to remove Ada" });
    expect(request.detail).toContain("Permanently removes this bot");
    expect(h.deleteBot).not.toHaveBeenCalled();
    expect((await h.resolve(request.requestId))?.result.bots).toEqual([{ id: h.peer.id, name: "Ada", action: "deleted" }]);
    await h.resolve(request.requestId); expect(h.deleteBot).toHaveBeenCalledTimes(1);
  });
  it("keeps a cleanup warning on the approved deletion and its saved card", async () => {
    const h = harness();
    const remove = h.deleteBot.getMockImplementation()!;
    const warning = "The working folder could not be removed";
    h.deleteBot.mockImplementation(async (...args) => { await remove(...args); return warning; });
    const request = h.service.proposeDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.peer.id, reason: "remove" });
    const expected = { state: "applied", error: warning };
    expect((await h.resolve(request.requestId))?.result).toMatchObject(expected);
    expect(h.messages[0].card).toMatchObject({ answered: "allow", held: warning });
    expect(await h.resolve(request.requestId)).toMatchObject({ duplicate: true, result: expected });
    expect(h.deleteBot).toHaveBeenCalledTimes(1);
  });

  it("recovers the cleanup warning if the approval card was never saved", async () => {
    const h = harness();
    const proposal = h.service.proposeDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.peer.id, reason: "remove" });
    const request = h.messages[0].card!.teamSetupRequest!;
    const warning = "The working folder could not be removed";
    await h.deleteBot(h.peer.id, () => {}, request);
    h.service.recordDeletionNotice(request, warning);
    expect(h.messages[0].card!.answered).toBeUndefined();
    expect((await h.resolve(proposal.requestId))?.result).toMatchObject({ state: "applied", error: warning });
    expect(h.messages[0].card).toMatchObject({ answered: "allow", held: warning });
    expect(h.deleteBot).toHaveBeenCalledTimes(1);

    const latest = { requestId: "another", result: { state: "applied" as const, newTeams: [], bots: [] } };
    h.chief.lastTeamSetupReceipt = latest;
    h.service.recordDeletionNotice(request, warning);
    expect(h.chief.lastTeamSetupReceipt).toBe(latest);
  });

  it("reports storage failure without claiming application", async () => {
    const h = harness(); h.apply.mockImplementation(() => { throw new Error("fixture disk full"); });
    const request = h.propose([specialist("Mira", "Work")]);
    expect((await h.resolve(request.requestId))?.result).toMatchObject({ state: "failed", bots: [], error: "fixture disk full" });
    expect(h.store.bots).toHaveLength(2);
  });
  it("enforces the persisted 60-character team and 100-grant boundaries", async () => {
    const h = harness(); const name = "T".repeat(60);
    expect(() => h.propose([specialist("Mira", name + "x")], [name + "x"])).toThrow();
    h.chief.managedSections = Array.from({ length: 99 }, (_, i) => `Team ${i}`);
    const card = h.propose([specialist("Mira", name)], [name]);
    expect((await h.resolve(card.requestId))?.result.state).toBe("applied");
    h.chief.managedSections.push("Last allowed team");
    expect(() => h.propose([specialist("Patch", "One too many")], ["One too many"])).toThrow(/100 additional/);
  });
  it("does not apply or resurrect a review closed by Stop", async () => {
    const h = harness(); const card = h.propose([specialist("Mira", "Work")]);
    Object.assign(h.messages[0].card!, { answered: "unavailable", dismissed: true });
    expect(await h.resolve(card.requestId)).toMatchObject({ result: { state: "cancelled" }, duplicate: true });
    expect(h.apply).not.toHaveBeenCalled();
  });
  it("puts a setup's change to a bot's instructions in that bot's history, where its Changes list can undo it", async () => {
    const h = harness();
    mkdirSync(botFolder(h.peer.id), { recursive: true });
    const request = h.propose([{ action: "update", botId: h.peer.id, fields: { soul: "Verify sources." } }]);
    expect((await h.resolve(request.requestId))?.result.state).toBe("applied");
    await flushProfileHistory(h.peer.id);
    expect(readHistory(h.peer.id).find((row) => row.field === "soul")).toMatchObject({ actor: "bot", via: "team-setup", before: "", after: "Verify sources.", canRestore: true });
  });

  it("renders a soul-only update as a SOUL.md line diff, not a JSON blob", () => {
    const h = harness(); h.peer.soul = "Verify sources.\nCheck citations.";
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { soul: "Verify sources.\nCheck citations and dates." } }]);
    expect(card.detail).toContain("SOUL.md (");
    expect(card.detail).toContain(" Verify sources.");
    expect(card.detail).toContain("-Check citations.");
    expect(card.detail).toContain("+Check citations and dates.");
    expect(card.detail).not.toContain('"soul":');
  });
  it("labels team-setup field changes with before and after like the profile card", () => {
    const h = harness(); h.peer.title = "Researcher";
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: {
      title: "Research lead", section: "Engineering", modelSelection: { instanceId: "codex", model: "gpt-fixture" },
    } }]);
    expect(card.detail).toContain('Title: "Researcher" → "Research lead"');
    expect(card.detail).toContain('Department: "Work" → "Engineering"');
    expect(card.detail).toContain("Default AI and model: claude/sonnet (no variant) → codex/gpt-fixture (no variant)");
  });
  it("shows the model variant on the current selection and its absence on the proposed one", () => {
    const h = harness();
    h.peer.modelSelection = { instanceId: "claude", model: "sonnet", variant: "high" };
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: {
      modelSelection: { instanceId: "codex", model: "gpt-fixture" },
    } }]);
    expect(card.detail).toContain("Default AI and model: claude/sonnet (variant high) → codex/gpt-fixture (no variant)");
  });

  it("switches the model of 40 existing bots in one setup, while still reviewing at most eight new bots", async () => {
    const h = harness();
    const team = Array.from({ length: 39 }, (_, index) => h.bot(`Worker${index}`));
    const switchModel = (bot: BotRecord) => ({ action: "update", botId: bot.id, fields: { modelSelection: { instanceId: "claude", model: "opus" } } });
    const card = h.propose([h.peer, ...team].map(switchModel));
    expect(card.title).toBe("Apply setup for 40 bots?");
    expect((await h.resolve(card.requestId))?.result.state).toBe("applied");
    expect([h.peer, ...team].every((bot) => bot.modelSelection.model === "opus")).toBe(true);
    expect(() => h.propose([h.peer, ...team, h.bot("Extra")].map(switchModel))).toThrow(/at most 40 bots/);
    expect(() => h.propose(Array.from({ length: 9 }, (_, index) => specialist(`New${index}`, "Work")))).toThrow(/at most 8 new bots/);
  });

  it("adds a rule to the end of each bot's instructions without restating them, with a diff and one Undo", async () => {
    const h = harness(); h.autoApply.mockReturnValue("level");
    h.peer.soul = "Verify sources.\n"; const blank = h.bot("Blank");
    const add = (bot: BotRecord) => ({ action: "update", botId: bot.id, fields: { soulAppend: "Reply in English." } });
    const preview = h.propose([add(h.peer), add(blank)]);
    expect(preview.detail).toContain(" Verify sources.");
    expect(preview.detail).toContain("+Reply in English.");
    const response = await h.submit([add(h.peer), add(blank)]);
    expect(response).toMatchObject({ state: "applied", applied: true });
    expect(h.peer.soul).toBe("Verify sources.\n\nReply in English.");
    expect(blank.soul).toBe("Reply in English.");
    const twice = h.propose([{ action: "update", botId: blank.id, fields: { soulAppend: "Be brief." } }, { action: "update", botId: blank.id, fields: { soulAppend: "Cite sources." } }]);
    expect(twice.detail).toContain("+Be brief.");
    expect(twice.detail).toContain("+Cite sources.");
    expect(await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: response.requestId })).toMatchObject({ state: "undone" });
    expect(h.peer.soul).toBe("Verify sources.\n");
    expect(blank.soul).toBe("");
  });

  it("refuses an added rule on a new bot, beside replacement instructions, or where re-saving would redact existing text", () => {
    const h = harness();
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { soul: "New.", soulAppend: "More." } }])).toThrow(/either soul or soulAppend/);
    expect(() => h.propose([{ ...specialist("Mira", "Work"), fields: { ...specialist("Mira", "Work").fields, soul: undefined, soulAppend: "More." } }])).toThrow(/soulAppend only adds to an existing bot/);
    const outsider = h.bot("Outsider", { section: "Private", soul: `Use key sk-${"b".repeat(24)} for the API.` });
    expect(() => h.propose([{ action: "update", botId: outsider.id, fields: { soulAppend: "More." } }])).toThrow(/Private/);
    h.peer.soul = `Use key sk-${"a".repeat(24)} for the API.`;
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { soulAppend: "More." } }])).toThrow(/credential-like text/);
    // Clean on its own, but the added rule completes a pattern that reaches back into the existing text.
    h.peer.soul = "Paste keys after -----BEGIN RSA PRIVATE KEY----- and keep them out of chat.";
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { soulAppend: "Stop at -----END RSA PRIVATE KEY-----." } }])).toThrow(/credential-like text/);
  });
});

describe("team setup that applies on its own", () => {
  it("applies authorized leadership under Full Access with an explicit receipt", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.peer.section = "Engineering";
    const response = await h.submit([{ action: "update", botId: h.peer.id, fields: { chiefOfStaff: true } }]);
    expect(response).toMatchObject({ applied: true, state: "applied" });
    expect(response.detail).toContain("Chief of Staff: No → Yes");
    expect(h.peer.chiefOfStaff).toBe(true);
    expect(h.peer.managedSections).toBeUndefined();
  });
  it("creates and updates immediately with one settled receipt and an explicit result", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    const append = vi.spyOn(h.store, "appendMessage");
    const response = await h.submit([specialist("Mira", "Research"), { action: "update", botId: h.peer.id, fields: { title: "Research lead" } }], ["Research"]);
    expect(response).toMatchObject({ applied: true, state: "applied", result: { state: "applied", newTeams: ["Research"], bots: [
      { name: "Mira", action: "created" }, { name: "Ada", action: "updated" },
    ] } });
    expect(h.autoApply).toHaveBeenCalledWith(h.chief.id, h.chief.threadId);
    expect(h.peer.title).toBe("Research lead");
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.messages).toHaveLength(1);
    // Applied on its own: nobody's answer, so the Chief's conversation stays the owner's alone.
    expect(append.mock.calls[0][1].card).toMatchObject({ answered: "allow", autoApplied: true, options: [], teamSetupRequest: { resumed: true, result: { state: "applied" } } });
    expect(h.messages.some(({ card }) => card && !card.answered && !card.dismissed)).toBe(false);
    expect(await h.resolve(response.requestId)).toMatchObject({ duplicate: true, result: { state: "applied" } });
    expect(h.apply).toHaveBeenCalledTimes(1);
  });

  it("waits on the owner's card when the turn is not the owner's, and applies only after their answer", async () => {
    const h = harness(); h.chief.approvalMode = "full";
    const response = await h.submit([specialist("Mira", "Work")]);
    expect(response).toMatchObject({ applied: false, state: "pending" });
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.messages[0].card?.answered).toBeUndefined();
    expect(h.messages[0].card?.options).toEqual(["Apply setup", "Cancel"]);
    expect(await h.resolve(response.requestId)).toMatchObject({ duplicate: false, result: { state: "applied" } });
    expect(await h.resolve(response.requestId)).toMatchObject({ duplicate: true, result: { state: "applied" } });
    expect(h.apply).toHaveBeenCalledTimes(1);
  });

  it("waits on the card at Full access when it changes or deletes a bot seen by fewer people than the Chief", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.peer.visibility = { people: ["ada@example.test"] };
    const response = await h.submit([{ action: "update", botId: h.peer.id, fields: { title: "Research lead" } }]);
    expect(response).toMatchObject({ applied: false, state: "pending" });
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.messages[0].card?.options).toEqual(["Apply setup", "Cancel"]);
    expect(await h.resolve(response.requestId)).toMatchObject({ duplicate: false, result: { state: "applied" } });
    expect(h.peer.title).toBe("Research lead");
    const deletion = await h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.peer.id, reason: "User requested deletion" });
    expect(deletion).toMatchObject({ applied: false, state: "pending" });
    expect(h.deleteBot).not.toHaveBeenCalled();
  });

  it("applies at Full access a change to a bot everyone who sees the Chief also sees, and new bots", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    h.chief.visibility = { people: ["ada@example.test"] }; h.peer.visibility = { people: ["ada@example.test", "bo@example.test"] };
    const response = await h.submit([specialist("Mira", "Work"), { action: "update", botId: h.peer.id, fields: { title: "Research lead" } }]);
    expect(response).toMatchObject({ applied: true, state: "applied" });
  });

  it("deletes through the same guarded lifecycle without publishing a pending confirmation", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    const response = await h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.peer.id, reason: "User requested deletion" });
    expect(response).toMatchObject({ state: "applied", applied: true, result: { bots: [{ id: h.peer.id, name: "Ada", action: "deleted" }] } });
    expect(h.store.bot(h.peer.id)).toBeUndefined();
    expect(h.messages[0].card).toMatchObject({ answered: "allow", options: [], teamSetupRequest: { resumed: true } });
    expect(await h.resolve(response.requestId)).toMatchObject({ duplicate: true, result: { state: "applied" } });
    expect(h.deleteBot).toHaveBeenCalledTimes(1);
  });

  it("does not apply setup or start deletion with an expired invocation", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    const canCommit = vi.fn(() => false);
    const source = { botId: h.chief.id, threadId: h.chief.threadId, canCommit };
    expect(await h.service.submit({ ...source, plan: { reason: "Requested setup", operations: [specialist("Mira", "Work")] } }))
      .toMatchObject({ state: "cancelled", applied: false, result: { error: expect.stringContaining("turn has expired") } });
    expect(await h.service.submitDeletion({ ...source, targetBotId: h.peer.id, reason: "remove" }))
      .toMatchObject({ state: "cancelled", applied: false, result: { error: expect.stringContaining("turn has expired") } });
    expect(h.apply).not.toHaveBeenCalled(); expect(h.deleteBot).not.toHaveBeenCalled();
    expect(h.store.bots).toHaveLength(2);
    expect(h.messages.every(({ card }) => card?.expired === true && card.options.length === 0)).toBe(true);
    expect(h.messages.every(({ card }) => !("canCommit" in card!.teamSetupRequest!))).toBe(true);
  });

  it.each(["stopped", "replaced"])("cancels deletion when its invocation is %s during lifecycle checks", async (change) => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    let generation: string | undefined = "original";
    let resume!: () => void;
    const inventory = new Promise<void>((resolve) => { resume = resolve; });
    const remove = h.deleteBot.getMockImplementation()!;
    h.deleteBot.mockImplementation(async (...parameters) => {
      parameters[1]();
      await inventory;
      await remove(...parameters);
    });
    const pending = h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId,
      targetBotId: h.peer.id, reason: "remove", canCommit: () => generation === "original" });
    expect(h.deleteBot).toHaveBeenCalledTimes(1);
    expect(h.store.bot(h.peer.id)).toBe(h.peer);
    generation = change === "stopped" ? undefined : "replacement";
    resume();
    const response = await pending;
    expect(response).toMatchObject({ state: "cancelled", applied: false, result: { error: expect.stringContaining("turn has expired") } });
    expect(h.store.bot(h.peer.id)).toBe(h.peer);
    expect(h.chief.lastTeamSetupReceipt).toBeUndefined();
    expect(await h.resolve(response.requestId)).toMatchObject({ duplicate: true, result: { state: "cancelled" } });
    expect(h.deleteBot).toHaveBeenCalledTimes(1);
  });

  it("preserves saved deletion when its invocation expires during post-commit cleanup", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    let active = true;
    let resume!: () => void;
    const cleanup = new Promise<void>((resolve) => { resume = resolve; });
    const remove = h.deleteBot.getMockImplementation()!;
    h.deleteBot.mockImplementation(async (...parameters) => {
      await remove(...parameters);
      await cleanup;
      parameters[1]();
    });
    const pending = h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId,
      targetBotId: h.peer.id, reason: "remove", canCommit: () => active });
    expect(h.store.bot(h.peer.id)).toBeUndefined();
    active = false;
    resume();
    const response = await pending;
    expect(response).toMatchObject({ state: "applied", applied: true, result: {
      bots: [{ id: h.peer.id, action: "deleted" }], error: expect.stringContaining("changes were saved"),
    } });
    expect(await h.resolve(response.requestId)).toMatchObject({ duplicate: true, result: { state: "applied" } });
    expect(h.deleteBot).toHaveBeenCalledTimes(1);
  });

  it("does not retain the invocation lease on the owner's card", async () => {
    const h = harness(); let active = true;
    const response = await h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId,
      targetBotId: h.peer.id, reason: "remove", canCommit: () => active });
    expect(response.state).toBe("pending");
    expect(h.messages[0].card?.teamSetupRequest).not.toHaveProperty("canCommit");
    active = false;
    expect(await h.resolve(response.requestId)).toMatchObject({ result: { state: "applied" } });
    expect(h.deleteBot).toHaveBeenCalledTimes(1);
  });

  it("exempts only the requesting self-update turn, not siblings or other bots", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.chief.busy = true;
    h.targetBusy.mockImplementation((id, sourceThreadId) => Boolean(h.store.bot(id)?.busy) && sourceThreadId !== h.chief.threadId);
    expect(await h.submit([{ action: "update", botId: h.chief.id, fields: { title: "Updated Chief" } }])).toMatchObject({ state: "applied" });
    expect(h.targetBusy).toHaveBeenCalledWith(h.chief.id, h.chief.threadId);
    h.targetBusy.mockReturnValue(true);
    expect(await h.submit([{ action: "update", botId: h.chief.id, fields: { title: "Must not apply" } }])).toMatchObject({ state: "cancelled", applied: false });
    expect(h.chief.title).toBe("Updated Chief");
    h.peer.busy = true;
    await expect(h.submit([{ action: "update", botId: h.peer.id, fields: { title: "Must not apply" } }])).rejects.toThrow(/Stop @Ada/);
    expect(h.targetBusy).toHaveBeenCalledWith(h.peer.id, undefined);
    expect(h.apply).toHaveBeenCalledTimes(1);
  });

  it("names the department and the setting that unlocks it when a bot is outside the Chief's departments", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    const outsider = h.bot("Rex", { section: "Private" });
    const unlock = 'which Clive is not in charge of. Only the person can add a department, in Clive\'s bot settings, Permissions, "Also in charge of".';
    await expect(h.submit([{ action: "update", botId: outsider.id, fields: { title: "Must not apply" } }])).rejects.toThrow(`@Rex is in the Private department, ${unlock}`);
    await expect(h.submit([{ action: "update", botId: h.peer.id, fields: { section: "Private" } }])).rejects.toThrow(`That is the Private department, ${unlock}`);
    await expect(h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: outsider.id, reason: "remove" })).rejects.toThrow(`@Rex is in the Private department, ${unlock}`);
    expect(outsider.title).toBe(""); expect(h.peer.section).toBe("Work");
    expect(h.messages).toHaveLength(0); expect(h.apply).not.toHaveBeenCalled(); expect(h.deleteBot).not.toHaveBeenCalled();
  });

  it("retains model, scope, source, permission-field and deletion safety checks", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    await expect(h.submit([specialist("Mira", "Private")])).rejects.toThrow(/Private department, which Clive is not in charge of/);
    await expect(h.submit([specialist("Mira", "Work", { instanceId: "claude", model: "unknown" })])).rejects.toThrow(/catalog/);
    await expect(h.submit([{ action: "update", botId: h.peer.id, fields: { approvalMode: "full" } }])).rejects.toThrow();
    await expect(h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.chief.id, reason: "remove" })).rejects.toThrow(/authorized/);
    h.peer.busy = true;
    await expect(h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.peer.id, reason: "remove" })).rejects.toThrow(/working/);
    h.removeSource();
    await expect(h.submit([specialist("Mira", "Work")])).rejects.toThrow(/conversation/);
    expect(h.messages).toHaveLength(0); expect(h.apply).not.toHaveBeenCalled(); expect(h.deleteBot).not.toHaveBeenCalled();
  });

  it("keeps shared-computer change guards and rechecks the grant before mutation", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    h.validateChange.mockImplementation(() => { throw new TeamSetupError("Team computer is in use", 409); });
    expect(await h.submit([{ action: "update", botId: h.peer.id, fields: { section: "Engineering" } }])).toMatchObject({ state: "cancelled", applied: false, result: { error: "Team computer is in use" } });
    expect(h.validateChange).toHaveBeenCalledWith(h.peer, expect.objectContaining({ section: "Engineering" }));
    h.autoApply.mockReset().mockReturnValueOnce("level").mockReturnValue(null);
    expect(await h.submit([specialist("Mira", "Work")])).toMatchObject({ state: "cancelled", applied: false, result: { error: expect.stringContaining("on its own") } });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("returns failure without an approval card or success claim when storage fails", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    h.apply.mockImplementation(() => { throw new Error("fixture disk full"); });
    const response = await h.submit([specialist("Mira", "Work")]);
    expect(response).toMatchObject({ state: "failed", applied: false, result: { state: "failed", bots: [], error: "fixture disk full" } });
    expect(h.store.bots).toHaveLength(2);
    expect(h.messages[0].card).toMatchObject({ expired: true, options: [], teamSetupRequest: { resumed: true } });
    expect(await h.resolve(response.requestId)).toMatchObject({ duplicate: true, result: { state: "failed" } });
    expect(h.apply).toHaveBeenCalledTimes(1);
  });

  it("distinguishes an unapplied deletion failure from saved deletion with cleanup failure", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    const args = { botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.peer.id, reason: "remove" };
    const remove = h.deleteBot.getMockImplementation()!;
    h.deleteBot.mockImplementation(async () => { throw new Error("fixture write failed"); });
    expect(await h.service.submitDeletion(args)).toMatchObject({ state: "failed", applied: false });
    expect(h.store.bot(h.peer.id)).toBe(h.peer);
    h.deleteBot.mockImplementation(async (...parameters) => { await remove(...parameters); throw new Error("fixture cleanup failed"); });
    expect(await h.service.submitDeletion(args)).toMatchObject({ state: "applied", applied: true, result: { error: expect.stringContaining("cleanup needs attention") } });
    expect(h.store.bot(h.peer.id)).toBeUndefined();
  });

  it("preserves an applied result when only writing its settled chat receipt fails", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    vi.spyOn(h.store, "appendMessage").mockImplementation(() => { throw new Error("fixture transcript write failed"); });
    expect(await h.submit([specialist("Mira", "Work")])).toMatchObject({ state: "applied", applied: true, result: { error: expect.stringContaining("could not be added") } });
    expect(h.chief.lastTeamSetupReceipt?.result.state).toBe("applied");
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.messages).toHaveLength(0);
  });
});

describe("a bot's MCP servers in team setup", () => {
  it("applies under Full Access like the plan's other changes, and Undo gives back every enabled server", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    const response = await h.submit([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["linear", "hindsight", "linear"] } }]);
    expect(response).toMatchObject({ applied: true, state: "applied" });
    expect(response.detail).toContain("MCP servers it can use: every enabled server → linear, hindsight");
    expect(response.detail).toContain("Other execution permissions are unchanged.");
    expect(h.peer.mcpServers).toEqual(["linear", "hindsight"]);
    expect(await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: response.requestId })).toMatchObject({ state: "undone" });
    expect(Array.isArray(h.apply.mock.calls.at(-1)![0].operations[0].fields.mcpServers)).toBe(false);
  });
  const setup = async (h: ReturnType<typeof harness>, mcpServers: string[]) => {
    const { requestId, applied } = await h.submit([{ action: "update", botId: h.peer.id, fields: { mcpServers } }]);
    expect(applied).toBe(true);
    return requestId;
  };
  const undo = (h: ReturnType<typeof harness>, requestId: string) => h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId });
  const selection = (bot: BotRecord) => ({ mcpServers: bot.mcpServers, mcpOptIns: bot.mcpOptIns });
  it("leaves the servers a bot was picked for beside its new list, and Undo gives them back", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.selectedOnly.add("vinted");
    h.peer.mcpOptIns = ["vinted"];
    const requestId = await setup(h, ["linear"]);
    expect(selection(h.peer)).toEqual({ mcpServers: ["linear"], mcpOptIns: ["vinted"] });
    expect(await undo(h, requestId)).toMatchObject({ state: "undone" });
    expect(selection(h.peer)).toEqual({ mcpServers: undefined, mcpOptIns: ["vinted"] });
    expect(h.messages[0].card?.held).toBeUndefined();
  });
  it("gives a bot back a list that named a selected-only server while the bot is still picked for it", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.selectedOnly.add("vinted");
    h.peer.mcpServers = ["linear", "vinted"];
    const requestId = await setup(h, ["hindsight"]);
    expect(await undo(h, requestId)).toMatchObject({ state: "undone" });
    expect(selection(h.peer)).toEqual({ mcpServers: ["linear", "vinted"], mcpOptIns: undefined });
    expect(h.messages[0].card?.held).toBeUndefined();
  });
  it.each([
    ["its list", { mcpServers: ["linear", "vinted"] }, { mcpServers: ["linear"], mcpOptIns: undefined }],
    ["its picks", { mcpOptIns: ["vinted", "airtable"] }, { mcpServers: undefined, mcpOptIns: ["airtable"] }],
  ])("does not give back a server from %s once other bots were chosen for it, and the card says so", async (_label, before, after) => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.selectedOnly.add("vinted").add("airtable");
    Object.assign(h.peer, before);
    const requestId = await setup(h, ["hindsight"]);
    h.peer.mcpOptIns = h.peer.mcpOptIns?.filter((name) => name !== "vinted");
    expect(await undo(h, requestId)).toMatchObject({ state: "undone" });
    expect(selection(h.peer)).toEqual(after);
    expect(h.messages[0].card).toMatchObject({ undone: true, held: "@Ada did not get vinted back: after this setup that server was replaced or its bots were chosen again." });
  });
  it("undoes two setups of one bot, the later one first", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.selectedOnly.add("vinted");
    h.peer.mcpOptIns = ["vinted"];
    const first = await setup(h, ["linear"]), second = await setup(h, ["hindsight"]);
    expect(await undo(h, first)).toMatchObject({ state: "invalid", stale: true });
    expect(await undo(h, second)).toMatchObject({ state: "undone" });
    expect(selection(h.peer)).toEqual({ mcpServers: ["linear"], mcpOptIns: ["vinted"] });
    expect(await undo(h, first)).toMatchObject({ state: "undone" });
    expect(selection(h.peer)).toEqual({ mcpServers: undefined, mcpOptIns: ["vinted"] });
  });
  it("finishes an Undo that put the servers back and then could not note it", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.selectedOnly.add("vinted");
    h.peer.mcpOptIns = ["vinted"];
    const requestId = await setup(h, ["linear"]);
    vi.spyOn(h.store, "patchMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(undo(h, requestId)).rejects.toThrow("disk full");
    expect(selection(h.peer)).toEqual({ mcpServers: undefined, mcpOptIns: ["vinted"] });
    expect(h.messages[0].card?.undone).toBeUndefined();
    expect(await undo(h, requestId)).toMatchObject({ state: "undone" });
    expect(selection(h.peer)).toEqual({ mcpServers: undefined, mcpOptIns: ["vinted"] });
    expect(h.messages[0].card).toMatchObject({ undone: true });
  });
  it("leaves the picks a bot was given since a setup saved by a version that knew none", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access"); h.selectedOnly.add("vinted");
    const requestId = await setup(h, ["linear"]);
    const saved = h.messages[0].card!.teamSetupRequest!.undo!;
    delete saved.selections;
    for (const entry of saved.before) delete entry.mcpOptIns;
    delete h.peer.mcpServers;
    h.peer.mcpOptIns = ["vinted"];
    expect(await undo(h, requestId)).toMatchObject({ state: "undone" });
    expect(selection(h.peer)).toEqual({ mcpServers: undefined, mcpOptIns: ["vinted"] });
  });
  it("keeps no picks beside a list a person confirmed on the card, which has no Undo", async () => {
    const h = harness(); h.selectedOnly.add("vinted");
    h.peer.mcpOptIns = ["vinted"];
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["linear"] } }]);
    expect((await h.resolve(card.requestId))?.result.state).toBe("applied");
    expect(selection(h.peer)).toEqual({ mcpServers: ["linear"], mcpOptIns: undefined });
  });
  it("refuses Undo as stale when a bot's list moved while a bot the setup created was being deleted", async () => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    const { requestId } = await h.submit([specialist("Mira", "Work"), { action: "update", botId: h.peer.id, fields: { mcpServers: ["linear"] } }]);
    const remove = h.deleteBot.getMockImplementation()!;
    h.deleteBot.mockImplementationOnce(async (...args) => { await remove(...args); h.peer.mcpServers = ["linear", "hindsight"]; });
    expect(await undo(h, requestId)).toMatchObject({ state: "invalid", stale: true });
    expect(h.peer.mcpServers).toEqual(["linear", "hindsight"]);
    expect(h.messages[0].card?.undone).toBeUndefined();
  });
  it.each([
    ["the list", (bot: BotRecord) => { bot.mcpServers = ["linear", "hindsight"]; }],
    ["the grants", (bot: BotRecord) => { bot.mcpOptIns = ["vinted"]; delete bot.mcpServers; }],
  ])("refuses Undo as stale once %s moved after the setup, and changes nothing", async (_label, moved) => {
    const h = harness(); h.autoApply.mockReturnValue("full-access");
    const response = await h.submit([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["linear"] } }]);
    moved(h.peer);
    const before = structuredClone({ mcpServers: h.peer.mcpServers, mcpOptIns: h.peer.mcpOptIns });
    expect(await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: response.requestId })).toMatchObject({ state: "invalid", stale: true });
    expect({ mcpServers: h.peer.mcpServers, mcpOptIns: h.peer.mcpOptIns }).toEqual(before);
  });
  it("cancels a card when only the bot's grants changed after it was shown", async () => {
    const h = harness();
    h.peer.mcpOptIns = ["vinted"];
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["hindsight"] } }]);
    h.peer.mcpOptIns = [];
    expect((await h.resolve(card.requestId))?.result.state).toBe("cancelled");
    expect(h.peer.mcpServers).toBeUndefined();
  });
  it("waits on the person's card below Full Access, like the plan's other changes, then applies the list they confirmed", async () => {
    const h = harness();
    const response = await h.submit([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["hindsight"] } }]);
    expect(response).toMatchObject({ applied: false, state: "pending" });
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.messages[0].card?.options).toEqual(["Apply setup", "Cancel"]);
    expect(await h.resolve(response.requestId)).toMatchObject({ result: { state: "applied" } });
    expect(h.peer.mcpServers).toEqual(["hindsight"]);
  });
  it("cancels when the bot's list changed after the card was shown", async () => {
    const h = harness();
    const card = h.propose([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["hindsight"] } }]);
    h.peer.mcpServers = ["linear"];
    expect((await h.resolve(card.requestId))?.result.state).toBe("cancelled");
    expect(h.peer.mcpServers).toEqual(["linear"]);
  });
  it("sets the same ordered backup AIs on existing bots without changing their model or effort", async () => {
    const h = harness();
    h.peer.modelSelection = { instanceId: "claude", model: "sonnet", effort: "high" };
    h.peer.approvalMode = "ask";
    const backups = [{ instanceId: "codex", model: "gpt-fixture" }, { instanceId: "claude", model: "opus" }];
    const others = ["Bea", "Cara", "Drew", "Eden"].map((id) => h.bot(id, { modelSelection: { instanceId: "claude", model: "sonnet", effort: "high" }, approvalMode: "ask" }));
    const card = h.propose([h.peer, ...others].map((target) => ({ action: "update", botId: target.id, fields: { fallback: backups } })));
    expect(card.detail).toContain("Backup AIs, in order: none → codex/gpt-fixture, then claude/opus");
    expect((await h.resolve(card.requestId))?.result.state).toBe("applied");
    for (const target of [h.peer, ...others]) {
      expect(target.approvalMode).toBe("ask");
      expect(target.fallback).toEqual(backups);
      expect(target.modelSelection).toEqual({ instanceId: "claude", model: "sonnet", effort: "high" });
    }
  });

  it("rejects a backup list on a new bot, a duplicate entry, and a model that is not in the catalog", () => {
    const h = harness();
    const created = specialist("Mira", "Work");
    expect(() => h.propose([{ ...created, fields: { ...created.fields, fallback: [{ instanceId: "claude", model: "opus" }] } }])).toThrow(/existing bot/);
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { fallback: [{ instanceId: "claude", model: "opus" }, { instanceId: "claude", model: "opus" }] } }])).toThrow(/same engine and model twice/);
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { fallback: [{ instanceId: "codex", model: "made-up" }] } }])).toThrow(/catalog/);
    expect(h.peer.modelSelection).toEqual({ instanceId: "claude", model: "sonnet" });
    expect(h.peer.fallback).toBeUndefined();
  });

  it("refuses a new bot, an unknown server, another bot's own server, and a busy bot", () => {
    const h = harness();
    expect(() => h.propose([{ ...specialist("Mira", "Work"), fields: { ...specialist("Mira", "Work").fields, mcpServers: ["hindsight"] } }])).toThrow(/existing bot/);
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["nope"] } }])).toThrow(/no such server/);
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["clive-notes"] } }])).toThrow(/another bot/);
    h.peer.busy = true;
    expect(() => h.propose([{ action: "update", botId: h.peer.id, fields: { mcpServers: ["hindsight"] } }])).toThrow(/Stop @Ada/);
    expect(h.messages).toHaveLength(0);
  });
});

describe("team setup below Full access", () => {
  const undo = (h: ReturnType<typeof harness>, requestId: string) => h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId });

  it("applies at Ask with no card, and Undo deletes the unused bot it created, once", async () => {
    const h = harness(); h.autoApply.mockReturnValue("level");
    const response = await h.submit([specialist("Mira", "Work")]);
    expect(response).toMatchObject({ state: "applied", applied: true, appliedBy: "level" });
    const created = h.store.bots.find((bot) => bot.name === "Mira")!;
    expect(h.messages[0].card).toMatchObject({ answered: "allow", autoApplied: true, options: [], teamSetupRequest: { undo: { created: [created.id] } } });
    expect(await undo(h, response.requestId)).toEqual({ claimed: true, state: "undone" });
    expect(h.deleteBot).toHaveBeenCalledWith(created.id, expect.any(Function));
    expect(h.store.bot(created.id)).toBeUndefined();
    expect(h.messages[0].card?.undone).toBe(true);
    expect(await undo(h, response.requestId)).toEqual({ claimed: true, state: "already_undone" });
  });

  it("gives updated bots back what the card showed and the Chief its earlier teams", async () => {
    const h = harness(); h.autoApply.mockReturnValue("level"); h.peer.title = "Analyst";
    const apply = h.apply.getMockImplementation()!;
    h.apply.mockImplementationOnce((request) => { h.chief.managedSections = ["Engineering", ...request.newTeams]; return apply(request); });
    const response = await h.submit([specialist("Mira", "Research"), { action: "update", botId: h.peer.id, fields: { title: "Research lead" } }], ["Research"]);
    expect(h.chief.managedSections).toEqual(["Engineering", "Research"]);
    expect(h.peer.title).toBe("Research lead");
    expect(await undo(h, response.requestId)).toMatchObject({ state: "undone" });
    expect(h.peer.title).toBe("Analyst");
    expect(h.chief.managedSections).toEqual(["Engineering"]);
    expect(h.store.bots.some((bot) => bot.name === "Mira")).toBe(false);
  });

  it("gives a bot back the backup list the card showed", async () => {
    const h = harness(); h.autoApply.mockReturnValue("level");
    h.peer.fallback = [{ instanceId: "claude", model: "opus" }];
    h.peer.modelSelection = { instanceId: "claude", model: "sonnet", effort: "low" };
    const response = await h.submit([{ action: "update", botId: h.peer.id, fields: { fallback: [{ instanceId: "codex", model: "gpt-fixture" }] } }]);
    expect(h.peer.fallback).toEqual([{ instanceId: "codex", model: "gpt-fixture" }]);
    expect(h.peer.modelSelection.effort).toBe("low");
    expect(await undo(h, response.requestId)).toMatchObject({ state: "undone" });
    expect(h.peer.fallback).toEqual([{ instanceId: "claude", model: "opus" }]);
    expect(h.peer.modelSelection).toEqual({ instanceId: "claude", model: "sonnet", effort: "low" });
  });

  it("refuses Undo when a backup list changes after the setup applied", async () => {
    const h = harness(); h.autoApply.mockReturnValue("level");
    const response = await h.submit([{ action: "update", botId: h.peer.id, fields: { title: "Research lead" } }]);
    h.peer.fallback = [{ instanceId: "claude", model: "opus" }];
    expect(await undo(h, response.requestId)).toMatchObject({ state: "invalid", stale: true });
    expect(h.peer.title).toBe("Research lead");
  });

  it("refuses Undo, changing nothing, once a bot it touched changed or the new bot was used", async () => {
    const h = harness(); h.autoApply.mockReturnValue("level");
    const updated = await h.submit([{ action: "update", botId: h.peer.id, fields: { title: "Research lead" } }]);
    h.peer.title = "Person's title";
    expect(await undo(h, updated.requestId)).toMatchObject({ state: "invalid", stale: true, error: "Changed since, so it can't be undone here." });
    expect(h.peer.title).toBe("Person's title");
    const created = await h.submit([specialist("Mira", "Work")]);
    h.messages.push({ id: "person-line", role: "user" });
    expect(await undo(h, created.requestId)).toMatchObject({ state: "invalid", stale: true });
    expect(h.deleteBot).not.toHaveBeenCalled();
  });

  it("refuses Undo up front, deleting none of the bots it created, while one of them may not be deleted, and undoes it all once it may", async () => {
    const h = harness(); h.autoApply.mockReturnValue("level");
    const response = await h.submit([specialist("Mira", "Work"), specialist("Noor", "Work")]);
    const noor = h.store.bots.find((bot) => bot.name === "Noor")!;
    h.deletionRefusal.mockImplementation((id) => id === noor.id ? "Hand back control of this bot's computer before deleting it" : null);
    expect(await undo(h, response.requestId)).toMatchObject({ state: "invalid", error: "Hand back control of this bot's computer before deleting it" });
    expect(h.deleteBot).not.toHaveBeenCalled();
    expect(h.store.bots.filter((bot) => ["Mira", "Noor"].includes(bot.name))).toHaveLength(2);
    h.deletionRefusal.mockImplementation(() => null);
    expect(await undo(h, response.requestId)).toEqual({ claimed: true, state: "undone" });
    expect(h.store.bots.some((bot) => ["Mira", "Noor"].includes(bot.name))).toBe(false);
  });

  it("deletes a teammate at Ask with no card and no Undo", async () => {
    const h = harness(); h.autoApply.mockReturnValue("level");
    const response = await h.service.submitDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: h.peer.id, reason: "User requested deletion" });
    expect(response).toMatchObject({ state: "applied", applied: true });
    expect(h.store.bot(h.peer.id)).toBeUndefined();
    expect(h.messages[0].card?.teamSetupRequest?.undo).toBeUndefined();
    expect(await undo(h, response.requestId)).toMatchObject({ state: "invalid", status: 409 });
  });
});

describe("MausBot's Chief-level team setup", () => {
  const plan = (operations: unknown[]) => ({ reason: "Requested specialist setup", operations, newTeams: [] });

  it("lets the person's MausBot add a specialist like a Chief, without making it the Chief", () => {
    const h = harness();
    const maus = h.bot("Maus", { defaultBot: {} });
    const request = h.service.propose({ botId: maus.id, threadId: maus.threadId, plan: plan([specialist("Scout", "Work")]) });
    expect(request.detail).toContain("Scout");
    expect(maus.chiefOfStaff).toBeUndefined();
    expect(h.chief.chiefOfStaff).toBe(true);
  });

  it("never lets MausBot change who the Chief is", () => {
    const h = harness();
    const maus = h.bot("Maus", { defaultBot: {} });
    for (const target of [maus.id, h.peer.id, h.chief.id]) {
      expect(() => h.service.propose({ botId: maus.id, threadId: maus.threadId,
        plan: plan([{ action: "update", botId: target, fields: { chiefOfStaff: target !== h.chief.id } }]) })).toThrow(/Only the Chief of Staff changes who the Chief is/);
    }
  });

  it("refuses a Team Cloud User's MausBot, which holds no more than its member", () => {
    const h = harness();
    const maus = h.bot("Maus", { defaultBot: { person: "user@example.com" } });
    expect(() => h.service.propose({ botId: maus.id, threadId: maus.threadId, plan: plan([specialist("Scout", "Work")]) }))
      .toThrow(/Only an active Chief of Staff can propose team setup/);
  });

  it("never lets a Chief delete MausBot", () => {
    const h = harness();
    const maus = h.bot("Maus", { defaultBot: {} });
    expect(() => h.service.proposeDeletion({ botId: h.chief.id, threadId: h.chief.threadId, targetBotId: maus.id, reason: "remove" }))
      .toThrow(/Maus can't be deleted or archived/);
  });
});

describe("a Chief making bots, whatever the plan", () => {
  const SELECTION = { instanceId: "claude", model: "sonnet" };
  const specialist = (key: string) => ({ action: "create", key, fields: { name: key, title: "Specialist", soul: "Work.", modelSelection: SELECTION, section: "Work" } });
  /** Clive and Ada are two; `others` more makes the count. */
  const full = (others: number) => {
    const app = harness();
    for (let i = 0; i < others; i++) app.bot(`Other${i}`);
    return app;
  };

  it("proposes a sixth bot and more: making them is never refused for the plan", () => {
    const app = full(10);
    expect(app.propose([specialist("Scout"), specialist("Writer")]).requestId).toBeTruthy();
  });

  it("applies a whole setup past five bots", async () => {
    const app = full(4);
    app.autoApply.mockReturnValue({ source: "profile" } as never);
    await app.submit([specialist("Scout"), specialist("Writer")]);
    expect(app.apply).toHaveBeenCalledTimes(1);
  });

  it("still holds the workspace's own ceiling", () => {
    const app = full(97);
    expect(() => app.propose([specialist("Scout"), specialist("Writer")])).toThrow(expect.objectContaining({ status: 409, message: "This setup exceeds the workspace bot limit" }));
  });
});

describe("a setup whoever is behind it may not have done", () => {
  it("is refused before a card or a bot is made, whatever the bot may do on its own", async () => {
    for (const grant of [null, "level"] as const) {
      const h = harness();
      h.autoApply.mockReturnValue(grant as DirectApply | null);
      const args = { botId: h.chief.id, threadId: h.chief.threadId, plan: { reason: "Requested specialist setup", operations: [specialist("Scout", "Work")], newTeams: [] } };
      const seen: string[] = [];
      await expect(h.service.submit({ ...args, refusal: (request) => { seen.push(...request.operations.map((one) => one.action)); return "Only admins of Acme can make bots."; } }))
        .rejects.toMatchObject({ status: 403, message: "Only admins of Acme can make bots." });
      expect(seen).toEqual(["create"]);
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.messages).toEqual([]);
      expect(await h.service.submit({ ...args, refusal: () => null })).toMatchObject({ applied: grant !== null });
    }
  });
});
