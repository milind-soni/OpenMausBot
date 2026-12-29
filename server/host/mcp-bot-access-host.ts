import { createHmac, randomBytes } from "node:crypto";

import {
  invertMcpAccessPlan, isEmptyMcpAccessPlan, mcpAccessSnapshot, mcpAccessState, mcpPlanRefusal, mcpServerOnForBot, newBotsGetMcpServer, planMcpBotAccess, usesFixedMcpList,
  type McpAccessBot, type McpAccessLock, type McpAccessPlan, type McpAccessRefusal, type McpAccessRequest, type McpAccessState, type McpBotSelection,
} from "../../shared/mcp-bot-access.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { MAX_MCP_SERVERS_TOTAL, mcpSelectionFacts, mcpServerNotFound, parseStoredMcpServer, type StoredMcpServer } from "../mcp-registry.ts";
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
  /** Saves the bot's own selection, and returns only once it is on disk. Throws when the save fails, leaving the bot as it was; a bot that is gone is a failure too. */
  patchBot(id: string, patch: { mcpServers?: string[]; mcpOptIns?: string[] | undefined }): void;
  /** Saves the whole server list. Throws when the save fails. */
  persistServers(next: Record<string, unknown>): void;
  busy: BusyFlag;
  policyRefusal(name: string, server: object): string | undefined;
  /** Servers each person connects for themselves, on a Team Cloud. */
  personal(): readonly string[];
  /** Whether a server added under this name becomes one of those at once. */
  startsPersonal?(name: string, server: StoredMcpServer): boolean;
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
  /** Whether this caller may know the bot exists. Absent: every bot. */
  visible?(botId: string): boolean;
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

/** Built field by field: names, switches and counts, never a command, address, header or environment value. Only the bots the caller may see. */
export interface McpAccessView {
  enabled: boolean;
  optIn: boolean;
  /** A selection was started and not finished: the server stays off until it is saved again. */
  pending: boolean;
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
  /** `not_saved`: the first write did not happen, so nothing changed. `partial`: it stopped part way, and the server is off. */
  code?: "stale" | "partial" | "not_saved" | "busy_config" | "not_found" | "refused" | "pending";
  refusal?: McpAccessRefusal;
  written?: string[];
  notWritten?: string[];
  view?: McpAccessView;
  /** An undo that failed can be sent again with this: it goes on from what was saved. */
  undo?: string;
};
export type McpAccessResult<T> = { ok: true; value: T } | McpAccessFailure;

/** Grants that could not be cleared for an absent server. */
export type McpAccessForgotten = { ok: true } | { ok: false; error: string };

export function clearMcpBotGrants(
  name: string,
  bots: readonly (McpBotSelection & { id: string })[],
  patchBot: McpBotAccessDeps["patchBot"],
): McpAccessForgotten {
  let cleared = true;
  for (const bot of bots) {
    if (!bot.mcpOptIns?.includes(name)) continue;
    const rest = bot.mcpOptIns.filter((item) => item !== name);
    try {
      patchBot(bot.id, { mcpOptIns: rest.length ? rest : undefined });
    } catch {
      cleared = false;
    }
  }
  return cleared ? { ok: true } : { ok: false, error: `Some bot grants for ${name} could not be cleared. The name cannot be reused until they are cleared.` };
}

export function persistMcpServerList(
  config: { mcpServers?: Record<string, unknown> },
  next: Record<string, unknown>,
  save: (patch: { mcpServers: Record<string, unknown> }) => void,
  clearGrants: (name: string) => McpAccessForgotten,
): void {
  // An interrupted removal can leave grants for an absent server. They must never attach to its replacement.
  for (const name of Object.keys(next)) {
    if (Object.hasOwn(config.mcpServers ?? {}, name)) continue;
    const cleared = clearGrants(name);
    if (!cleared.ok) throw new Error(cleared.error);
  }
  save({ mcpServers: next });
  config.mcpServers = next;
}

const UNDO_KEPT = 20;
/** Undo tokens live in this process only: a restart, a removal of the server or an edit of it ends them. */
const UNDO_MS = 30 * 60_000;

/** What an undo writes, while the server and its bots are still as `after` found them. `restoreTo`: the switch from before an undo that stopped part way. */
type Snapshot = { name: string; back: McpAccessPlan; after: string; at: number; restoreTo?: boolean };

const STATUS_OF_REFUSAL: Record<McpAccessRefusal["kind"], number> = { locked: 409, "unknown-bots": 400, "not-editable": 403, limit: 400, busy: 409, invariant: 500 };

const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, sorted(item)])) : value;

export function createMcpBotAccess(deps: McpBotAccessDeps) {
  const undos = new Map<string, Snapshot>();

  const fingerprintKey = randomBytes(32);
  const hash = (text: string) => createHmac("sha256", fingerprintKey).update(text).digest("hex").slice(0, 32);
  const lockOf = (name: string, server: StoredMcpServer): McpAccessLock | undefined =>
    server.bot ? "owned" : deps.personal().includes(name) ? "person" : server.runsOn ? "elsewhere" : deps.policyRefusal(name, server) ? "policy" : undefined;

  /** What makes this the same server: everything stored but the switch, the flag and the pending mark. */
  const identityOf = (server: StoredMcpServer) => {
    const { enabled: _on, optIn: _flag, accessPending: _pending, ...rest } = server;
    return hash(JSON.stringify(sorted(rest)));
  };

  const seen = (caller: McpAccessCaller, id: string) => caller.visible?.(id) !== false;

  function entry(name: string): McpAccessResult<StoredMcpServer> {
    const raw = deps.servers() ?? {};
    if (!Object.hasOwn(raw, name)) return { ok: false, status: 404, error: mcpServerNotFound(name), code: "not_found" };
    const parsed = parseStoredMcpServer(name, raw[name]);
    return parsed.ok ? { ok: true, value: parsed.server } : { ok: false, status: 400, error: parsed.error };
  }

  const accessBots = (caller: McpAccessCaller): McpAccessBot[] =>
    deps.bots().map((bot) => ({ id: bot.id, name: bot.name, editable: caller.editable(bot.id), ...(seen(caller, bot.id) ? {} : { visible: false }), ...(bot.hidden ? { hidden: true } : {}),
      ...(bot.mcpServers ? { mcpServers: [...bot.mcpServers] } : {}), ...(bot.mcpOptIns ? { mcpOptIns: [...bot.mcpOptIns] } : {}) }));

  /** Covers every bot, the caller's or not: it is a hash, and a change anywhere has to make an older read stale. */
  const fingerprintOf = (server: StoredMcpServer) =>
    hash(identityOf(server) + mcpAccessSnapshot({ enabled: server.enabled, ...(server.optIn ? { optIn: true } : {}), ...(server.accessPending ? { accessPending: true } : {}) },
      deps.bots().map((bot) => ({ id: bot.id, mcpServers: bot.mcpServers, mcpOptIns: bot.mcpOptIns }))));

  function viewOf(name: string, server: StoredMcpServer, caller: McpAccessCaller): McpAccessView {
    const facts = mcpSelectionFacts(name, server);
    const bots = deps.bots().filter((bot) => seen(caller, bot.id));
    const template = deps.template();
    const off = new Set(deps.offFor(name));
    const rows = bots.map((bot): McpAccessRow => {
      const selected = mcpServerOnForBot(bot, { ...facts, enabled: true });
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
      enabled: server.enabled, optIn: server.optIn === true, pending: server.accessPending === true, ...(lock ? { locked: lock } : {}),
      newBots: newBotsGetMcpServer(template, facts), templateDecides: usesFixedMcpList(template),
      state: mcpAccessState(facts, bots.map((bot) => ({ id: bot.id, mcpServers: bot.mcpServers, mcpOptIns: bot.mcpOptIns }))),
      bots: rows, fingerprint: fingerprintOf(server),
    };
  }

  const refused = (refusal: McpAccessRefusal, error: string): McpAccessFailure => ({ ok: false, status: STATUS_OF_REFUSAL[refusal.kind], error, code: "refused", refusal });

  function planFor(name: string, server: StoredMcpServer, request: McpAccessRequest, caller: McpAccessCaller, lock = lockOf(name, server)): McpAccessResult<McpAccessPlan> {
    const planned = planMcpBotAccess({
      server: { name, ...(server.optIn ? { optIn: true as const } : {}), ...(lock ? { locked: lock } : {}) },
      bots: accessBots(caller), request, limit: MAX_MCP_SERVERS_TOTAL, scriptMustWait: caller.scriptMustWait && deps.bots().some((bot) => bot.busy),
    });
    return planned.ok ? { ok: true, value: planned.value } : refused(planned.refusal, planned.error);
  }

  /** The same checks a plan made from a request gets, for a plan that was not (an undo): the server is still one that bots can be chosen for, and the caller may change each bot it touches. */
  function allowed(name: string, server: StoredMcpServer, plan: McpAccessPlan, caller: McpAccessCaller): McpAccessFailure | null {
    const lock = lockOf(name, server);
    if (lock) {
      const message = "This server can no longer be given to bots from its row, so nothing was undone.";
      return refused({ kind: "locked", lock, message }, message);
    }
    const denied = mcpPlanRefusal(plan, accessBots(caller), caller.scriptMustWait && deps.bots().some((bot) => bot.busy));
    return denied ? refused(denied, denied.message) : null;
  }

  const serverWith = (server: StoredMcpServer, next: { enabled: boolean; optIn: boolean; pending: boolean }): StoredMcpServer => {
    const { optIn: _flag, accessPending: _pending, ...rest } = server;
    return { ...rest, enabled: next.enabled, ...(next.optIn ? { optIn: true as const } : {}), ...(next.pending ? { accessPending: true as const } : {}) } as StoredMcpServer;
  };

  /** A bot's id in what a failure reports, kept to the bots the caller may see. */
  const stepName = (caller: McpAccessCaller, id: string) => (seen(caller, id) ? `bot:${id}` : "bot:other");

  /** Saves a plan so that the server stays closed until every bot is where it should be. The first write turns it Off and marks the selection
   * as unfinished (both durable before any bot is touched), each bot is saved, and the last write sets the switch to `restoreTo` and clears the mark.
   * A failure leaves the server Off and marked, says from what was read back what is and is not saved, and returns what is `left` to write. */
  function commit(name: string, server: StoredMcpServer, plan: McpAccessPlan, caller: McpAccessCaller, { undoable, restoreTo }: { undoable: boolean; restoreTo: boolean }): { result: McpAccessResult<McpAccessApplied>; left?: McpAccessPlan } {
    const written: string[] = [];
    const byBot = new Map<string, McpAccessPlan["patches"]>();
    for (const patch of plan.patches) byBot.set(patch.id, [...byBot.get(patch.id) ?? [], patch]);
    const resumed = server.accessPending === true;
    const steps = [...(resumed ? [] : ["server"]), ...[...byBot.keys()].map((id) => stepName(caller, id)), "server"];
    const changes: Array<{ id: string; name: string; before: McpBotSelection; after: McpBotSelection }> = [];
    const nextOptIn = plan.optIn ? plan.optIn.to : server.optIn === true;
    const save = (state: { enabled: boolean; pending: boolean }) => deps.persistServers({ ...deps.servers(), [name]: serverWith(server, { ...state, optIn: nextOptIn }) });
    const failed = (error: unknown): McpAccessFailure => {
      deps.changed(name);
      const found = entry(name);
      const cause = error instanceof Error ? error.message : String(error);
      const view = found.ok ? viewOf(name, found.value, caller) : undefined;
      if (written.length === 0) {
        const now = found.ok ? (found.value.enabled ? "on" : "off") : "unknown";
        return { ok: false, status: 500, code: "not_saved", error: `Nothing was saved (${cause}). ${name} is still ${now}, as before.`, written, notWritten: steps, ...(view ? { view } : {}) };
      }
      const now = found.ok ? (found.value.enabled ? "on" : "off") : "unknown";
      return { ok: false, status: 500, code: "partial", error: `Saving stopped part way (${cause}). ${name} is ${now}${found.ok && found.value.accessPending ? ", and cannot be turned on until the selection is saved again" : ""}.`,
        written, notWritten: steps.slice(written.length), ...(view ? { view } : {}) };
    };
    const waiting = new Set(byBot.keys());
    try {
      if (!resumed) { save({ enabled: false, pending: true }); written.push("server"); }
      endUndos(name);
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
        waiting.delete(id);
        written.push(stepName(caller, id));
        changes.push({ id, name: bot.name, before, after: { mcpServers: set.mcpServers ?? bot.mcpServers, mcpOptIns: "mcpOptIns" in set ? set.mcpOptIns : bot.mcpOptIns } });
      }
      save({ enabled: restoreTo, pending: false });
      written.push("server");
    } catch (error) {
      if (changes.length) caller.record?.(changes);
      return { result: failed(error), left: { ...plan, optIn: null, patches: plan.patches.filter((patch) => waiting.has(patch.id)) } };
    }
    deps.changed(name);
    if (changes.length) caller.record?.(changes);
    const after = entry(name);
    if (!after.ok) return { result: after };
    const view = viewOf(name, after.value, caller);
    const undo = undoable ? deps.newId() : undefined;
    if (undo) keepUndo(undo, { name, back: invertMcpAccessPlan(plan), after: fingerprintOf(after.value), at: deps.now() });
    return { result: { ok: true, value: { view, written, gains: plan.gains.filter((id) => seen(caller, id)), losses: plan.losses.filter((id) => seen(caller, id)), ...(undo ? { undo } : {}) } } };
  }

  function keepUndo(token: string, snapshot: Snapshot): void {
    undos.set(token, snapshot);
    for (const key of [...undos.keys()].slice(0, Math.max(0, undos.size - UNDO_KEPT))) undos.delete(key);
  }

  /** One change is undone at a time: a newer one ends the undo of those before it. */
  function endUndos(name: string): void {
    for (const [token, snapshot] of undos) if (snapshot.name === name) undos.delete(token);
  }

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

    /** What the server list shows beside a row: who has it, counted over the bots the caller may see. */
    summary(name: string, caller: Pick<McpAccessCaller, "visible"> = {}): Pick<McpAccessView, "state" | "newBots" | "templateDecides" | "locked" | "pending"> | null {
      const found = entry(name);
      if (!found.ok) return null;
      const { state, newBots, templateDecides, locked, pending } = viewOf(name, found.value, { editable: () => false, scriptMustWait: false, ...caller });
      return { state, newBots, templateDecides, pending, ...(locked ? { locked } : {}) };
    },

    /** Whether the request could be saved now, for the server that is about to be added under this name: `server` is the entry as it would be saved, after placement. */
    check(name: string, server: StoredMcpServer, request: McpAccessRequest, caller: McpAccessCaller): McpAccessResult<McpAccessPlan> {
      return planFor(name, server, request, caller, deps.startsPersonal?.(name, server) ? "person" : undefined);
    },

    /** Saves the request against what was read: `fingerprint` must still describe the saved state. `null`: the server was just added for this and has no earlier state to be stale against. */
    apply(name: string, request: McpAccessRequest, fingerprint: string | null, caller: McpAccessCaller): McpAccessResult<McpAccessApplied> {
      return held(() => {
        const found = entry(name);
        if (!found.ok) return found;
        if (fingerprint !== null && fingerprint !== fingerprintOf(found.value)) {
          return { ok: false, status: 409, code: "stale", error: "This server or its bots changed since you opened this. Review the current selection and try again.", view: viewOf(name, found.value, caller) };
        }
        const planned = planFor(name, found.value, request, caller);
        if (!planned.ok) return planned;
        const resumed = found.value.accessPending === true;
        if (isEmptyMcpAccessPlan(planned.value) && !resumed) return { ok: true, value: { view: viewOf(name, found.value, caller), written: [], gains: [], losses: [] } };
        // A resumed selection has only the rest to write, so there is no whole change to undo; and it was off, so it stays off.
        return commit(name, found.value, planned.value, caller, { undoable: fingerprint !== null && !resumed, restoreTo: !resumed && found.value.enabled }).result;
      });
    },

    /** Puts back what an earlier change found, while nothing has changed since: the same server, the same bots, and what a save needs.
     * One that stops part way keeps its token for the rest. */
    undo(name: string, token: string, caller: McpAccessCaller): McpAccessResult<McpAccessApplied> {
      return held(() => {
        const snapshot = undos.get(token);
        if (!snapshot || snapshot.name !== name || deps.now() - snapshot.at > UNDO_MS) return { ok: false, status: 410, error: "This can no longer be undone." };
        const found = entry(name);
        if (!found.ok) { undos.delete(token); return { ok: false, status: 410, error: "This can no longer be undone." }; }
        if (fingerprintOf(found.value) !== snapshot.after) {
          undos.delete(token);
          return { ok: false, status: 409, code: "stale", error: "This server or its bots changed after that, so it was not undone.", view: viewOf(name, found.value, caller) };
        }
        const blocked = allowed(name, found.value, snapshot.back, caller);
        if (blocked) return { ...blocked, undo: token };
        const restoreTo = snapshot.restoreTo ?? found.value.enabled;
        const { result, left } = commit(name, found.value, snapshot.back, caller, { undoable: false, restoreTo });
        if (result.ok) return result;
        const now = entry(name);
        if (!now.ok || !left) return result;
        keepUndo(token, result.code === "not_saved" ? snapshot : { name, back: left, after: fingerprintOf(now.value), at: deps.now(), restoreTo });
        return { ...result, undo: token };
      });
    },

    /** Invalidate Undo and clear grants for an absent server. A fixed list keeps the name, as it always has. */
    forget(name: string): McpAccessForgotten {
      endUndos(name);
      return clearMcpBotGrants(name, deps.bots(), deps.patchBot);
    },
  };
}

export type McpBotAccess = ReturnType<typeof createMcpBotAccess>;
