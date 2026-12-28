// Codex owns history; this receipt only remembers which bot rules and which
// volatile context digest the native thread last carried.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import type { SendTurnInput } from "../contracts.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { CodexApprovalParams } from "./codex-approval-config.ts";
import { OFFICIAL_CODEX_PROVIDER } from "./codex-catalog.ts";
import { CodexRpcError } from "./codex-errors.ts";

export const CODEX_LINUX_SANDBOX_NOTE =
  "Shell commands here run in Codex's Linux sandbox: root-owned files appear owned by nobody (uid 65534) and the network may be blocked, so ssh and git over SSH can fail with \"Bad owner or permissions on /etc/ssh/...\". That is usually the sandbox, not a host fault: run them through an approved escalation outside the sandbox before calling it one.";

/** Explains Linux user-namespace uid mapping when Codex turns run inside a sandbox. */
export function codexSandboxNote(
  params: Pick<CodexApprovalParams, "thread" | "turn">,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "linux") return "";
  const sandboxPolicy = (params.turn.sandboxPolicy as { type?: unknown } | undefined)?.type;
  if (typeof sandboxPolicy === "string") {
    return sandboxPolicy === "dangerFullAccess" || sandboxPolicy === "externalSandbox" ? "" : CODEX_LINUX_SANDBOX_NOTE;
  }
  if (typeof params.thread.permissions === "string") return "";
  const threadSandbox = params.thread.sandbox;
  if (typeof threadSandbox !== "string" || threadSandbox === "danger-full-access") return "";
  return CODEX_LINUX_SANDBOX_NOTE;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const EMPTY_DIGEST = digest("");
const UNCONFIRMED_DIGEST = digest("\0unconfirmed");

export interface CodexInstructionReceipt {
  instructions: string;
  volatile?: string;
  roster?: string;
  launchedInstructions?: string;
  launchedRoster?: string;
  launchedLength?: number;
  /** Characters of OpenMausBot developer blocks this native thread's history carries. */
  injected?: number;
  /** Short digest per stable section of the block last carried, by section id, so an update can say which ones changed. */
  sections?: Record<string, string>;
  /** `sections` of the block the thread was launched with, when it differs; compaction returns the thread to it. */
  launchedSections?: Record<string, string>;
  /** Label and opening words of each section text above, by its digest, so an update can point the model at the earlier text. */
  openings?: Record<string, [string, string]>;
}

export interface SyncCodexInstructionsOptions {
  /** The team roster section inside `instructions`; changes ride as an in-turn note instead of a full developer block. */
  roster?: string;
  /** True when this turn passed `developerInstructions` to `thread/start` or `thread/resume` (updating what survives compaction). */
  configUpdated?: boolean;
  /** Id, length and label of each section of the stable prompt, in order, as `instructions` starts with them. */
  layout?: ReadonlyArray<readonly [string, number, string?]>;
  /** Characters of developer content the thread may carry before a fresh session; defaults to the provider cap. */
  limit?: number;
  /** Told about every block sent again or reset, and why. */
  log?: (record: CodexInstructionUpdate) => void;
}

export interface CodexInstructionUpdate {
  instructions: "inject" | "reset";
  /** Stable section ids whose text changed, appeared or disappeared; `order` when only their order moved; `unknown` when
   * the receipt or layout cannot tell. Codex's own configured rules and the sandbox note count as `native-rules`. */
  changed: string[];
  length: number;
  injected: number;
  limit: number;
}

export interface SyncCodexInstructionsResult {
  deliverVolatile: boolean;
  hadVolatile: boolean;
  deliverRoster: boolean;
  hadRoster: boolean;
  commitVolatile: (() => void) | null;
  resetSession: false | "instruction-overflow" | "instruction-unsupported";
}

// Providers merge developer content into one system prompt with a hard character cap (GLM rejects above 100,000); 85,000 leaves room for Codex's own developer blocks.
export const CODEX_INJECTED_CHAR_LIMIT = 85_000;
// Measured with Codex 0.177.4 on a signed-in ChatGPT account: 800,000 characters were accepted and read to the last line,
// as one start block and as ten accumulated updates, on every model the account offered.
export const CODEX_CHATGPT_INSTRUCTION_LIMIT = 800_000;

/** Only Codex's own ChatGPT login on OpenAI's provider was measured; every other route keeps the provider cap. */
export function codexInstructionLimit(chatgptLogin: boolean, provider: string | null | undefined): number {
  return chatgptLogin && provider === OFFICIAL_CODEX_PROVIDER ? CODEX_CHATGPT_INSTRUCTION_LIMIT : CODEX_INJECTED_CHAR_LIMIT;
}

const isFingerprint = (value: string) => /^[0-9a-f]{64}$/.test(value);
const isNonNegativeInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const sectionDigest = (value: string) => digest(value).slice(0, 16);
const isSectionDigests = (value: unknown): value is Record<string, string> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.values(value as object).every((entry) => typeof entry === "string" && /^[0-9a-f]{16}$/.test(entry));

const isOpenings = (value: unknown): value is Record<string, [string, string]> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
  Object.values(value as object).every((entry) => Array.isArray(entry) && entry.length === 2 && entry.every((part) => typeof part === "string"));

const NATIVE_RULES_SEPARATOR = "\n\n";
const OPENING_CHARS = 100;

function opening(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length <= OPENING_CHARS) return trimmed;
  const cut = trimmed.slice(0, OPENING_CHARS);
  const space = cut.lastIndexOf(" ");
  return space > OPENING_CHARS / 2 ? cut.slice(0, space) : cut;
}

function sectionOpenings(
  instructions: string,
  layout: SyncCodexInstructionsOptions["layout"],
  previous: CodexInstructionReceipt | null,
  keep: Array<Record<string, string> | undefined>,
): Record<string, [string, string]> | undefined {
  if (!layout) return undefined;
  const all: Record<string, [string, string]> = { ...previous?.openings };
  let offset = 0;
  for (const [id, length, label] of layout) {
    const text = instructions.slice(offset, offset + length);
    offset += length;
    if (text.trim() !== "") all[sectionDigest(text)] = [label ?? id, opening(text)];
  }
  const wanted = new Set(keep.flatMap((sections) => Object.values(sections ?? {})));
  const kept = Object.fromEntries(Object.entries(all).filter(([key]) => wanted.has(key)));
  return Object.keys(kept).length > 0 ? kept : undefined;
}

export function codexStableLayout(stable: string, layout: SyncCodexInstructionsOptions["layout"]): SyncCodexInstructionsOptions["layout"] {
  return layout && layout.reduce((total, [, length]) => total + length, 0) === stable.length ? layout : undefined;
}

function skillsContext(index: string) {
  const value = `Current Skills index (replaces all previous entries):\n${index}`;
  // Codex truncates each value independently. Prefer complete lines, even for multibyte text.
  const limit = 40_000;
  if (Buffer.byteLength(value) <= limit) return { skills: { kind: "application", value } };
  const bytes = Buffer.from(value);
  const entries: Record<string, { kind: "application"; value: string }> = {};
  for (let start = 0, n = 0; start < bytes.length; n++) {
    let end = Math.min(start + limit, bytes.length);
    if (end < bytes.length) {
      const newline = bytes.subarray(start, end).lastIndexOf(10);
      if (newline >= 0) end = start + newline + 1;
      else while ((bytes[end]! & 0xc0) === 0x80) end--;
    }
    entries[`skills_${String(n).padStart(4, "0")}`] = { kind: "application", value: bytes.toString("utf8", start, end) };
    start = end;
  }
  return entries;
}

/** Native compaction restores application context, not injected messages. Keep the launch block free
 * of stale skills. Older servers can silently ignore additionalContext, so key reuse on the index there. */
export function codexTurnInstructions(turn: SendTurnInput, userAgent: unknown) {
  const stable = typeof turn.systemStable === "string" && typeof turn.systemVolatile === "string" ? turn.systemStable : null;
  const layout = stable === null ? undefined : codexStableLayout(stable, turn.systemStableLayout);
  if (!turn.ephemeral || stable === null || !layout) return { stable, layout };
  const version = typeof userAgent === "string" && userAgent.match(/\/(\d+)\.(\d+)\.(\d+)/);
  const supported = version && (+version[1]! > 0 || +version[2]! > 177 || (+version[2]! === 177 && +version[3]! >= 4));
  let offset = 0;
  for (const [id, length] of layout) {
    if (id === "skills") {
      const index = stable.slice(offset, offset + length);
      if (!supported) return { stable, layout, legacySkills: digest(index) };
      return {
        stable: stable.slice(0, offset) + stable.slice(offset + length),
        layout: layout.filter(([key]) => key !== "skills"),
        additionalContext: skillsContext(index),
      };
    }
    offset += length;
  }
  return supported ? { stable, layout, additionalContext: { skills: { kind: "application", value: "The Skills index is empty. Disregard all previous entries." } } } : { stable, layout };
}

function sectionDigestsWithoutRoster(instructions: string, layout: SyncCodexInstructionsOptions["layout"], roster: string): Record<string, string> | undefined {
  if (!layout || layout.length === 0 || !layout.every(([, length]) => isNonNegativeInt(length))) return undefined;
  const sections: Record<string, string> = {};
  let offset = 0;
  for (const [id, length] of layout) {
    const text = instructions.slice(offset, offset + length);
    offset += length;
    if (roster === "" || text !== roster) sections[id] = sectionDigest(text);
  }
  const nativeRules = instructions.slice(offset);
  if (offset > instructions.length || (nativeRules !== "" && !nativeRules.startsWith(NATIVE_RULES_SEPARATOR))) return undefined;
  if (nativeRules !== "") sections["native-rules"] = sectionDigest(nativeRules);
  return sections;
}

function changedSections(before: Record<string, string> | undefined, after: Record<string, string> | undefined): string[] {
  if (!before || !after) return ["unknown"];
  const ids = [...new Set([...Object.keys(after), ...Object.keys(before)])];
  const changed = ids.filter((id) => before[id] !== after[id]);
  if (changed.length > 0) return changed;
  return Object.keys(before).join("\n") !== Object.keys(after).join("\n") ? ["order"] : ["unknown"];
}

const EMPTY_SECTION = sectionDigest("");
const SECTIONS_PREFIX = "The following updates the developer instruction block supplied by OpenMausBot. Only the sections named below changed: "
  + "each one replaces or withdraws the earlier text it quotes, and every other part of the latest block, its native configured rules included, still applies. "
  + "Other Codex instructions and permissions still apply.";

function sectionsUpdate(
  instructions: string,
  layout: SyncCodexInstructionsOptions["layout"],
  roster: string,
  before: Record<string, string> | undefined,
  after: Record<string, string> | undefined,
  openings: Record<string, [string, string]> | undefined,
): string | undefined {
  if (!layout || !before || !after || before["native-rules"] !== after["native-rules"]) return undefined;
  const kept = (from: Record<string, string>, other: Record<string, string>) => Object.keys(from).filter((id) => id in other).join("\n");
  if (kept(before, after) !== kept(after, before)) return undefined;
  const parts: string[] = [];
  let skipped = false;
  let offset = 0;
  for (const [id, length, label] of layout) {
    const text = instructions.slice(offset, offset + length);
    offset += length;
    if (roster !== "" && text === roster) continue;
    if (before[id] === after[id]) { skipped ||= text.trim() !== ""; continue; }
    const earlier = before[id] !== undefined && before[id] !== EMPTY_SECTION ? openings?.[before[id]] : undefined;
    if (before[id] !== undefined && before[id] !== EMPTY_SECTION && !earlier) return undefined;
    const name = `"${label ?? earlier?.[0] ?? id}"`;
    if (text.trim() !== "") parts.push(earlier
      ? `## ${name} section: the earlier text that began "${earlier[1]}" is replaced and now reads:\n${text.trim()}`
      : `## ${name} section, new:\n${text.trim()}`);
    else if (earlier) parts.push(`## ${name} section is withdrawn: the earlier text that began "${earlier[1]}" no longer applies. Disregard it.`);
  }
  for (const id of Object.keys(before)) {
    if (id in after || id === "native-rules" || before[id] === EMPTY_SECTION) continue;
    const earlier = openings?.[before[id]];
    if (!earlier) return undefined;
    parts.push(`## "${earlier[0]}" section is withdrawn: the earlier text that began "${earlier[1]}" no longer applies. Disregard it.`);
  }
  return skipped && parts.length > 0 ? `${SECTIONS_PREFIX}\n\n${parts.join("\n\n")}` : undefined;
}

const receiptPath = (key: string, nativeThreadId: string) =>
  join(DATA_DIR, "codex-instructions", `${digest(JSON.stringify([key, nativeThreadId]))}.sha256`);

const compactionEpochs = new Map<string, number>();
const MAX_COMPACTION_EPOCHS = 2_000;

function bumpCompactionEpoch(path: string): void {
  const next = (compactionEpochs.get(path) ?? 0) + 1;
  compactionEpochs.delete(path);
  compactionEpochs.set(path, next);
  if (compactionEpochs.size > MAX_COMPACTION_EPOCHS) {
    compactionEpochs.delete(compactionEpochs.keys().next().value!);
  }
}

function parseReceipt(raw: string | undefined): CodexInstructionReceipt | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (isFingerprint(trimmed)) return { instructions: trimmed };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.instructions === "string" && isFingerprint(record.instructions)) {
        return {
          instructions: record.instructions,
          ...(typeof record.volatile === "string" && isFingerprint(record.volatile) ? { volatile: record.volatile } : {}),
          ...(typeof record.roster === "string" && isFingerprint(record.roster) ? { roster: record.roster } : {}),
          ...(typeof record.launchedInstructions === "string" && isFingerprint(record.launchedInstructions) ? { launchedInstructions: record.launchedInstructions } : {}),
          ...(typeof record.launchedRoster === "string" && isFingerprint(record.launchedRoster) ? { launchedRoster: record.launchedRoster } : {}),
          ...(isNonNegativeInt(record.launchedLength) ? { launchedLength: record.launchedLength } : {}),
          ...(isNonNegativeInt(record.injected) ? { injected: record.injected } : {}),
          ...(isSectionDigests(record.sections) ? { sections: record.sections } : {}),
          ...(isSectionDigests(record.launchedSections) ? { launchedSections: record.launchedSections } : {}),
          ...(isOpenings(record.openings) ? { openings: record.openings } : {}),
        };
      }
    }
  } catch {}
  return null;
}

function readReceipt(path: string): CodexInstructionReceipt | null {
  try {
    return parseReceipt(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

/** Preserve native configured rules when overriding Codex's developer slot. */
export function codexDeveloperInstructions(config: unknown, botInstructions: string, sandboxNote = ""): string {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Codex returned no effective configuration; cannot safely update bot instructions.");
  }
  const configured = (config as Record<string, unknown>).developer_instructions;
  if (configured != null && typeof configured !== "string") {
    throw new Error("Codex returned invalid developer instructions; cannot safely update bot instructions.");
  }
  // Native rules go last, keeping their precedence over the bot's.
  const trailing = [sandboxNote, configured].filter((part): part is string => Boolean(part)).join("\n\n");
  return trailing
    ? `${botInstructions || "No OpenMausBot bot-specific instructions remain."}${NATIVE_RULES_SEPARATOR}${trailing}`
    : botInstructions;
}

/** Codex compaction drops superseded developer blocks and summarizes user turns, keeping only the thread's configured
 * developerInstructions. Never throws: a receipt it can't rewrite is logged, and the turn goes on. */
export function noteCodexCompaction(key: string, nativeThreadId: string): void {
  const path = receiptPath(key, nativeThreadId);
  bumpCompactionEpoch(path);
  try {
    const previous = readReceipt(path);
    if (!previous) return;
    const launchedSections = previous.launchedInstructions !== undefined ? previous.launchedSections : previous.sections;
    const compacted: CodexInstructionReceipt = {
      instructions: previous.launchedInstructions ?? previous.instructions,
      ...(previous.launchedLength !== undefined ? { injected: previous.launchedLength } : {}),
      ...(previous.launchedRoster !== undefined ? { roster: previous.launchedRoster, launchedRoster: previous.launchedRoster } : {}),
      ...(previous.launchedInstructions !== undefined ? { launchedInstructions: previous.launchedInstructions } : {}),
      ...(previous.launchedLength !== undefined ? { launchedLength: previous.launchedLength } : {}),
      ...(launchedSections ? { sections: launchedSections } : {}),
      ...(previous.launchedInstructions !== undefined && launchedSections ? { launchedSections } : {}),
      ...(previous.openings ? { openings: previous.openings } : {}),
    };
    mkdirSync(join(DATA_DIR, "codex-instructions"), { recursive: true });
    writeFileAtomic(path, JSON.stringify(compacted), { mode: 0o600 });
  } catch (error) {
    console.error(`codex: could not update instruction receipt after compaction: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function syncCodexInstructions(
  key: string,
  nativeThreadId: string,
  instructions: string,
  volatile: string,
  resumed: boolean,
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  mentionTurn = false,
  canReset = true,
  options?: SyncCodexInstructionsOptions,
): Promise<SyncCodexInstructionsResult> {
  const directory = join(DATA_DIR, "codex-instructions");
  const path = receiptPath(key, nativeThreadId);
  const roster = options?.roster ?? "";
  const limit = options?.limit ?? CODEX_INJECTED_CHAR_LIMIT;
  const configUpdated = options?.configUpdated ?? !resumed;
  const keyedInstructions = roster && instructions.includes(roster) ? instructions.replace(roster, "") : instructions;
  const fingerprint = digest(keyedInstructions);
  const fullFingerprint = digest(instructions);
  const rosterFingerprint = digest(roster);
  const volatileFingerprint = digest(volatile);
  const previous = readReceipt(path);
  // Without a count, the thread still carries the block it was launched with; assume one as long as this one.
  const injected = previous?.injected ?? previous?.launchedLength ?? (resumed ? instructions.length : 0);
  const sections = sectionDigestsWithoutRoster(instructions, options?.layout, roster);
  const hadVolatile = typeof previous?.volatile === "string" && previous.volatile !== EMPTY_DIGEST;
  const hadRoster = typeof previous?.roster === "string" && previous.roster !== EMPTY_DIGEST;
  const legacyUnchanged = previous !== null && previous.roster === undefined && roster !== "" && previous.instructions === fullFingerprint;
  const instructionsChanged = resumed && previous?.instructions !== fingerprint && !legacyUnchanged;
  const sectionsOnly = instructionsChanged ? sectionsUpdate(instructions, options?.layout, roster, previous?.sections, sections, previous?.openings) : undefined;
  const fullBlock = "The following replaces the previous developer instruction block supplied by OpenMausBot, including its native configured rules and bot-specific instructions. Other Codex instructions and permissions still apply.\n\n"
    + (instructions || "No OpenMausBot bot-specific instructions remain.");
  const replacement = sectionsOnly !== undefined && sectionsOnly.length < fullBlock.length ? sectionsOnly : fullBlock;
  // A block alone over the cap still resets: the fresh session carries only the size the provider already took, while
  // updates on top of it would grow the thread without bound.
  const resetSession = canReset && instructionsChanged && injected + replacement.length > limit;
  const logUpdate = (instructions: CodexInstructionUpdate["instructions"]) => options?.log?.({
    instructions,
    changed: changedSections(previous?.sections, sections),
    length: replacement.length,
    injected,
    limit,
  });
  if (resetSession) {
    logUpdate("reset");
    // Superseded blocks stay in the thread until codex compacts, so another injection would only push the
    // provider's system prompt past its cap; the driver's fresh-session recovery is the only cleanup.
    return { deliverVolatile: false, hadVolatile, deliverRoster: false, hadRoster, commitVolatile: null, resetSession: "instruction-overflow" };
  }
  if (instructionsChanged) {
    // Codex 0.153.4 keeps the old initial developer message until compaction, so an update is appended
    // only on change. Its length is counted before sending, and the rules the thread carries are unknown until Codex
    // accepts: after a crash or lost reply the next turn sends the whole current block. Only a refusal restores both.
    mkdirSync(directory, { recursive: true });
    const { sections: _carried, ...rest } = previous ?? {};
    const pending: CodexInstructionReceipt = {
      ...rest,
      instructions: UNCONFIRMED_DIGEST,
      injected: injected + replacement.length,
      ...(previous ? { launchedInstructions: previous.launchedInstructions ?? previous.instructions } : {}),
      ...(previous && (previous.launchedInstructions !== undefined ? previous.launchedSections : previous.sections)
        ? { launchedSections: previous.launchedInstructions !== undefined ? previous.launchedSections : previous.sections } : {}),
    };
    writeFileAtomic(path, JSON.stringify(pending), { mode: 0o600 });
    try {
      await request("thread/inject_items", {
        threadId: nativeThreadId,
        items: [{
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: replacement }],
        }],
      });
    } catch (error) {
      if (error instanceof CodexRpcError) {
        if (previous) writeFileAtomic(path, JSON.stringify(previous), { mode: 0o600 });
        else rmSync(path, { force: true });
      }
      if (error instanceof Error && /method not found|unknown method|unknown variant `thread\/inject_items`/i.test(error.message)) {
        if (canReset) {
          logUpdate("reset");
          return { deliverVolatile: false, hadVolatile, deliverRoster: false, hadRoster, commitVolatile: null, resetSession: "instruction-unsupported" };
        }
        throw new Error(`This Codex version cannot update bot instructions in a resumed session. Update Codex and retry: ${error.message}`, { cause: error });
      }
      throw error;
    }
    logUpdate("inject");
  }
  const trackingRoster = roster !== "" || previous?.roster !== undefined || previous?.launchedRoster !== undefined;
  const rosterDeliveredInDeveloper = !resumed || (instructionsChanged && replacement === fullBlock) || legacyUnchanged;
  const deliverRoster = !rosterDeliveredInDeveloper && (
    previous?.roster !== undefined ? previous.roster !== rosterFingerprint : roster !== ""
  );
  const deliverVolatile = !resumed || previous?.volatile !== volatileFingerprint || mentionTurn;
  const launchedInstructions = configUpdated
    ? fingerprint
    : previous?.launchedInstructions ?? (previous ? (legacyUnchanged ? fingerprint : previous.instructions) : undefined);
  const launchedRoster = trackingRoster
    ? (configUpdated ? rosterFingerprint : previous?.launchedRoster ?? (legacyUnchanged ? rosterFingerprint : previous?.roster ?? EMPTY_DIGEST))
    : undefined;
  const launchedLength = configUpdated ? instructions.length : previous?.launchedLength;
  const launchedSections = configUpdated ? sections : previous?.launchedInstructions !== undefined ? previous.launchedSections : previous?.sections;
  const openings = sectionOpenings(instructions, options?.layout, previous, [sections, launchedSections]);
  const nextInjected = !resumed ? instructions.length : instructionsChanged ? injected + replacement.length : injected;
  const acknowledgedRoster = rosterDeliveredInDeveloper ? (trackingRoster ? rosterFingerprint : undefined) : previous?.roster;
  // A fresh thread carries its block through thread/start instead of inject_items, so it counts toward the same total.
  const acknowledged: CodexInstructionReceipt = {
    instructions: fingerprint,
    injected: nextInjected,
    ...(acknowledgedRoster !== undefined ? { roster: acknowledgedRoster } : {}),
    ...(launchedInstructions !== undefined && launchedInstructions !== fingerprint ? { launchedInstructions } : {}),
    ...(launchedRoster !== undefined ? { launchedRoster } : {}),
    ...(launchedLength !== undefined ? { launchedLength } : {}),
    ...(sections ? { sections } : {}),
    ...(launchedSections && launchedInstructions !== undefined && launchedInstructions !== fingerprint ? { launchedSections } : {}),
    ...(openings ? { openings } : {}),
  };
  const launchedChanged =
    (launchedInstructions !== undefined && launchedInstructions !== fingerprint ? launchedInstructions : undefined) !== previous?.launchedInstructions ||
    launchedRoster !== previous?.launchedRoster ||
    launchedLength !== previous?.launchedLength;
  if (!resumed || instructionsChanged || legacyUnchanged || launchedChanged) {
    // Pending in-turn volatile and roster digests stay uncommitted until turn/start accepts, so a rejected turn redelivers.
    const persisted: CodexInstructionReceipt = {
      ...acknowledged,
      ...(resumed && !instructionsChanged && previous?.volatile !== undefined ? { volatile: previous.volatile } : {}),
    };
    mkdirSync(directory, { recursive: true });
    writeFileAtomic(path, JSON.stringify(persisted), { mode: 0o600 });
  }
  const finalRoster = trackingRoster ? rosterFingerprint : undefined;
  const needsCommit =
    !resumed ||
    instructionsChanged ||
    legacyUnchanged ||
    previous?.volatile !== volatileFingerprint ||
    finalRoster !== previous?.roster;
  const compactionEpoch = compactionEpochs.get(path) ?? 0;
  const commitVolatile = !needsCommit
    ? null
    : () => {
        if ((compactionEpochs.get(path) ?? 0) !== compactionEpoch) return;
        const committed: CodexInstructionReceipt = {
          ...acknowledged,
          volatile: volatileFingerprint,
          ...(finalRoster !== undefined ? { roster: finalRoster } : {}),
        };
        mkdirSync(directory, { recursive: true });
        writeFileAtomic(path, JSON.stringify(committed), { mode: 0o600 });
      };
  return { deliverVolatile, hadVolatile, deliverRoster, hadRoster, commitVolatile, resetSession: false };
}
