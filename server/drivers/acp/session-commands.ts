import type { SessionSlashCommand } from "../../../shared/runtime-events.ts";
import { advertisedCommands } from "./steer.ts";

const MAX_COMMANDS = 256;
const MAX_NAME_LEN = 128;
const MAX_DESCRIPTION_LEN = 512;
const MAX_HINT_LEN = 256;

function hasControlOrWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(text);
}

function cleanText(text: string, maxLen: number): string {
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const ch = text[i]!;
    if (code <= 0x20 || code === 0x7f || /\s/.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (out.length >= maxLen) break;
      out += " ";
      pendingSpace = false;
    }
    if (out.length >= maxLen) break;
    out += ch;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeHint(rawInput: unknown): { hint: string } | undefined {
  if (!isRecord(rawInput)) return undefined;
  // ACP v1 sends `{ hint }`; ACP v2 sends `{ type: "text", hint }`.
  if (rawInput.type !== undefined && rawInput.type !== "text") return undefined;
  if (typeof rawInput.hint !== "string") return undefined;
  const hint = cleanText(rawInput.hint, MAX_HINT_LEN);
  return hint ? { hint } : undefined;
}

export function parseAvailableCommandsUpdate(update: unknown): SessionSlashCommand[] | null {
  if (!isRecord(update) || update.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) {
    return null;
  }
  return normalizeSlashCommands(update.availableCommands);
}

/** An engine's advertised commands as the chat lists them: named without the leading `/`, one per name whatever its
 * case, with a short one-line description. */
export function normalizeSlashCommands(items: readonly unknown[]): SessionSlashCommand[] {
  const seen = new Set<string>();
  const result: SessionSlashCommand[] = [];
  for (const item of items) {
    if (result.length >= MAX_COMMANDS) break;
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const stripped = item.name.startsWith("/") ? item.name.slice(1) : item.name;
    if (
      !stripped ||
      stripped.length > MAX_NAME_LEN ||
      stripped.startsWith("/") ||
      stripped.startsWith("$") ||
      hasControlOrWhitespace(stripped)
    ) continue;
    const key = stripped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = typeof item.description === "string" ? cleanText(item.description, MAX_DESCRIPTION_LEN) : "";
    const input = normalizeHint(item.input);
    result.push(input ? { name: stripped, description, input } : { name: stripped, description });
  }
  return result;
}

export function sameSessionCommands(
  a: readonly SessionSlashCommand[] | undefined,
  b: readonly SessionSlashCommand[],
): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.name !== right.name || left.description !== right.description || left.input?.hint !== right.input?.hint) {
      return false;
    }
  }
  return true;
}

export interface AcpCommandSessionState {
  sessionId: string | null;
  commands?: ReadonlySet<string>;
  availableCommands?: readonly SessionSlashCommand[];
}

export function receiveAvailableCommands(
  session: AcpCommandSessionState,
  updateSessionId: unknown,
  update: unknown,
  emit: (commands: SessionSlashCommand[]) => void,
): boolean {
  const advertised = advertisedCommands(update);
  const parsed = advertised === null ? null : parseAvailableCommandsUpdate(update);
  if (advertised === null || parsed === null) return false;
  if (typeof updateSessionId === "string" && updateSessionId && session.sessionId && updateSessionId !== session.sessionId) {
    return false;
  }
  session.commands = advertised;
  if (sameSessionCommands(session.availableCommands, parsed)) return true;
  session.availableCommands = parsed;
  emit(parsed);
  return true;
}

export interface AcpSessionCommandsTracker {
  receive(
    threadId: string,
    session: AcpCommandSessionState,
    updateSessionId: unknown,
    update: unknown,
    turnId?: string,
  ): boolean;
  clear(threadId: string, turnId?: string, options?: { force?: boolean; session?: AcpCommandSessionState }): void;
}

export function createAcpSessionCommandsTracker(
  emit: (threadId: string, commands: SessionSlashCommand[], turnId?: string) => void,
): AcpSessionCommandsTracker {
  const advertisedThreads = new Set<string>();
  return {
    receive(threadId, session, updateSessionId, update, turnId) {
      return receiveAvailableCommands(session, updateSessionId, update, (commands) => {
        if (commands.length > 0) advertisedThreads.add(threadId);
        else advertisedThreads.delete(threadId);
        emit(threadId, commands, turnId);
      });
    },
    clear(threadId, turnId, { force = false, session } = {}) {
      if (session) {
        session.availableCommands = undefined;
        session.commands = undefined;
      }
      if (!force && !advertisedThreads.has(threadId)) return;
      advertisedThreads.delete(threadId);
      emit(threadId, [], turnId);
    },
  };
}
