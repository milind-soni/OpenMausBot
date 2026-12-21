import { readFileSync, rmSync } from "node:fs";

import { writeFileAtomic } from "../atomic.ts";
import type { HandedState } from "../delta-context.ts";

export const ROOM_SESSIONS_FILE = "room-sessions.json";

export interface StoredRoomSession {
  instanceId: string;
  driverKind: string;
  handed: HandedState;
  texts: ReadonlyMap<string, string>;
  settledAt: number;
}

export type StoredRoomSessions = ReadonlyMap<string, ReadonlyMap<string, StoredRoomSession>>;

export interface RoomSessionStore {
  read(): StoredRoomSessions;
  write(sessions: StoredRoomSessions): void;
  clear(): void;
}

type JsonRecord = Record<string, unknown>;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const optionalString = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
const nullableString = (value: unknown): string | null | undefined =>
  value === undefined || value === null ? value : optionalString(value);

function parseHanded(value: unknown): HandedState | undefined {
  if (!isRecord(value) || typeof value.session !== "string" || !value.session) return undefined;
  if (!Array.isArray(value.ids) || !value.ids.every((id) => typeof id === "string")) return undefined;
  const omitted = value.omitted === undefined ? undefined : optionalString(value.omitted);
  const through = value.through === undefined ? undefined : optionalString(value.through);
  const config = value.config === undefined ? undefined : optionalString(value.config);
  const effort = nullableString(value.effort);
  const model = nullableString(value.model);
  if (value.omitted !== undefined && omitted === undefined) return undefined;
  if (value.through !== undefined && through === undefined) return undefined;
  if (value.config !== undefined && config === undefined) return undefined;
  if (value.effort !== undefined && value.effort !== null && effort === undefined) return undefined;
  if (value.model !== undefined && value.model !== null && model === undefined) return undefined;
  return {
    session: value.session,
    ids: [...value.ids],
    ...(config === undefined ? {} : { config }),
    ...(omitted === undefined ? {} : { omitted }),
    ...(through === undefined ? {} : { through }),
    ...(effort === undefined ? {} : { effort }),
    ...(model === undefined ? {} : { model }),
  };
}

function parseTexts(value: unknown): Map<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const texts = new Map<string, string>();
  for (const [id, hash] of Object.entries(value)) {
    if (RESERVED.has(id) || typeof hash !== "string") return undefined;
    texts.set(id, hash);
  }
  return texts;
}

function parseMember(value: unknown): StoredRoomSession | undefined {
  if (!isRecord(value)) return undefined;
  const instanceId = optionalString(value.instanceId);
  const driverKind = optionalString(value.driverKind);
  const settledAt = typeof value.settledAt === "number" && Number.isFinite(value.settledAt) ? value.settledAt : undefined;
  const handed = parseHanded(value.handed);
  const texts = parseTexts(value.texts);
  if (!instanceId || !driverKind || settledAt === undefined || !handed || !texts) return undefined;
  return { instanceId, driverKind, handed, texts, settledAt };
}

function parseSessions(text: string): StoredRoomSessions {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.threads)) return new Map();
  const sessions = new Map<string, Map<string, StoredRoomSession>>();
  for (const [threadId, rawMembers] of Object.entries(parsed.threads)) {
    if (RESERVED.has(threadId) || !isRecord(rawMembers)) continue;
    const parsedMembers = Object.entries(rawMembers)
      .filter(([botId]) => !RESERVED.has(botId))
      .flatMap(([botId, rawMember]) => {
        const member = parseMember(rawMember);
        return member ? [[botId, member] as const] : [];
      });
    const counts = new Map<string, number>();
    for (const [, member] of parsedMembers) counts.set(member.handed.session!, (counts.get(member.handed.session!) ?? 0) + 1);
    const members = new Map(parsedMembers.filter(([, member]) => (counts.get(member.handed.session!) ?? 0) === 1));
    if (members.size) sessions.set(threadId, members);
  }
  return sessions;
}

function serialize(sessions: StoredRoomSessions): string {
  const threads: Record<string, Record<string, unknown>> = Object.create(null);
  for (const threadId of [...sessions.keys()].sort()) {
    const members: Record<string, unknown> = Object.create(null);
    for (const botId of [...sessions.get(threadId)!.keys()].sort()) {
      const member = sessions.get(threadId)!.get(botId)!;
      members[botId] = {
        instanceId: member.instanceId,
        driverKind: member.driverKind,
        handed: member.handed,
        texts: Object.fromEntries([...member.texts].sort(([a], [b]) => a.localeCompare(b))),
        settledAt: member.settledAt,
      };
    }
    threads[threadId] = members;
  }
  return `${JSON.stringify({ version: 1, threads })}\n`;
}

export function createRoomSessionStore(file: string): RoomSessionStore {
  let last: string | undefined;
  return {
    read() {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
        throw error;
      }
      const sessions = parseSessions(text);
      last = text;
      return sessions;
    },
    write(sessions) {
      const text = serialize(sessions);
      if (text === last) return;
      writeFileAtomic(file, text, { mode: 0o600 });
      last = text;
    },
    clear() {
      rmSync(file, { force: true });
      last = undefined;
    },
  };
}
