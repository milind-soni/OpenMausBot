import { createHash } from "node:crypto";
import type { JobFact } from "../../shared/workflows.ts";
import { layerId, memberAudience, roomAudience } from "../audience.ts";
import type { TeamMemorySaves } from "../host/team-memory-saves.ts";
import { alwaysCore, isExpired, isRetired, lastChanged, parseMemoryEntries } from "../memory-entries.ts";
import { replaceManagedNote } from "../memory-forget.ts";
import { MEMORY_INDEX, memoryOverview, readMemoryDoc, threadNotesPath } from "../memory-store.ts";
import { sectionMemoryKey } from "../section-context.ts";
import { TEAM_MEMORY_DETAIL_MAX, type TeamMemory } from "../team-memory.ts";
import { memorySeedLines, memoryDate } from "../workspace.ts";
import type { LessonSkill } from "./lessons.ts";
import { WorkflowError, type WorkflowScope } from "./store.ts";

export interface MemoryAccess {
  title: string;
  botId: string;
  section: string;
  conversation?: string;
  mayEditRoomNotes?: boolean;
  mayResolve?: boolean;
  mayManage?: boolean;
  roomRecall?: boolean;
  resolverActive?(actor: string, department: boolean): boolean;
  team: boolean;
  admin: boolean;
  enabled: boolean;
  teamMemory: TeamMemory;
  saves: TeamMemorySaves;
  skills?(): readonly LessonSkill[];
  guard(write: () => void): void | Promise<void>;
}

export type Fact = {
  fact: JobFact;
  always: boolean;
  key?: string;
  expiresAt?: number;
  sourceEligible?: boolean;
  change?(text?: string): void;
};

const digest = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

export function stale(): never {
  throw new WorkflowError(409, "Memory changed. Refresh and try again.");
}

function* notes(layer: string, editable: boolean, conversation?: string, expired = false): Generator<Fact> {
  const today = memoryDate();
  const files = conversation ? [threadNotesPath(conversation)] : [MEMORY_INDEX, ...memoryOverview(layer).topics.map(file => file.path)];
  for (const document of files) {
    const doc = readMemoryDoc(layer, document);
    if (!doc.text) continue;
    const firstNote = document === MEMORY_INDEX ? memorySeedLines(doc.text) : 0;
    const lines = doc.text.split("\n");
    const entries = new Map(parseMemoryEntries(doc.text).map(entry => [entry.line,entry]));
    let header = lines[0]?.trim() === "---";
    for (let index = firstNote; index < lines.length;) {
      const start = index;
      const entry = entries.get(start);
      index = entry?.end ?? start + 1;
      if (header) {
        if (start && lines[start].trim() === "---") header = false;
        continue;
      }
      if (entry && (entry.struck || (!expired && isExpired(entry,today)) || isRetired(entry))) continue;
      const raw = lines[start];
      const prefix = entry?.prefix ?? /^\s*(?:(?:[-*•]|\d+[.)])\s+)?/.exec(raw)![0];
      const text = entry ? [entry.body, ...lines.slice(start+1,index)].join("\n").trim() : raw.slice(prefix.length).trim();
      if (!text || (!entry && /^(?:#|~~|```)/.test(text))) continue;
      const end = index;
      const at = entry ? Date.parse(lastChanged(entry)) : undefined;
      const id = "note-" + digest(layer, document, start);
      const canCorrect = editable && end === start+1;
      yield { ...(entry?.until && {expiresAt:Date.parse(entry.until)+86_400_000}), always: !!conversation || document === MEMORY_INDEX || alwaysCore(text),
        fact: { id, kind:"note", ...(!conversation && {document}), revision:doc.hash, text, canCorrect, canForget:editable,
          ...(at !== undefined && Number.isFinite(at) && {at}) },
        change(replacement) {
          const suffix = entry?.until ? " · until " + entry.until : "";
          replaceManagedNote(layer, doc, start, end, replacement === undefined ? undefined : prefix + replacement + suffix);
        },
      };
    }
  }
}

export function* optionalFacts(memory: MemoryAccess, scope: WorkflowScope, editable: boolean, expired = false): Generator<Fact> {
  if (!memory.enabled) return;
  const { team, botId, admin, saves, teamMemory, section } = memory;
  if (scope.audience.kind === "private" && scope.audience.personKey === scope.actor && (team || admin)) {
    if (admin && memory.conversation) yield* notes(botId,editable,memory.conversation,expired);
    yield* notes(team ? layerId(botId, memberAudience(scope.actor)) : botId, editable,undefined,expired);
  } else if (team && scope.audience.kind === "room") {
    yield* notes(layerId(botId,roomAudience(scope.audience.groupId)),editable && memory.mayEditRoomNotes === true,undefined,expired);
  }
  if (team && !memory.roomRecall) {
    const viewer = { person:scope.actor, admin };
    for (const save of saves.list(botId, viewer)) {
      yield { always:true,sourceEligible:scope.audience.kind!=="room",
        fact:{ id:"save-"+save.id, kind:"team-save", revision:digest(botId,save.id,save.line),
          text:save.line, at:save.at, canCorrect:false, canForget:editable },
        change() {
          if (saves.remove(botId,save.id,viewer) !== "removed") stale();
        },
      };
    }
  }
  // The department memory endpoint is admin-only. Bot access by itself must not disclose its entries.
  if (!admin && !(memory.roomRecall && scope.audience.kind==="room")) return;
  const loaded=scope.audience.kind==="room" ? new Set(teamMemory.promptSelection(section).loadedIds) : undefined;
  const sectionKey = sectionMemoryKey(section);
  for (const entry of teamMemory.list(section)) {
    if (entry.status !== "accepted" || !entry.revision || (!admin && !loaded?.has(entry.id))) continue;
    const { id, name, detail, updatedAt:at, revision } = entry;
    yield { always:true,key:entry.key,sourceEligible:!loaded || loaded.has(entry.id),
      fact:{ id:"department-"+digest(sectionKey,id), kind:"department", section, document:name,
        revision, text:detail, at, canCorrect:editable, canForget:editable },
      change(text) {
        if (text && text.length > TEAM_MEMORY_DETAIL_MAX) throw new WorkflowError(422,"Memory is too long.");
        const written = text === undefined ? teamMemory.remove(section,id,revision) :
          teamMemory.update(section,id,{detail:text},revision);
        if (!written) stale();
      },
    };
  }
}
