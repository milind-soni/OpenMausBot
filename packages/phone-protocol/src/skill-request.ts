/**
 * Durable payload on a learned-skill confirmation card. None of the staged
 * SKILL.md reaches the bot's enabled skill index until the user confirms; during
 * an update the approved version stays live.
 */
export type SkillRequestAction = "create" | "update" | "rename" | SkillSwitchAction;

/** Turning one of the bot's existing skills on or off, or deleting it: no new
 * SKILL.md, so the card shows the current one and approval binds to it. */
export type SkillSwitchAction = "enable" | "disable" | "delete";

export function isSkillSwitchAction(action: unknown): action is SkillSwitchAction {
  return action === "enable" || action === "disable" || action === "delete";
}

export function skillSwitchVerb(action: SkillSwitchAction): string {
  return action === "enable" ? "turn on" : action === "disable" ? "turn off" : "delete";
}

/** One skill a Chief of Staff turns on or off for a teammate, as part of a change to several at once. */
export interface TeammateSkillChange {
  botId: string;
  botName: string;
  name: string;
  action: "enable" | "disable";
}

/** Kept on the receipt so Undo reverts the library write and the assignments together. */
export interface SkillShareRecord {
  /** deduplicated: identical bytes were already in the library; assigned: it already was a library skill. */
  library: "installed" | "deduplicated" | "assigned" | "updated";
  sha256: string;
  sharedAt: number;
  assigned: Array<{ botId: string; name: string }>;
  skipped: Array<{ botId: string; name: string; reason: string }>;
}

export interface SkillRequestFile {
  path: string;
  /** UTF-8 text, or base64 bytes when encoding is "base64". */
  content: string;
  encoding?: "base64";
  executable?: boolean;
}

export interface SkillRequestScope {
  allBots: boolean;
  departments: string[];
  bots: string[];
  devices?: string[];
  isPrivate?: boolean;
}

export interface SkillRequestCatalog {
  operation: "update" | "sync" | "scope" | "rollback" | "archive";
  kind: "bot" | "library" | "workspace";
  revision?: string;
  previousRevision?: string;
}

export interface SkillRequestCardData {
  version: 1;
  requestId: string;
  botId: string;
  threadId: string;
  stagedId: string;
  action: SkillRequestAction;
  name: string;
  /** rename: the name the skill had before this change. */
  from?: string;
  gist: string;
  /** Human-readable provenance retained with the installed skill. */
  source?: string;
  /** Exact, secret-scrubbed SKILL.md shown as plain text before approval. */
  preview?: string;
  /** Binds approval to the exact bytes shown in preview. */
  sha256?: string;
  /** Files beside SKILL.md. Older cards use references/<topic>.md text files here. */
  references?: SkillRequestFile[];
  /** Binds approval to the exact side-file bytes and paths in older cards. */
  referencesSha256?: string;
  /** Binds approval to every file in a full skill folder, executable bits included. */
  filesSha256?: string;
  /** The complete file tree reviewed on the card, including binary files that are not sent as previews. */
  fileTree?: Array<{ path: string; size: number; sha256: string; executable?: boolean; binary?: boolean }>;
  /** A plain unified diff of SKILL.md against the installed version, when one exists. */
  diff?: string;
  /** Library/workspace assignments the change applies to. */
  scope?: SkillRequestScope;
  catalog?: SkillRequestCatalog;
  warnings: string[];
  createdAt: number;
  /** An update or delete that applied without a person: the SKILL.md it replaced or removed, so
   * Undo can put it back while the skill is unchanged since. enabled is false for a deleted skill that was off. */
  previous?: {
    preview: string;
    source: string;
    references?: SkillRequestFile[];
    filesSha256?: string;
    scope?: SkillRequestScope;
    enabled?: boolean;
    revision?: string;
  };
  shared?: SkillShareRecord;
  shareError?: string;
  /** The change is to a skill on all of the person's bots, not this bot's own. */
  allBots?: true;
  /** A Chief of Staff's change to its teammates' skills: every one listed is turned on or off together. */
  teammates?: TeammateSkillChange[];
  /** A background review proposed this change after the turn ended. No turn awaits its decision. */
  postTurnReview?: true;
  /** Set once the decision has been handed back to the turn that parked on this card. */
  resumed?: boolean;
}

export type SkillBatchItemStatus = "pending" | "applied" | "rejected" | "failed";

export interface SkillBatchItem extends SkillRequestCardData {
  status: SkillBatchItemStatus;
  error?: string;
  /** What the person chose for this item; kept apart from the processing status so a failed approval is not read as a denial. */
  decision?: "allow" | "deny";
}

/** A reviewed set of learned-skill writes. Staged files and per-item application replay stay in the skill store. */
export interface SkillBatchCardData {
  version: 1;
  batchId: string;
  botId: string;
  threadId: string;
  items: SkillBatchItem[];
  decisionVersion: number;
  createdAt: number;
  resumed?: boolean;
  /** Why recording the outcomes could not finish; carried into the resumed model's text. */
  settlementMessage?: string;
}

/** The hash a current client may echo after it displayed the complete
 * proposal. Old cards deliberately return undefined and remain deny-only. */
export function reviewedSkillSha256(request: SkillRequestCardData): string | undefined {
  if (!request.preview || !request.sha256 || !/^[a-f0-9]{64}$/i.test(request.sha256)) return undefined;
  return request.sha256;
}

/** Map the server-authored affirmative labels explicitly and fail closed for
 * anything else. This keeps new Update/Apply wording working without turning
 * an unknown or corrupted card answer into approval. */
export function skillRequestBehavior(answer: string): "allow" | "deny" {
  const normalized = answer.trim().toLowerCase();
  return ["enable", "turn on", "turn off", "delete", "update", "apply", "allow", "allow once", "confirm", "yes"].includes(normalized)
    ? "allow"
    : "deny";
}
