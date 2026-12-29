/** Which bots can use one MCP server. Pure: every input is passed in, nothing is read or written here.
 *
 * A bot's own selection is two fields. `mcpServers` is a fixed list: only those servers, none added later. Without it the
 * bot takes every enabled server, and a server marked `optIn` (selected-only) is then reached only through
 * `mcpOptIns`, the selected-only servers this bot was picked for. `mcpOptIns` is read only while there is no fixed list. */

export interface McpBotSelection {
  mcpServers?: readonly string[] | null;
  mcpOptIns?: readonly string[] | null;
}

export interface McpServerSelectionFacts {
  name: string;
  /** Selected-only: bots on "every server" need a grant for it. */
  optIn?: boolean;
  /** The bot a server belongs to; its own servers are never selected-only. */
  bot?: string;
}

export interface McpServerFacts extends McpServerSelectionFacts {
  enabled: boolean;
}

/** A bot on a fixed list keeps to it; any other bot takes every server. */
export const usesFixedMcpList = (bot: McpBotSelection): bot is { mcpServers: readonly string[] } => Array.isArray(bot.mcpServers);

const grantedMcpOptIn = (bot: McpBotSelection, name: string): boolean => Array.isArray(bot.mcpOptIns) && bot.mcpOptIns.includes(name);

/** Whether the bot's own selection reaches `server`. Ownership, the on/off switch, policy and health are separate layers. */
export function mcpSelectionAllows(bot: McpBotSelection, server: McpServerSelectionFacts): boolean {
  if (usesFixedMcpList(bot)) return bot.mcpServers.includes(server.name);
  return server.optIn !== true || server.bot !== undefined || grantedMcpOptIn(bot, server.name);
}

/** Whether `bot` can use `server`: on, its own or shared, and selected. */
export function mcpServerOnForBot(bot: McpBotSelection & { id?: string }, server: McpServerFacts): boolean {
  return server.enabled && (!server.bot || server.bot === bot.id) && mcpSelectionAllows(bot, server);
}

/** The names `bot` can use, in the order given. */
export function effectiveMcpNames(bot: McpBotSelection & { id?: string }, servers: readonly McpServerFacts[]): string[] {
  return servers.filter((server) => mcpServerOnForBot(bot, server)).map((server) => server.name);
}

/** Whether `list`, a first list for a bot that has none, was built from an older read of the servers: it names a selected-only
 * server the bot was not picked for, and differs from what the bot can use now by more than the one switch a person taps. */
export function mcpFirstListIsStale(bot: McpBotSelection & { id?: string }, servers: readonly McpServerFacts[], list: readonly string[]): boolean {
  if (usesFixedMcpList(bot)) return false;
  const now = effectiveMcpNames(bot, servers);
  const added = list.filter((name) => !now.includes(name));
  const dropped = now.filter((name) => !list.includes(name));
  return added.length + dropped.length > 1 && servers.some((server) => added.includes(server.name) && !mcpSelectionAllows(bot, server));
}

/** Whether saving `after` over `before` lets the bot use a server it could not use. `servers` is every saved server; a
 * server added later is checked too, once as an ordinary one and once as a selected-only one. */
export function mcpSelectionWidens(
  before: McpBotSelection,
  after: McpBotSelection,
  servers: readonly McpServerSelectionFacts[],
): boolean {
  const names = new Set(servers.map((server) => server.name));
  for (const list of [before.mcpServers, after.mcpServers, before.mcpOptIns, after.mcpOptIns]) for (const name of list ?? []) names.add(name);
  const known = new Map(servers.map((server) => [server.name, server]));
  const probes: McpServerSelectionFacts[] = [...names].map((name) => known.get(name) ?? { name }).concat({ name: "\u0000later" }, { name: "\u0000later-selected", optIn: true });
  return probes.some((probe) => !mcpSelectionAllows(before, probe) && mcpSelectionAllows(after, probe));
}

export type McpAccessMode = "all" | "selected" | "none";

export type McpAccessRequest =
  | { mode: "all" }
  | { mode: "none" }
  | { mode: "selected"; bots: readonly string[] };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** The wire request: `bots` goes with "selected" and nothing else. */
export function parseMcpAccessRequest(body: unknown): Parsed<{ request: McpAccessRequest; fingerprint: string }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Send a mode (all, selected or none) and the fingerprint you last read." };
  const { mode, bots, fingerprint } = body as { mode?: unknown; bots?: unknown; fingerprint?: unknown };
  if (typeof fingerprint !== "string" || !fingerprint) return { ok: false, error: "Send the fingerprint from the last read of this server's bots." };
  if (mode === "all" || mode === "none") {
    if (bots !== undefined) return { ok: false, error: `Bots can only be named with mode "selected". Leave them out for "${mode}".` };
    return { ok: true, value: { request: { mode }, fingerprint } };
  }
  if (mode !== "selected") return { ok: false, error: 'mode must be "all", "selected" or "none".' };
  if (!Array.isArray(bots) || bots.some((id) => typeof id !== "string" || !id)) return { ok: false, error: 'Name the bots to select as a list of bot ids, or choose "none".' };
  const unique = [...new Set(bots as string[])];
  if (!unique.length) return { ok: false, error: 'Select at least one bot, or choose "No bots".' };
  return { ok: true, value: { request: { mode: "selected", bots: unique }, fingerprint } };
}

export interface McpAccessBot extends McpBotSelection {
  id: string;
  name: string;
  hidden?: boolean;
  /** Whether this request may change the bot's record. */
  editable: boolean;
  /** Whether the caller may know the bot exists: a bot that is not is never named in what a refusal says. Default true. */
  visible?: boolean;
}

export interface McpAccessServer {
  name: string;
  optIn?: boolean;
  /** Set when the server cannot be given to bots from its row: another bot's own, a person's own, on another computer, or blocked by policy. */
  locked?: McpAccessLock;
}

export type McpAccessLock = "owned" | "person" | "elsewhere" | "policy";

export interface McpBotPatch {
  id: string;
  field: "mcpServers" | "mcpOptIns";
  from: string[] | null;
  /** An emptied `mcpOptIns` is dropped (null); a fixed list is never dropped. */
  to: string[] | null;
}

export interface McpAccessPlan {
  optIn: { from: boolean; to: boolean } | null;
  patches: McpBotPatch[];
  /** The bots that could not use the server and now can, and the reverse, by their selection alone. */
  gains: string[];
  losses: string[];
}

export type McpAccessRefusal =
  | { kind: "locked"; lock: McpAccessLock; message: string }
  | { kind: "unknown-bots"; bots: string[]; message: string }
  | { kind: "not-editable"; bots: string[]; message: string }
  | { kind: "limit"; bots: string[]; message: string }
  | { kind: "busy"; message: string }
  | { kind: "invariant"; message: string };

const LOCK_TEXT: Record<McpAccessLock, string> = {
  owned: "This server belongs to one bot, so it cannot be given to others.",
  person: "Each person connects this one themselves, so bots cannot be chosen here.",
  elsewhere: "This server runs on another computer, so bots cannot be chosen here.",
  policy: "Your organisation's policy blocks this server.",
};

/** Names the bots the caller may know about; with any other in the list, says so without naming whom. */
function refusalText(lead: string, ids: readonly string[], byId: (id: string) => McpAccessBot, tail: string): string {
  const all = ids.every((id) => byId(id).visible !== false);
  return all ? `${lead} ${ids.map((id) => byId(id).name).join(", ")}, ${tail}` : `${lead} every bot this affects, ${tail}`;
}

const without = (list: readonly string[], name: string) => list.filter((item) => item !== name);
const withName = (list: readonly string[], name: string) => (list.includes(name) ? [...list] : [...list, name]);

/** What one bot's two fields become for `name` when the server is selected-only (`optIn`) or not, and the bot is picked or not. */
function botPatchesFor(bot: McpAccessBot, name: string, picked: boolean, optIn: boolean): McpBotPatch[] {
  const out: McpBotPatch[] = [];
  const fixed = usesFixedMcpList(bot);
  const grants = Array.isArray(bot.mcpOptIns) ? [...bot.mcpOptIns] : null;
  if (fixed) {
    const list = [...bot.mcpServers];
    const next = picked ? withName(list, name) : without(list, name);
    if (next.length !== list.length) out.push({ id: bot.id, field: "mcpServers", from: list, to: next });
    // A grant beside a fixed list is ignored, but would come back if the bot went back to "every server".
    if (grants?.includes(name)) out.push(grantPatch(bot.id, grants, without(grants, name)));
    return out;
  }
  if (!optIn) {
    if (grants?.includes(name)) out.push(grantPatch(bot.id, grants, without(grants, name)));
    return out;
  }
  if (picked && !grants?.includes(name)) out.push(grantPatch(bot.id, grants, withName(grants ?? [], name)));
  if (!picked && grants?.includes(name)) out.push(grantPatch(bot.id, grants, without(grants, name)));
  return out;
}

const grantPatch = (id: string, from: string[] | null, to: string[]): McpBotPatch => ({ id, field: "mcpOptIns", from, to: to.length ? to : null });

/** A bot's two fields after `patches`. */
export function applyMcpBotPatches<T extends McpBotSelection & { id: string }>(bots: readonly T[], patches: readonly McpBotPatch[]): T[] {
  return bots.map((bot) => {
    const mine = patches.filter((patch) => patch.id === bot.id);
    if (!mine.length) return bot;
    const next: T = { ...bot };
    for (const patch of mine) {
      if (patch.to === null) delete next[patch.field];
      else (next as McpBotSelection)[patch.field] = [...patch.to];
    }
    return next;
  });
}

/** The change must touch only this server's name in each bot's lists. Every other server, present or added later, and
 * each bot's choice between a fixed list and "every server", has to come out as it was. */
function keepsEveryOtherServer(name: string, before: readonly McpAccessBot[], after: readonly McpAccessBot[]): boolean {
  const others = new Set<string>(["\u0000later"]);
  for (const bot of before) for (const list of [bot.mcpServers, bot.mcpOptIns]) for (const item of list ?? []) if (item !== name) others.add(item);
  return before.every((bot, index) => {
    const next = after[index]!;
    if (usesFixedMcpList(bot) !== usesFixedMcpList(next)) return false;
    if (usesFixedMcpList(bot) && usesFixedMcpList(next) && JSON.stringify(without(bot.mcpServers, name)) !== JSON.stringify(without(next.mcpServers, name))) return false;
    if (JSON.stringify(without(bot.mcpOptIns ?? [], name)) !== JSON.stringify(without(next.mcpOptIns ?? [], name))) return false;
    return [...others].every((other) => [false, true].every((optIn) => mcpSelectionAllows(bot, { name: other, optIn }) === mcpSelectionAllows(next, { name: other, optIn })));
  });
}

/** Whether the caller may save `plan` over `bots`: every bot it writes, and every bot that gains or loses the server by the
 * flag alone, must exist and be one the caller can change; and a script may not widen while a bot is working. */
export function mcpPlanRefusal(plan: McpAccessPlan, bots: readonly McpAccessBot[], scriptMustWait: boolean): McpAccessRefusal | null {
  const byId = (id: string) => bots.find((bot) => bot.id === id)!;
  const touched = [...new Set([...plan.patches.map((patch) => patch.id), ...plan.gains, ...plan.losses])];
  const missing = touched.filter((id) => !bots.some((bot) => bot.id === id));
  if (missing.length) return { kind: "unknown-bots", bots: missing, message: "A bot this change touches no longer exists. Read the bots again." };
  const blocked = touched.filter((id) => !byId(id).editable);
  if (blocked.length) return { kind: "not-editable", bots: blocked.filter((id) => byId(id).visible !== false), message: refusalText("You cannot change", blocked, byId, "so nothing was saved.") };
  if (scriptMustWait && (plan.gains.length || plan.optIn?.to === false)) {
    return { kind: "busy", message: "A bot is working right now, so this change has to come from the desktop app or a paired device. Try again once every bot is idle." };
  }
  return null;
}

export type McpAccessPlanResult = { ok: true; value: McpAccessPlan } | { ok: false; error: string; refusal: McpAccessRefusal };

export interface McpAccessPlanInput {
  server: McpAccessServer;
  bots: readonly McpAccessBot[];
  request: McpAccessRequest;
  /** The most servers one list may name. */
  limit: number;
  /** A local script outside the desktop app is asking while a bot is working: it may narrow, not widen. */
  scriptMustWait: boolean;
}

/** What the request changes, or why it cannot be done. Writes nothing; running it on the state it produced yields no patches. */
export function planMcpBotAccess(input: McpAccessPlanInput): McpAccessPlanResult {
  const { server, bots, request, limit } = input;
  const name = server.name;
  const refuse = (refusal: McpAccessRefusal) => ({ ok: false as const, error: refusal.message, refusal });
  if (server.locked) return refuse({ kind: "locked", lock: server.locked, message: LOCK_TEXT[server.locked] });
  const picked = new Set(request.mode === "selected" ? request.bots : []);
  const unknown = [...picked].filter((id) => !bots.some((bot) => bot.id === id));
  if (unknown.length) return refuse({ kind: "unknown-bots", bots: unknown, message: `These bots no longer exist: ${unknown.join(", ")}. Read the bots again.` });

  const optIn = request.mode !== "all";
  const patches = bots.flatMap((bot) => botPatchesFor(bot, name, request.mode === "all" || picked.has(bot.id), optIn));

  const byId = (id: string) => bots.find((bot) => bot.id === id)!;
  const after = applyMcpBotPatches(bots, patches);
  const before = { name, ...(server.optIn ? { optIn: true } : {}) };
  const next = { name, ...(optIn ? { optIn: true } : {}) };
  const gains = bots.filter((bot, index) => !mcpSelectionAllows(bot, before) && mcpSelectionAllows(after[index]!, next)).map((bot) => bot.id);
  const losses = bots.filter((bot, index) => mcpSelectionAllows(bot, before) && !mcpSelectionAllows(after[index]!, next)).map((bot) => bot.id);

  const flag = Boolean(server.optIn);
  const draft: McpAccessPlan = { optIn: flag === optIn ? null : { from: flag, to: optIn }, patches, gains, losses };
  const denied = mcpPlanRefusal(draft, bots, false);
  if (denied) return refuse(denied);
  const crowded = [...new Set(patches.filter((patch) => patch.to && patch.to.length > limit && (patch.to.length > (patch.from?.length ?? 0))).map((patch) => patch.id))];
  if (crowded.length) return refuse({ kind: "limit", bots: crowded.filter((id) => byId(id).visible !== false), message: refusalText(`A bot can name at most ${limit} MCP servers:`, crowded, byId, "would go over, so nothing was saved.") });

  if (!keepsEveryOtherServer(name, bots, after)) return refuse({ kind: "invariant", message: "This change would have touched another server's access, so nothing was saved." });
  const waiting = mcpPlanRefusal(draft, bots, input.scriptMustWait);
  if (waiting) return refuse(waiting);
  return { ok: true, value: draft };
}

export const isEmptyMcpAccessPlan = (plan: McpAccessPlan): boolean => plan.optIn === null && plan.patches.length === 0;

/** The patches that put every bot back where `plan` found it. */
export const invertMcpAccessPlan = (plan: McpAccessPlan): McpAccessPlan => ({
  optIn: plan.optIn ? { from: plan.optIn.to, to: plan.optIn.from } : null,
  patches: plan.patches.map((patch) => ({ ...patch, from: patch.to, to: patch.from })),
  gains: plan.losses,
  losses: plan.gains,
});

export type McpAccessState =
  | { kind: "all"; bots: number }
  | { kind: "most"; bots: number; selected: number; withoutIt: string[] }
  | { kind: "selected"; bots: number; selected: number }
  | { kind: "none"; bots: number };

/** The row's summary, derived from stored state alone. */
export function mcpAccessState(server: McpServerSelectionFacts, bots: ReadonlyArray<McpBotSelection & { id: string }>): McpAccessState {
  const withoutIt = bots.filter((bot) => !mcpServerOnForBot(bot, { ...server, enabled: true })).map((bot) => bot.id);
  const reached = bots.length - withoutIt.length;
  if (server.optIn) return reached ? { kind: "selected", bots: bots.length, selected: reached } : { kind: "none", bots: bots.length };
  return withoutIt.length ? { kind: "most", bots: bots.length, selected: reached, withoutIt } : { kind: "all", bots: bots.length };
}

/** What a bot created from the new-bot template starts with, for this server. */
export const newBotsGetMcpServer = (template: McpBotSelection | undefined, server: McpServerSelectionFacts): boolean =>
  mcpServerOnForBot(template ?? {}, { ...server, enabled: true });

/** The text hashed for a freshness check: the server's switch and flag, and every bot's two fields. */
export function mcpAccessSnapshot(server: { enabled: boolean; optIn?: boolean; accessPending?: boolean }, bots: ReadonlyArray<McpBotSelection & { id: string }>): string {
  return JSON.stringify([
    server.enabled, server.optIn === true, server.accessPending === true,
    [...bots].sort((a, b) => (a.id < b.id ? -1 : 1)).map((bot) => [bot.id, bot.mcpServers ?? null, bot.mcpOptIns ?? null]),
  ]);
}

export interface McpPickerServer extends McpServerFacts {
  /** Every bot's, or the bot's own. */
  bot?: string;
}

export interface McpPickerPatch {
  mcpServers?: string[] | null;
  mcpOptIns?: string[] | null;
}

const toList = (names: readonly string[]): string[] | null => (names.length ? [...names] : null);

/** What ticking or unticking `name` on this bot's own page saves. The bot keeps its choice between a fixed list and "every
 * server" unless the person unticks an ordinary server on a bot that has no list, which is a choice about this one bot. */
export function mcpPickerToggle(bot: McpBotSelection & { id: string }, servers: readonly McpPickerServer[], name: string): McpPickerPatch {
  const target = servers.find((server) => server.name === name);
  if (usesFixedMcpList(bot)) {
    const list = bot.mcpServers.includes(name) ? without(bot.mcpServers, name) : [...bot.mcpServers, name];
    return { mcpServers: list, ...(bot.mcpOptIns?.length ? { mcpOptIns: null } : {}) };
  }
  const grants = bot.mcpOptIns ?? [];
  if (target?.optIn === true && !target.bot) return { mcpOptIns: toList(grants.includes(name) ? without(grants, name) : [...grants, name]) };
  const current = effectiveMcpNames(bot, servers.map((server) => ({ ...server, enabled: true })));
  const list = current.includes(name) ? without(current, name) : [...current, name];
  return { mcpServers: list, ...(grants.length ? { mcpOptIns: null } : {}) };
}

/** Going back to "every enabled server": the selected-only servers the list named stay with the bot as grants. */
export function mcpPickerUseAll(bot: McpBotSelection, servers: readonly McpPickerServer[]): McpPickerPatch {
  const kept = usesFixedMcpList(bot) ? servers.filter((server) => server.optIn === true && !server.bot && bot.mcpServers.includes(server.name)).map((server) => server.name) : [];
  return { mcpServers: null, mcpOptIns: toList(kept) };
}

/** A tick on the bot's own page, as the wire carries it: a name and the state wanted, or "every enabled server". It names what the
 * person did, not the lists they saw, so it is worked out again against what is saved now and a stale page cannot overwrite a newer one. */
export type McpPickerAction = { name: string; on: boolean } | { all: true };

export function parseMcpPickerAction(body: unknown): Parsed<McpPickerAction> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "mcpSwitch must be { name, on } or { all: true }." };
  const { name, on, all } = body as { name?: unknown; on?: unknown; all?: unknown };
  if (all === true && name === undefined && on === undefined) return { ok: true, value: { all: true } };
  if (typeof name === "string" && name && typeof on === "boolean" && all === undefined) return { ok: true, value: { name, on } };
  return { ok: false, error: "mcpSwitch must be { name, on } or { all: true }." };
}

/** What the picker action saves for this bot over the saved servers; nothing when the bot is already as asked. */
export function mcpPickerApply(bot: McpBotSelection & { id: string }, servers: readonly McpPickerServer[], action: McpPickerAction): McpPickerPatch {
  if ("all" in action) return usesFixedMcpList(bot) ? mcpPickerUseAll(bot, servers) : {};
  const target = servers.find((server) => server.name === action.name);
  if (!target || (target.bot && target.bot !== bot.id)) return {};
  return mcpSelectionAllows(bot, target) === action.on ? {} : mcpPickerToggle(bot, servers, action.name);
}
