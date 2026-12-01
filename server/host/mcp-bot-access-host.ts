import { createHash } from "node:crypto";

import {
  invertMcpAccessPlan, isEmptyMcpAccessPlan, mcpAccessSnapshot, mcpAccessState, mcpSelectionAllows, newBotsGetMcpServer, planMcpBotAccess, usesFixedMcpList,
  type McpAccessBot, type McpAccessLock, type McpAccessPlan, type McpAccessRefusal, type McpAccessRequest, type McpAccessState, type McpBotSelection,
} from "../../shared/mcp-bot-access.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { MAX_MCP_SERVERS, mcpSelectionFacts, mcpServerNotFound, parseStoredMcpServer, type StoredMcpServer } from "../mcp-registry.ts";
import type { BusyFlag } from "../routes/config.ts";
import { MCP_CONFIG_BUSY } from "./mcp-config.ts";

/** What this module reads of a bot. */
export interface AccessBot extends McpBotSelection {
  id: string;
  name: string;
  hidden?: boolean;
  busy?: boolean;
  toolScope?: unknown;
}

export interface McpBotAccessDeps {
  servers(): Record<string, unknown> | undefined;
  bots(): readonly AccessBot[];
  /** Saves the bot's own selection. Throws when the save fails; a bot that is gone is a failure too. */
  patchBot(id: string, patch: { mcpServers?: string[]; mcpOptIns?: string[] | undefined }): void;
  /** Saves the whole server list. Throws when the save fails. */
  persistServers(next: Record<string, unknown>): void;
  /** The one flag every writer of the server list takes (server/host/mcp-config.ts). */
  busy: BusyFlag;
  policyRefusal(name: string, server: object): string | undefined;
  /** Servers each person connects for themselves, on a Team Cloud. */
  personal(): readonly string[];
  /** What a bot made from the new-bot template starts with. */
  template(): McpBotSelection;
  /** The bots a server did not start for. */
  offFor(name: string): readonly string[];
  /** Whether the bot's AI starts custom MCP servers at all. */
  startsServers(botId: string): boolean;
  /** The server's setting changed: every turn from here on uses what is saved. */
  changed(name: string): void;
  now(): number;
  newId(): string;
}

/** Who is asking, as the route worked it out from the request. */
export interface McpAccessCaller {
  /** Whether this caller may change the bot's record. */
  editable(botId: string): boolean;
  /** A local script outside the desktop app: it may not widen while a bot is working. */
  scriptMustWait: boolean;
  /** Told what changed on each bot, for the activity log. */
  record?(changes: ReadonlyArray<{ id: string; name: string; before: McpBotSelection; after: McpBotSelection }>): void;
}

export type McpAccessStatus = "on" | "allowed" | "not-selected";
export type McpAccessReason = "server-off" | "not-starting" | "engine" | "tool-selection";

export interface McpAccessRow {
  id: string;
  name: string;
  hidden: boolean;
  busy: boolean;
  /** No list of its own: it takes every server, and the selected-only ones it was picked for. */
  inherits: boolean;
  selected: boolean;
  status: McpAccessStatus;
  reason?: McpAccessReason;
  editable: boolean;
}

/** Built field by field: names, switches and counts, never a command, address, header or environment value. */
export interface McpAccessView {
  enabled: boolean;
  optIn: boolean;
  locked?: McpAccessLock;
  newBots: boolean;
  /** The new-bot template names a list, so it decides for new bots whatever the server says. */
  templateDecides: boolean;
  state: McpAccessState;
  bots: McpAccessRow[];
  fingerprint: string;
}

export interface McpAccessApplied {
  view: McpAccessView;
  /** What was saved, in order: "server", then "bot:<id>", then "server" again when the switch was restored. */
  written: string[];
  gains: string[];
  losses: string[];
  /** Set after a successful change: undo it with this, while nothing has changed since. */
  undo?: string;
}

export type McpAccessFailure = {
  ok: false;
  status: number;
  error: string;
  code?: "stale" | "partial" | "busy_config" | "not_found" | "refused";
  refusal?: McpAccessRefusal;
  written?: string[];
  notWritten?: string[];
  view?: McpAccessView;
};
export type McpAccessResult<T> = { ok: true; value: T } | McpAccessFailure;

const UNDO_KEPT = 20;
const UNDO_MS = 30 * 60_000;

type Snapshot = { name: string; plan: McpAccessPlan; after: string; at: number };

const STATUS_OF_REFUSAL: Record<McpAccessRefusal["kind"], number> = { locked: 409, "unknown-bots": 400, "not-editable": 403, limit: 400, busy: 409, invariant: 500 };

export function createMcpBotAccess(deps: McpBotAccessDeps) {
  const undos = new Map<string, Snapshot>();

  const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);
  const lockOf = (name: string, server: StoredMcpServer): McpAccessLock | undefined =>
    server.bot ? "owned" : deps.personal().includes(name) ? "person" : server.runsOn ? "elsewhere" : deps.policyRefusal(name, server) ? "policy" : undefined;

  function entry(name: string): McpAccessResult<StoredMcpServer> {
    const raw = deps.servers() ?? {};
    if (!Object.hasOwn(raw, name)) return { ok: false, status: 404, error: mcpServerNotFound(name), code: "not_found" };
    const parsed = parseStoredMcpServer(name, raw[name]);
    return parsed.ok ? { ok: true, value: parsed.server } : { ok: false, status: 400, error: parsed.error };
  }

  const accessBots = (caller: McpAccessCaller): McpAccessBot[] =>
    deps.bots().map((bot) => ({ id: bot.id, name: bot.name, editable: caller.editable(bot.id), ...(bot.hidden ? { hidden: true } : {}),
      ...(bot.mcpServers ? { mcpServers: [...bot.mcpServers] } : {}), ...(bot.mcpOptIns ? { mcpOptIns: [...bot.mcpOptIns] } : {}) }));

  const fingerprintOf = (server: StoredMcpServer) =>
    hash(mcpAccessSnapshot({ enabled: server.enabled, ...(server.optIn ? { optIn: true } : {}) }, deps.bots().map((bot) => ({ id: bot.id, mcpServers: bot.mcpServers, mcpOptIns: bot.mcpOptIns }))));

  function viewOf(name: string, server: StoredMcpServer, caller: McpAccessCaller): McpAccessView {
    const facts = mcpSelectionFacts(name, server);
    const bots = deps.bots();
    const template = deps.template();
    const off = new Set(deps.offFor(name));
    const rows = bots.map((bot): McpAccessRow => {
      const selected = mcpSelectionAllows(bot, facts);
      const reason: McpAccessReason | undefined = !selected ? undefined
        : !server.enabled ? "server-off"
          : off.has(bot.id) ? "not-starting"
            : !deps.startsServers(bot.id) ? "engine"
              : !canUseMcpServer(bot.toolScope as never, name) ? "tool-selection" : undefined;
      return { id: bot.id, name: bot.name, hidden: Boolean(bot.hidden), busy: Boolean(bot.busy), inherits: !usesFixedMcpList(bot), selected,
        status: !selected ? "not-selected" : reason ? "allowed" : "on", ...(reason ? { reason } : {}), editable: caller.editable(bot.id) };
    });
    const lock = lockOf(name, server);
    return {
      enabled: server.enabled, optIn: server.optIn === true, ...(lock ? { locked: lock } : {}),
      newBots: newBotsGetMcpServer(template, facts), templateDecides: usesFixedMcpList(template),
      state: mcpAccessState(facts, bots.map((bot) => ({ id: bot.id, mcpServers: bot.mcpServers, mcpOptIns: bot.mcpOptIns }))),
      bots: rows, fingerprint: fingerprintOf(server),
    };
  }

  const refused = (refusal: McpAccessRefusal, error: string): McpAccessFailure => ({ ok: false, status: STATUS_OF_REFUSAL[refusal.kind], error, code: "refused", refusal });

  function planFor(name: string, server: StoredMcpServer, request: McpAccessRequest, caller: McpAccessCaller): McpAccessResult<McpAccessPlan> {
    const lock = lockOf(name, server);
    const planned = planMcpBotAccess({
      server: { name, ...(server.optIn ? { optIn: true } : {}), ...(lock ? { locked: lock } : {}) },
      bots: accessBots(caller), request, limit: MAX_MCP_SERVERS, scriptMustWait: caller.scriptMustWait && deps.bots().some((bot) => bot.busy),
    });
    return planned.ok ? { ok: true, value: planned.value } : refused(planned.refusal, planned.error);
  }

  /** The same authorization an apply gets, for a plan that was not made from a request (an undo). */
  function allowed(plan: McpAccessPlan, caller: McpAccessCaller): McpAccessFailure | null {
    const names = new Map(deps.bots().map((bot) => [bot.id, bot.name]));
    const missing = [...new Set(plan.patches.map((patch) => patch.id))].filter((id) => !names.has(id));
    if (missing.length) return refused({ kind: "unknown-bots", bots: missing, message: "A bot this change touched no longer exists." }, "A bot this change touched no longer exists.");
    const blocked = [...new Set(plan.patches.map((patch) => patch.id))].filter((id) => !caller.editable(id));
    if (blocked.length) {
      const message = `You cannot change ${blocked.map((id) => names.get(id)).join(", ")}, so nothing was saved.`;
      return refused({ kind: "not-editable", bots: blocked, message }, message);
    }
    if (plan.gains.length && caller.scriptMustWait && deps.bots().some((bot) => bot.busy)) {
      const message = "A bot is working right now, so this change has to come from the desktop app or a paired device. Try again once every bot is idle.";
      return refused({ kind: "busy", message }, message);
    }
    return null;
  }

  const serverWith = (server: StoredMcpServer, enabled: boolean, optIn: boolean): StoredMcpServer => {
    const { optIn: _old, ...rest } = server;
    return { ...rest, enabled, ...(optIn ? { optIn: true as const } : {}) } as StoredMcpServer;
  };

  /** Saves a plan in the order that keeps the server closed until every bot is where it should be: the switch goes Off with
   * the flag, each bot is saved, and the switch is restored last. A failure leaves it Off and says what was and was not saved. */
  function commit(name: string, server: StoredMcpServer, plan: McpAccessPlan, caller: McpAccessCaller, undoable: boolean): McpAccessResult<McpAccessApplied> {
    const written: string[] = [];
    const byBot = new Map<string, McpAccessPlan["patches"]>();
    for (const patch of plan.patches) byBot.set(patch.id, [...byBot.get(patch.id) ?? [], patch]);
    const steps = [...(server.enabled || plan.optIn ? ["server"] : []), ...[...byBot.keys()].map((id) => `bot:${id}`), ...(server.enabled ? ["server"] : [])];
    const changes: Array<{ id: string; name: string; before: McpBotSelection; after: McpBotSelection }> = [];
    const nextOptIn = plan.optIn ? plan.optIn.to : server.optIn === true;
    const save = (enabled: boolean) => deps.persistServers({ ...deps.servers(), [name]: serverWith(server, enabled, nextOptIn) });
    const failed = (error: unknown): McpAccessFailure => {
      deps.changed(name);
      const found = entry(name);
      return { ok: false, status: 500, code: "partial", error: `Saving stopped part way (${error instanceof Error ? error.message : String(error)}). ${name} is off until the selection is finished.`,
        written, notWritten: steps.slice(written.length), ...(found.ok ? { view: viewOf(name, found.value, caller) } : {}) };
    };
    try {
      if (server.enabled || plan.optIn) { save(false); written.push("server"); }
      for (const [id, patches] of byBot) {
        const bot = deps.bots().find((candidate) => candidate.id === id);
        if (!bot) throw new Error("a bot was removed while saving");
        const before = { mcpServers: bot.mcpServers, mcpOptIns: bot.mcpOptIns };
        const set: { mcpServers?: string[]; mcpOptIns?: string[] | undefined } = {};
        for (const patch of patches) {
          if (patch.field === "mcpServers") set.mcpServers = patch.to ?? [];
          else set.mcpOptIns = patch.to ?? undefined;
        }
        deps.patchBot(id, set);
        written.push(`bot:${id}`);
        changes.push({ id, name: bot.name, before, after: { mcpServers: set.mcpServers ?? bot.mcpServers, mcpOptIns: "mcpOptIns" in set ? set.mcpOptIns : bot.mcpOptIns } });
      }
      if (server.enabled) { save(true); written.push("server"); }
    } catch (error) {
      if (changes.length) caller.record?.(changes);
      return failed(error);
    }
    deps.changed(name);
    if (changes.length) caller.record?.(changes);
    const after = entry(name);
    if (!after.ok) return after;
    const view = viewOf(name, after.value, caller);
    let undo: string | undefined;
    if (undoable) {
      undo = deps.newId();
      undos.set(undo, { name, plan, after: view.fingerprint, at: deps.now() });
      for (const key of [...undos.keys()].slice(0, Math.max(0, undos.size - UNDO_KEPT))) undos.delete(key);
    }
    return { ok: true, value: { view, written, gains: plan.gains, losses: plan.losses, ...(undo ? { undo } : {}) } };
  }

  /** Every write of the server list takes the same flag, so two editors never interleave. */
  function held<T>(run: () => McpAccessResult<T>): McpAccessResult<T> {
    if (deps.busy.get()) return { ok: false, status: 409, error: MCP_CONFIG_BUSY, code: "busy_config" };
    deps.busy.set(true);
    try {
      return run();
    } finally {
      deps.busy.set(false);
    }
  }

  return {
    read(name: string, caller: McpAccessCaller): McpAccessResult<McpAccessView> {
      const found = entry(name);
      return found.ok ? { ok: true, value: viewOf(name, found.value, caller) } : found;
    },

    /** What the server list shows beside a row: who has it, from stored state alone. The rows of bots are read on demand. */
    summary(name: string): Pick<McpAccessView, "state" | "newBots" | "templateDecides" | "locked"> | null {
      const found = entry(name);
      if (!found.ok) return null;
      const { state, newBots, templateDecides, locked } = viewOf(name, found.value, { editable: () => false, scriptMustWait: false });
      return { state, newBots, templateDecides, ...(locked ? { locked } : {}) };
    },

    /** Whether the request could be saved now, for a server that is about to be added under this name. */
    check(name: string, request: McpAccessRequest, caller: McpAccessCaller): McpAccessResult<McpAccessPlan> {
      const planned = planMcpBotAccess({ server: { name }, bots: accessBots(caller), request, limit: MAX_MCP_SERVERS, scriptMustWait: caller.scriptMustWait && deps.bots().some((bot) => bot.busy) });
      return planned.ok ? { ok: true, value: planned.value } : refused(planned.refusal, planned.error);
    },

    /** Saves the request against what was read: `fingerprint` must still describe the saved state. */
    apply(name: string, request: McpAccessRequest, fingerprint: string | null, caller: McpAccessCaller): McpAccessResult<McpAccessApplied> {
      return held(() => {
        const found = entry(name);
        if (!found.ok) return found;
        if (fingerprint !== null && fingerprint !== fingerprintOf(found.value)) {
          return { ok: false, status: 409, code: "stale", error: "These bots changed since you opened this. Nothing was saved; review the current selection.", view: viewOf(name, found.value, caller) };
        }
        const planned = planFor(name, found.value, request, caller);
        if (!planned.ok) return planned;
        if (isEmptyMcpAccessPlan(planned.value)) return { ok: true, value: { view: viewOf(name, found.value, caller), written: [], gains: [], losses: [] } };
        return commit(name, found.value, planned.value, caller, fingerprint !== null);
      });
    },

    /** Puts back what an earlier change found, while nothing has changed since. */
    undo(name: string, token: string, caller: McpAccessCaller): McpAccessResult<McpAccessApplied> {
      return held(() => {
        const snapshot = undos.get(token);
        if (!snapshot || snapshot.name !== name || deps.now() - snapshot.at > UNDO_MS) return { ok: false, status: 410, error: "This can no longer be undone." };
        const found = entry(name);
        if (!found.ok) return found;
        if (fingerprintOf(found.value) !== snapshot.after) {
          undos.delete(token);
          return { ok: false, status: 409, code: "stale", error: "These bots changed after that, so it was not undone.", view: viewOf(name, found.value, caller) };
        }
        const plan = invertMcpAccessPlan(snapshot.plan);
        const blocked = allowed(plan, caller);
        if (blocked) return blocked;
        undos.delete(token);
        return commit(name, found.value, plan, caller, false);
      });
    },

    /** A server was removed: no bot keeps a grant for the name. A fixed list keeps it, as it always has. */
    forget(name: string): void {
      for (const bot of deps.bots()) {
        if (!bot.mcpOptIns?.includes(name)) continue;
        const rest = bot.mcpOptIns.filter((item) => item !== name);
        deps.patchBot(bot.id, { mcpOptIns: rest.length ? rest : undefined });
      }
      for (const [token, snapshot] of undos) if (snapshot.name === name) undos.delete(token);
    },
  };
}

export type McpBotAccess = ReturnType<typeof createMcpBotAccess>;
