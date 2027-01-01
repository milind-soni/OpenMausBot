export type MoveKind = "routine" | "call" | "webhook" | "app-event" | "app-watch" | "imported-skill" | "library-skill";
export type SendKind = "bot" | "skill" | "login" | "1password" | "secret" | "setting" | MoveKind;

export interface SendItem {
  key: string;
  kind: SendKind;
  label: string;
  detail?: string;
  id?: string;
  bot?: string;
  parts: Record<string, string>;
  /** Of a bot coming back to the side that lists it: the other side's is newer, and goes. */
  returning?: true;
}
/** `chats`: the server takes chats by row (server/cloud-send-chats.ts). `vault`: it takes saved Vault secrets by id.
 * `appWatch`: it takes what bots watch and follow, which is in `watches`, apart from the items a plan compares. `mcpAccess`: it keeps a bot's grants for selected-only MCP servers. */
export interface SendSummary { v: 1; appVersion: string | null; items: SendItem[]; watches?: SendItem[]; chats?: true; vault?: true; appWatch?: true; mcpAccess?: true }

export type RowState = "only-here" | "on-both" | "to-update" | "differs" | "removed" | "off";
export interface PlanRow {
  key: string;
  kind: SendKind;
  label: string;
  detail?: string;
  id?: string;
  bot?: string;
  state: RowState;
  parts?: string[];
  differs?: string[];
}
export interface SendPlan {
  rows: PlanRow[];
  cloudOnly: Array<{ key: string; kind: SendKind; label: string; detail?: string; bot?: string }>;
  baseline: Record<string, Record<string, [string, string]>>;
  removed: string[];
}
export type SentRecord = Record<string, Record<string, [string, string]>>;
export type OffReason = "you" | "removed";

export declare const BOT_PARTS: Readonly<Record<string, readonly string[]>>;
export declare const MOVE_LINE: string;
export declare const TEAM_MOVE_LINE: "team-move";
export declare const BOT_MOVE_LINE: "bot-move";
export declare const MOVE_BOT_PARTS: Readonly<Record<string, readonly string[]>>;
export declare const AUTOMATION_KINDS: readonly MoveKind[];
export declare const MOVE_KINDS: readonly MoveKind[];
export declare const PICTURE_PART: "picture";
export declare const SETTINGS: readonly ["profile", "language"];
export declare const KINDS: readonly SendKind[];
export declare const EMPTY: "-";
export declare const itemKey: Readonly<{
  bot(id: string): string;
  skill(botId: string, name: string): string;
  login(site: string, username: string, exactHost?: string): string;
  secret(id: string): string;
  onePassword(): string;
  setting(name: string): string;
  moved(kind: MoveKind, id: string): string;
}>;
export declare function parseSendSummary(value: unknown): SendSummary | null;
/** `theirs`: per item, the parts a copy left as My Cloud's own; `made`: the bots a send made on My Cloud whose fields are
 * not all recorded yet. */
export declare function planSend(input: { local: SendSummary | null; cloud: SendSummary | null; sent?: SentRecord; off?: Record<string, OffReason>; force?: string[];
  theirs?: Record<string, string[]>; made?: string[] }): SendPlan;
/** After planSend, for a plan that carries everything: a move records what both sides hold otherwise as settled
 * (`kept.sent`); a copy keeps those parts by name instead (`kept.theirs`). True when `kept` changed. */
export declare function settleDiffering(planned: SendPlan, kept: { sent: SentRecord; theirs?: Record<string, string[]> }, mine: SendSummary | null, theirs: SendSummary | null, copy: boolean): boolean;
export declare function pendingRows(plan: Pick<SendPlan, "rows">): PlanRow[];
export declare function differenceSignature(plan: SendPlan): string;
export function failedSummary(outcome: import("./cloud-send.mjs").CloudSendOutcome): import("./cloud-send.mjs").CloudSendFailure;
export function resultKey(last: { at: number }): string;
