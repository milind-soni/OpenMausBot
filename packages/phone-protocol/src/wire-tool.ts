import type { PlaceRow } from "./place-view.ts";
import type { ServerToolText } from "./server-text.ts";

/** Bounded unified diff captured for a file-editing tool call. */
export interface WireToolDiff {
  /** Workspace-relative POSIX path when inside the session workspace; redacted. */
  path: string;
  /** Unified diff hunks (and optional file headers), redacted and bounded. */
  patch: string;
  /** Added lines counted before display truncation. */
  added: number;
  /** Removed lines counted before display truncation. */
  removed: number;
  /** Present when the file did not exist before the edit. */
  isNew?: true;
  /** Present (`false`) when hunks could not be placed at exact pre-edit line numbers. */
  located?: false;
  /** Present when the patch was shortened on whole-line boundaries to fit the display cap. */
  truncated?: true;
}

export type ToolResultReceipt = "verified" | "failed" | "blocked" | "pending" | "uncertain" | "partial";

/** An activity chip serialized beside a transcript line. */
export interface WireTool extends ServerToolText {
  name: string; ok?: boolean; spoken?: string; setup?: boolean; terminal?: boolean; summary?: string;
  /** Human-readable display summary supplied by the harness, redacted and bounded. Distinct from command-only `summary`. */
  displaySummary?: string;
  input?: string; output?: string;
  /** Bounded pre-edit unified diff for file-editing tool calls. */
  diff?: WireToolDiff;
  resultReceipt?: ToolResultReceipt;
  /** What the call works on, as its live status said it: the chip's and the "Now" card's specific words. `whose`: the person whose own app or MCP server the call used. */
  step?: import("./turn-progress.ts").LiveStep; whose?: { person: string; app: string };
  /** error rows: the installed Claude Code is too old for the model, and
   * the UI can offer to update it in place. notice rows: `rescue`, a turn that heard nothing from its AI for a while. */
  claudeUpdate?: boolean; rescue?: import("./first-reply-rescue.ts").FirstReplyRescue;
  /** error rows: the place this turn could not use. */
  place?: PlaceRow;
  /** error rows: epoch ms when the usage limit that stopped the turn resets. */
  limitResetsAt?: number;
  /** error rows: the Cloud's Claude credit refused the turn; `name` keeps why. */
  trialCredit?: "used_up" | "ended" | "paused" | "too_low";
  /** A failed step on an MCP server, in the reader's language: which server, why, and what to do. */
  problem?: string;
  /** Provider item identity, scoped to the owning turn. */
  itemId?: string;
  /** Whether the harness captured the full redacted result. Private
   * server-local spill paths are not exposed to clients. */
  fullResult?: boolean;
}
