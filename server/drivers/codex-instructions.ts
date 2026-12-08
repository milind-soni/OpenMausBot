// Codex owns history; this receipt only remembers which bot rules and which
// volatile context digest the native thread last carried.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { CodexApprovalParams } from "./codex-approval-config.ts";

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

export interface CodexInstructionReceipt {
  instructions: string;
  volatile?: string;
  roster?: string;
  launchedInstructions?: string;
  launchedRoster?: string;
  launchedLength?: number;
  /** Characters of OpenMausBot developer blocks this native thread's history carries. */
  injected?: number;
}

export interface SyncCodexInstructionsOptions {
  /** The team roster section inside `instructions`; changes ride as an in-turn note instead of a full developer block. */
  roster?: string;
  /** True when this turn passed `developerInstructions` to `thread/start` or `thread/resume` (updating what survives compaction). */
  configUpdated?: boolean;
}

export interface SyncCodexInstructionsResult {
  deliverVolatile: boolean;
  hadVolatile: boolean;
  deliverRoster: boolean;
  hadRoster: boolean;
  commitVolatile: (() => void) | null;
  resetSession: boolean;
}

// Providers merge developer content into one system prompt with a hard character cap (GLM rejects above 100,000); 85,000 leaves room for Codex's own developer blocks.
export const CODEX_INJECTED_CHAR_LIMIT = 85_000;

const isFingerprint = (value: string) => /^[0-9a-f]{64}$/.test(value);
const isNonNegativeInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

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
    ? `${botInstructions || "No OpenMausBot bot-specific instructions remain."}\n\n${trailing}`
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
    const compacted: CodexInstructionReceipt = {
      instructions: previous.launchedInstructions ?? previous.instructions,
      injected: previous.launchedLength ?? 0,
      ...(previous.launchedRoster !== undefined ? { roster: previous.launchedRoster, launchedRoster: previous.launchedRoster } : {}),
      ...(previous.launchedInstructions !== undefined ? { launchedInstructions: previous.launchedInstructions } : {}),
      ...(previous.launchedLength !== undefined ? { launchedLength: previous.launchedLength } : {}),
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
  const configUpdated = options?.configUpdated ?? !resumed;
  const keyedInstructions = roster && instructions.includes(roster) ? instructions.replace(roster, "") : instructions;
  const fingerprint = digest(keyedInstructions);
  const fullFingerprint = digest(instructions);
  const rosterFingerprint = digest(roster);
  const volatileFingerprint = digest(volatile);
  const previous = readReceipt(path);
  const injected = previous?.injected ?? 0;
  const hadVolatile = typeof previous?.volatile === "string" && previous.volatile !== EMPTY_DIGEST;
  const hadRoster = typeof previous?.roster === "string" && previous.roster !== EMPTY_DIGEST;
  const legacyUnchanged = previous !== null && previous.roster === undefined && roster !== "" && previous.instructions === fullFingerprint;
  const instructionsChanged = resumed && previous?.instructions !== fingerprint && !legacyUnchanged;
  const replacement = "The following replaces the previous developer instruction block supplied by OpenMausBot, including its native configured rules and bot-specific instructions. Other Codex instructions and permissions still apply.\n\n"
    + (instructions || "No OpenMausBot bot-specific instructions remain.");
  if (canReset && instructionsChanged && injected + replacement.length > CODEX_INJECTED_CHAR_LIMIT) {
    // Superseded blocks stay in the thread until codex compacts, so another injection would only push the
    // provider's system prompt past its cap; the driver's fresh-session recovery is the only cleanup. Only a changed
    // block is injected, so a thread whose first block alone is that long is not reset on every turn.
    return { deliverVolatile: false, hadVolatile, deliverRoster: false, hadRoster, commitVolatile: null, resetSession: true };
  }
  if (instructionsChanged) {
    // Codex 0.153.4 keeps the old initial developer message until compaction, so an update is appended
    // only on change. inject_items flushes history before acknowledging; only then is the receipt written.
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
      if (error instanceof Error && /method not found|unknown method|unknown variant `thread\/inject_items`/i.test(error.message)) {
        throw new Error(`This Codex version cannot update bot instructions in a resumed session. Update Codex and retry: ${error.message}`, { cause: error });
      }
      throw error;
    }
  }
  const trackingRoster = roster !== "" || previous?.roster !== undefined || previous?.launchedRoster !== undefined;
  const rosterDeliveredInDeveloper = !resumed || instructionsChanged || legacyUnchanged;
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
