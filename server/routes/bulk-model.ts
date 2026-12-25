import { randomUUID } from "node:crypto";
import { approvalModeFor } from "../../shared/approval-mode.ts";
import { sameModelSelection } from "../../shared/thread-model.ts";
import type { ModelSelection } from "../contracts.ts";
import type { BotRecord } from "../store.ts";
import { refusalBody, userError } from "../user-errors.ts";
import type { BotSettingsRouteDeps } from "./bot-settings.ts";
import type { RouteContext } from "./table.ts";

function snapshot(bot: BotRecord) {
  return {
    selection: bot.modelSelection, starts: bot.newThreadModel,
    threads: (bot.tasks ?? []).map(task => ({ id: task.threadId, selection: task.modelSelection })),
  };
}

type Snapshot = ReturnType<typeof snapshot>;

// A batch has one independent, atomic write per bot. Keep only the most recent
// receipt for each, and never accept a client-supplied list of thread overrides.
export function bulkModelChange(deps: BotSettingsRouteDeps) {
  const receipts = new Map<string, { token: string; before: Snapshot; after: string }>();
  return async (id: string, { auth, req, readBody, json, res }: RouteContext) => {
    if (deps.cloudHome && !deps.cloudOwnerSession(auth)) return json(res, 403, userError("serverError.model.defaultAdmin"));
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(k => body.undo !== undefined ? k !== "undo" : !["selection", "expected", "sync"].includes(k)) ||
      (body.undo !== undefined && typeof body.undo !== "string")) {
      return json(res, 400, userError("serverError.model.incompatible"));
    }
    const bot = deps.store.bot(id);
    if (!bot) return json(res, 404, userError("serverError.bot.missing"));
    const tasks = bot.tasks ?? [];
    if (deps.activeGroupTurnForBot(id) || deps.threadBusy(id, bot.threadId) || tasks.some(task => deps.threadBusy(id, task.threadId))) {
      return json(res, 409, userError("serverError.model.botBusy"));
    }
    if (bot.approvalGrant) return json(res, 409, userError("serverError.model.incompatible"));
    const before = structuredClone(snapshot(bot));
    const stale = () => json(res, 409, userError("serverError.model.changed"));
    let next: Snapshot;
    if (typeof body?.undo === "string") {
      const receipt = receipts.get(id);
      if (!receipt || receipt.token !== body.undo || receipt.after !== JSON.stringify(before)) return stale();
      next = receipt.before;
    } else {
      if (typeof body?.sync !== "boolean" || !sameModelSelection(body.expected, before.selection)) return stale();
      const checked = deps.checkedModelSelection(body.selection, undefined, true);
      if (!checked.ok) return json(res, checked.status, refusalBody(checked));
      const selection = checked.selection;
      next = { selection, starts: undefined, threads: before.threads.map(thread => ({
        id: thread.id, selection: body.sync ? undefined : thread.selection ??
          (sameModelSelection(selection, before.selection) ? undefined : before.selection),
      })) };
    }
    const provider = deps.registry.get(next.selection.instanceId);
    const option = provider?.models.options.find(m => m.id === next.selection.model);
    if (!provider?.enabled || option?.orgBlocked || option?.needsCliUpdate ||
        (next.selection.variant && !option?.variants?.some(v => v.id === next.selection.variant))) {
      return json(res, 400, userError("serverError.model.incompatible"));
    }
    const state = await provider.snapshot().catch(() => null);
    if (state?.state !== "available" || state.authenticated === false || state.authenticationUnavailableReason) {
      return json(res, 409, userError("serverError.model.incompatible"));
    }
    if (deps.registry.get(next.selection.instanceId) !== provider || deps.store.bot(id) !== bot ||
        (bot.tasks && bot.tasks !== tasks) || bot.approvalGrant || JSON.stringify(snapshot(bot)) !== JSON.stringify(before) ||
        deps.activeGroupTurnForBot(id) || deps.threadBusy(id, bot.threadId) ||
        tasks.some(task => deps.threadBusy(id, task.threadId))) return stale();
    const allowed = (owner: BotRecord, to: ModelSelection) => {
      if (sameModelSelection(owner.modelSelection, to)) return true;
      const mode = approvalModeFor(owner);
      return deps.checkedModelSelection(to, undefined, true).ok && deps.supportsApprovalMode(to, mode) &&
        !deps.engineSwitchNeedsAsk(mode, owner.modelSelection, to);
    };
    const refused = () => json(res, 409, userError("serverError.model.incompatible"));
    if (!allowed(bot, next.selection) || (next.starts && !allowed(bot, next.starts))) return refused();
    const changes: { threadId: string; from: ModelSelection; to: ModelSelection }[] = [];
    const updated = [];
    for (const [index, task] of tasks.entries()) {
      const modelSelection = next.threads[index]!.selection;
      const from = task.modelSelection ?? before.selection;
      const to = modelSelection ?? next.selection;
      if (!sameModelSelection(from, to)) {
        const owner = deps.store.projectBotForTask(id, task.threadId);
        if (!owner || !allowed(owner, to)) return refused();
        changes.push({ threadId: task.threadId, from, to });
      }
      updated.push({ ...task, ...deps.hostedModels?.resetTask(from, to), modelSelection });
    }
    const saved = deps.store.applyModelDefault(id, next.selection, { tasks: updated, newThreadModel: next.starts });
    if (!saved) return stale();
    receipts.delete(id);
    const undo = body.undo === undefined ? randomUUID() : undefined;
    if (undo) {
      if (receipts.size >= 1000) receipts.delete(receipts.keys().next().value!);
      receipts.set(id, { token: undo, before, after: JSON.stringify(snapshot(saved)) });
    }
    const changedDefault = !sameModelSelection(before.selection, next.selection);
    if (changedDefault) {
      deps.modelSwitched?.(id, bot.threadId, before.selection, next.selection, true);
    }
    for (const change of changes) {
      if (!changedDefault || change.threadId !== bot.threadId) deps.modelSwitched?.(id, change.threadId, change.from, change.to, false);
    }
    return json(res, 200, { bot: deps.wireBot(saved), undo });
  };
}
