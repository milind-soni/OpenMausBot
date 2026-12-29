import type { McpAccessLock, McpAccessMode, McpAccessState } from "../../shared/mcp-bot-access";
import type { LocaleKey } from "@/locales";

export type McpAccessStatus = "on" | "allowed" | "not-selected";
export type McpAccessReason = "server-off" | "not-starting" | "engine" | "tool-selection";

export interface McpAccessRow {
  id: string;
  name: string;
  hidden: boolean;
  busy: boolean;
  inherits: boolean;
  selected: boolean;
  status: McpAccessStatus;
  reason?: McpAccessReason;
  editable: boolean;
}

/** GET /api/mcp/servers/:name/bots. */
export interface McpAccessView {
  enabled: boolean;
  optIn: boolean;
  /** A choice of bots for this server was started and not finished: it stays off until the choice is saved again. */
  pending: boolean;
  locked?: McpAccessLock;
  newBots: boolean;
  templateDecides: boolean;
  state: McpAccessState;
  bots: McpAccessRow[];
  fingerprint: string;
}

/** `current`: what is saved is none of the three, because some bots have a fixed list that leaves this server out. Nothing to save until another is chosen. */
export type McpAccessChoiceMode = McpAccessMode | "current";

/** What the person is choosing in the sheet. */
export interface McpAccessChoice {
  mode: McpAccessChoiceMode;
  selected: ReadonlySet<string>;
}

export type McpAccessRequestBody = { mode: "all" } | { mode: "none" } | { mode: "selected"; bots: string[] };

export const requestOf = (choice: McpAccessChoice): McpAccessRequestBody | null =>
  choice.mode === "current" ? null : choice.mode === "selected" ? { mode: "selected", bots: [...choice.selected] } : { mode: choice.mode };

/** What Add starts with: the usual "every bot", unless that would leave out bots that keep to a list of their own. */
export const addChoiceOf = (bots: ReadonlyArray<{ fixedList?: boolean }>): McpAccessChoice =>
  ({ mode: bots.some((bot) => bot.fixedList) ? "current" : "all", selected: new Set() });

/** What Add sends of the choice: nothing where a new server already goes to exactly those bots. */
export function addRequestOf(choice: McpAccessChoice, bots: ReadonlyArray<{ fixedList?: boolean }>): McpAccessRequestBody | null {
  const request = requestOf(choice);
  return request?.mode === "all" && !bots.some((bot) => bot.fixedList) ? null : request;
}

/** The choice that matches what is saved now, or the one that was being saved when it is unfinished. */
export function choiceOf(view: Pick<McpAccessView, "optIn" | "pending" | "bots" | "state">): McpAccessChoice {
  const selected = new Set(view.bots.filter((bot) => bot.selected).map((bot) => bot.id));
  if (!view.optIn) return !view.pending && view.bots.some((bot) => !bot.selected) ? { mode: "current", selected } : { mode: "all", selected };
  return { mode: selected.size ? "selected" : "none", selected };
}

export interface McpAccessDiff {
  gains: McpAccessRow[];
  losses: McpAccessRow[];
  /** Bots the choice would change that this person may not edit: the server refuses the whole save. */
  blocked: McpAccessRow[];
  /** A bot that is working now keeps what it started with until its next turn. */
  busy: McpAccessRow[];
}

/** Who gains and who loses access under `choice`, from the rows as read. Rows are what the bots can use by their own
 * selection; a bot with a fixed list that the server will add the name to is counted by that selection too. */
export function diffOf(view: Pick<McpAccessView, "bots">, choice: McpAccessChoice): McpAccessDiff {
  const wants = (row: McpAccessRow) => choice.mode === "all" || (choice.mode === "selected" && choice.selected.has(row.id)) || (choice.mode === "current" && row.selected);
  const gains = view.bots.filter((row) => !row.selected && wants(row));
  const losses = view.bots.filter((row) => row.selected && !wants(row));
  const changed = [...gains, ...losses];
  return { gains, losses, blocked: changed.filter((row) => !row.editable), busy: changed.filter((row) => row.busy) };
}

/** The bots a legacy server leaves out: a fixed list without it, so the server is on for some bots and not others. */
export const leftOutOf = (view: Pick<McpAccessView, "optIn" | "bots">): McpAccessRow[] => (view.optIn ? [] : view.bots.filter((bot) => !bot.selected));

export const sameChoice = (view: Pick<McpAccessView, "optIn" | "pending" | "bots" | "state">, choice: McpAccessChoice): boolean => {
  const now = choiceOf(view);
  return now.mode === choice.mode && (choice.mode !== "selected" || (now.selected.size === choice.selected.size && [...now.selected].every((id) => choice.selected.has(id))));
};

export type McpAccessLine = { key: LocaleKey; params?: Record<string, string | number> };

/** The row's one-line summary of who has it, from stored state alone. */
export function summaryOf(state: McpAccessState, nameOf: (id: string) => string | undefined): McpAccessLine {
  switch (state.kind) {
    case "all": return { key: "mcpAccess.summary.all" };
    case "most": {
      const names = state.withoutIt.map(nameOf);
      const fixed = names.every((name) => name !== undefined) ? names.join(", ") : state.withoutIt.length;
      return { key: "mcpAccess.summary.most", params: { selected: state.selected, bots: state.bots, fixed } };
    }
    case "selected": return { key: "mcpAccess.summary.selected", params: { selected: state.selected, bots: state.bots } };
    case "none": return { key: "mcpAccess.summary.none" };
  }
}

/** What a bot made later gets: the new-bot template's list decides when it names one. */
export const newBotsKey = (view: Pick<McpAccessView, "newBots" | "templateDecides">): LocaleKey =>
  view.templateDecides ? "mcpAccess.newBots.template" : view.newBots ? "mcpAccess.newBots.yes" : "mcpAccess.newBots.no";

export const lockKey = (lock: McpAccessLock): LocaleKey => `mcpAccess.locked.${lock}` as LocaleKey;
export const reasonKey = (reason: McpAccessReason): LocaleKey => `mcpAccess.reason.${reason}` as LocaleKey;
