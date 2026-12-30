// What only the one-time move carries, as main sends it over the move's owner session (cloud-send.mjs): automations,
// imported and library skills and the bot fields My Cloud sets by its own move route (server/cloud-send-kinds.ts), the
// bots' memory and the person's learned facts and teams (server/cloud-send-memory.ts), each conversation's own settings,
// and the bots' files (server/cloud-send-files.ts) once My Cloud has room for them.
import { AUTOMATION_KINDS, MOVE_BOT_PARTS, holdRow } from "./cloud-send-parts.mjs";
import { together } from "./cloud-send-together.mjs";
import { moveFit, growToFit } from "./cloud-space.mjs";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const sentence = (value) => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, 300) : null);
const SHA = /^[a-f0-9]{64}$/u;
const FILE_PATH = /^(?:workspaces\/[\w-]{1,128}|task-workspaces\/[\w-]{1,128}\/[\w-]{1,200})\/[^\0]{1,3800}$/u;
/** A part of a file, as My Cloud takes one (server/cloud-send-files.ts). */
const FILE_PART_BYTES = 8 * 1024 * 1024;
/** How many names beside a file there one file tries. */
const NAMES_BESIDE = 50;
const SETTINGS_BATCH = 500;
/** How long My Cloud may take to list a bot's files: longer the more bytes it may have to hash. */
const LISTING_MS = 2 * 60_000;
const LISTING_MAX_MS = 30 * 60_000;
/** How long this computer's own server may take to list what it holds. */
const LOCAL_LISTING_MS = 10 * 60_000;
const ownerOf = (path) => /^(?:workspaces|task-workspaces)\/([\w-]{1,128})\//u.exec(path)?.[1];
const AUTOMATIONS = new Set(AUTOMATION_KINDS);
const ATTACHMENT_NAMES = 2000;

/** A routine changed both here and on My Cloud since it last went is still one routine: its runs are history My Cloud
 * adds by id, so this computer's always go, and its definition is the one changed last (`newer`), which sendKind settles
 * from both sides' records. */
export function mergeRoutines(rows) {
  for (const row of rows) {
    if (row.kind !== "routine" || !row.differs?.length) continue;
    if (row.differs.includes("def")) row.newer = true;
    row.parts = [...(row.parts ?? []), ...row.differs];
    row.state = "to-update";
    delete row.differs;
  }
}

/** The name a file arriving beside My Cloud's own different one takes: "notes (MacBook Air).md", and "notes (MacBook
 * Air 2).md" while that name is another file's. */
export function keptBoth(path, label, nth = 1) {
  const at = path.lastIndexOf("/");
  const folder = path.slice(0, at + 1), name = path.slice(at + 1);
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const computer = String(label ?? "").replace(/[^\p{L}\p{N} ._'-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "this computer";
  // A letter the cut would split goes whole: the name stays one fileArrived knows.
  const numbered = nth > 1 ? `${computer.slice(0, 59 - String(nth).length).replace(/[\ud800-\udbff]$/u, "").trimEnd()} ${nth}` : computer;
  return `${folder}${stem} (${numbered})${extension}`;
}

/** One spelling for every name one of the two disks takes for the same (`folds`, server/cloud-send-files.ts foldsNames),
 * or null when both tell every name apart, as a server too old to say counts. `loosely`: also for letters only some disks
 * take for one, "ß" and "ss" or "ﬁ" and "fi" (a Mac's does). That says the same bytes are there, and nothing else: a file
 * never takes the place of one with such a name, both are kept. */
export function foldFor(...sides) {
  const folds = (what) => sides.some((side) => side?.folds?.[what] === true);
  const letters = folds("case"), accents = folds("accents");
  // Letter by letter, and "ı" is not "i".
  const cased = (name) => name.replace(/[^ıß]/gu, (letter) => { const upper = letter.toUpperCase(); return upper.length === letter.length ? upper.toLowerCase() : letter; });
  const written = (name) => name.split("ı").map((part) => part.toUpperCase().toLowerCase()).join("ı");
  const spelled = accents ? (name) => name.normalize("NFC") : (name) => name;
  if (!letters) return accents ? spelled : null;
  return (path, loosely = false) => { const one = cased(spelled(path)); return spelled(loosely ? written(one) : one); };
}
/** `fold` for whether a file's bytes are there (foldFor `loosely`). */
export const loose = (fold) => fold && ((path) => fold(path, true));

/** Whether My Cloud holds this file of this computer's: the same bytes at its path or under its kept-both name, by one
 * spelling of either (`fold`). */
export function fileArrived(file, there, fold = null) {
  if (there.get(file.path)?.sha256 === file.sha256) return true;
  const same = fold ?? ((path) => path);
  const at = file.path.lastIndexOf("/");
  const name = file.path.slice(at + 1), dot = name.lastIndexOf(".");
  const prefix = same(`${file.path.slice(0, at + 1)}${dot > 0 ? name.slice(0, dot) : name} (`);
  const suffix = same(`)${dot > 0 ? name.slice(dot) : ""}`);
  for (const [spelled, held] of there) {
    if (held.sha256 !== file.sha256) continue;
    const path = same(spelled);
    if (fold && path === same(file.path)) return true;
    if (!path.startsWith(prefix) || !path.endsWith(suffix)) continue;
    const computer = path.slice(prefix.length, -suffix.length);
    // keptBoth trims before truncating, so a 60-character label can end with a space. Restore a continuation so
    // validating an already generated name preserves that boundary space without accepting other noncanonical names.
    // A Unicode letter split at that boundary becomes U+FFFD in the upload URL; validate its prefix with a normal ending.
    const label = computer.length === 60 && computer.endsWith("\ufffd") ? `${computer.slice(0, -1)}x` : computer;
    if (same(keptBoth(file.path, label.length === 60 ? `${label}x` : label)) === `${prefix}${label}${suffix}`) return true;
  }
  return false;
}

/** Whether what a bot kept at this path, in the place it is coming back to, is older than the file that arrives (`came`: what
 * a move last put there, server/move-files-came.ts): the bot left with that very file, or it is untouched since a move put
 * it there, or the bot brings it along beside its own. Anything else may be the person's own work since, or is from
 * before that was written down: nobody can say, so both are kept. A date never says it: a file can be given any. */
const outgrown = (file, held, here, fold) => file.came === held.sha256 || held.came === held.sha256 || fileArrived(held, here, fold);

/** Each file a move sends, and how: a new path, one in place of what the move put there and nobody changed since
 * (`replace`, with the hash it takes the place of), or kept beside My Cloud's own different file (`kept`). `returning`: the
 * bots coming back there, whose own older file is set aside for the one that arrives (server/cloud-send-files.ts). `fold`: a file one of the two places
 * knows under another spelling of the same name is that file, and keeps the name it has there. */
export function planFiles(here, there, sent, label, returning = new Set(), fold = null) {
  const mine = new Map(here.map((file) => [file.path, file]));
  const spellings = fold ? Map.groupBy(here, (file) => fold(file.path)) : null;
  const spelled = fold ? Map.groupBy([...there.values()].filter((held) => !mine.has(held.path)), (held) => fold(held.path)) : null;
  /** What My Cloud has at this path: under another spelling, only when one file here and one there have that name. */
  const heldAt = (path) => { const others = there.has(path) ? null : spelled?.get(fold(path)); return others?.length === 1 && spellings.get(fold(path)).length === 1 ? others[0] : there.get(path); };
  // Two files here whose names only some disks take for one both go; the disk there says whether it holds both.
  const sameBytes = loose(fold), alike = sameBytes ? Map.groupBy(here, (file) => sameBytes(file.path)) : null;
  const arrived = (file) => fileArrived(file, there, alike?.get(sameBytes(file.path)).length === 1 ? sameBytes : fold);
  const taken = new Set(mine.keys());
  /** A name beside that is no other file's, or that holds what an earlier pass put beside for this one. */
  const beside = (file) => {
    for (let nth = 1; ; nth++) {
      const to = keptBoth(file.path, label, nth), held = there.get(to);
      if (taken.has(to) || (held && sent[to] !== held.sha256)) continue;
      taken.add(to);
      return { ...file, to, ...(held ? { mode: "replace", expect: held.sha256 } : { mode: "new" }), kept: true };
    }
  };
  const plan = [];
  for (const file of here) {
    if (arrived(file)) continue;
    const held = heldAt(file.path);
    if (!held) plan.push({ ...file, to: file.path, mode: "new" });
    else if (sent[held.path] === held.sha256 || (returning.has(ownerOf(file.path)) && outgrown(file, held, mine, fold))) plan.push({ ...file, to: held.path, mode: "replace", expect: held.sha256 });
    else plan.push(beside(file));
  }
  return plan;
}

const parseFiles = (value) => list(value?.files).filter((file) => record(file) && typeof file.path === "string" && FILE_PATH.test(file.path)
  && Number.isSafeInteger(file.size) && file.size >= 0 && typeof file.sha256 === "string" && SHA.test(file.sha256));

/**
 * @param {{
 *   localJson(route: string): Promise<any>,
 *   localBytes(route: string): Promise<Uint8Array | null>,
 *   localSend(method: string, route: string): Promise<{ ok: boolean, status: number }>,
 *   entry(origin: string): { files: Record<string, string>, on: Record<string, boolean>, brought?: Record<string, true> },
 *   persist(): void,
 *   progress(value: { done: number, total: number } | null): void,
 *   space?: { disk(): unknown, grow(sizeGb: number): Promise<unknown> },
 *   refusal(answer: { status: number, body: any }, fallback: string): string,
 *   scoped?(route: string): string,
 * }} deps `scoped`: a route as a move of one bot asks it of either side.
 */
export function createMoveKinds({ localJson, localBytes, localSend, entry, persist, progress, space, refusal, scoped = (route) => route }) {
  const failed = (ctx, key, kind, label, error, final = false) => ctx.result.failed.push({ key, kind, label, error: sentence(error) ?? "It did not move.", ...(final ? { final: true } : {}) });

  /** The definition a routine goes with in the person's own move: this computer's when only it changed it or it changed it
   * last, or else My Cloud's own, sent back with this computer's runs so they arrive without undoing what changed there.
   * Which side changed last comes from each side's record (`changedAt`); one that can't say keeps My Cloud's. */
  async function routineDefinition(ctx, row, held) {
    const here = ctx.localItems.get(row.key)?.parts.def, there = ctx.cloudItems.get(row.key)?.parts.def;
    if (!there || there === here || (row.parts?.includes("def") && !row.newer)) return held.record;
    const theirs = await ctx.session.call("GET", `/api/cloud-send/kind?key=${encodeURIComponent(row.key)}`);
    if (!theirs.ok || !record(theirs.body?.record)) throw new Error(refusal(theirs, "My Cloud's copy of this routine could not be read, so it was left as it is."));
    const changed = (side) => (Number.isSafeInteger(side?.changedAt) ? side.changedAt : null);
    const mine = changed(held), cloud = changed(theirs.body);
    return row.newer && mine !== null && cloud !== null && mine > cloud ? held.record : theirs.body.record;
  }

  /** One item only a move carries, as this computer holds it; an automation's switch here is kept (`on`) for the switch
   * that turns on there what was on here; an app event this computer then lets go of, so only My Cloud collects it. A
   * copy (`ctx.copy`) lets go of nothing: this computer goes on collecting its app events.
   *
   * My Cloud takes an item under its id whether or not it holds one, and its summary leaves out some it holds (an
   * automation of a bot it does not list, a skill it cannot read). So a copy sends something it takes for new only once
   * My Cloud says it holds none (`absent`: an older Cloud is asked first); one it holds is My Cloud's own, left and named
   * (false). */
  async function sendKind(ctx, row) {
    const held = await localJson(`/api/cloud-send/kind?key=${encodeURIComponent(row.key)}`);
    if (!record(held) || !("record" in held)) throw Object.assign(new Error("It could not be read on this computer."), { code: "local" });
    const absent = ctx.copy && row.state === "only-here";
    // Held after the copy's notes were taken (an automation goes last): named here.
    const theirs = (parts) => { holdRow(row, entry(ctx.origin), parts); persist(); if (ctx.noted) ctx.result.notes.push({ kind: "theirs", item: row.label }); return false; };
    if (absent) {
      const there = await ctx.session.call("GET", `/api/cloud-send/kind?key=${encodeURIComponent(row.key)}`);
      if (there.ok && record(there.body) && "record" in there.body) return theirs(Object.keys(ctx.localItems.get(row.key)?.parts ?? {}));
      if (there.status !== 404) throw new Error(refusal(there, "My Cloud did not say whether it has this already."));
    }
    const sent = row.kind === "routine" && ctx.ownMove ? await routineDefinition(ctx, row, held) : held.record;
    // My Cloud's own definition, sent back to it: nothing of this computer's was written there (cloud-send.mjs remember).
    if (sent !== held.record) (ctx.theirsBack ??= new Set()).add(row.key);
    // A v1 receiver silently drops the cap. Usage travels with local history even if Cloud owns the definition.
    const policy = row.kind === "routine" && (sent.maxAiRunsPerDay !== undefined || held.record.checkRunTimes?.length);
    const payload = row.kind === "routine" ? { ...sent, checkRunTimes: held.record.checkRunTimes } : sent;
    const answer = await ctx.session.call("PUT", "/api/cloud-send/kind", { v: policy ? 2 : 1, key: row.key, dataDir: held.dataDir, record: payload, ...(Array.isArray(held.runs) ? { runs: held.runs } : {}), ...(absent ? { absent: true } : {}) });
    if (absent && answer.status === 409 && answer.body?.held === true) return theirs(Object.keys(ctx.localItems.get(row.key)?.parts ?? {}));
    if (!answer.ok) throw Object.assign(new Error(refusal(answer, "My Cloud could not take it.")), answer.status === 400 || answer.status === 403 || answer.body?.final === true ? { final: true } : {});
    if (policy && (answer.body?.v !== 2 || answer.body.ok !== true)) throw new Error("My Cloud did not confirm the daily AI limit.");
    // Only a move's switch step reads these: a copy switches nothing on, and leaves none for a later move to act on.
    if (AUTOMATIONS.has(row.kind) && record(held.record) && !ctx.copy) {
      entry(ctx.origin).on[row.key] = row.kind === "call" ? held.record.nextRunAt !== null && held.record.nextRunAt !== undefined : held.record.enabled === true;
      persist();
    }
    if (row.kind === "app-event" && !ctx.copy) {
      const released = await localSend("DELETE", `/api/cloud-send/kind?key=${encodeURIComponent(row.key)}`).catch(() => null);
      if (!released?.ok) throw new Error("My Cloud has this app event, but this computer could not stop collecting it yet. It tries again next time.");
    }
  }

  /** A bot's fields only a move carries, for these parts: one absent here is cleared there. A copy (`ctx.copy`) does not
   * send the Chief's fields: My Cloud acts only on the fields that are present (server/cloud-send-kinds.ts), so which
   * bot is its Chief, and what that Chief manages, stay as the person has them there. One case differs, and My Cloud
   * decides it (`first`, to a Cloud that says it knows the rule, `ctx.copyChief`): this computer's own MausBot arriving
   * for the first time takes the role from the bot My Cloud made for itself, when that bot is its Chief and nobody ever
   * used it, and nothing else of the person's was there before this copy (`owned`). An older Cloud is sent no Chief field at all. */
  async function sendBotFields(ctx, botId, parts, first = false) {
    if (!parts.some((part) => MOVE_BOT_PARTS[part] && !(ctx.copy && part === "chief"))) return {};
    const held = await localJson(`/api/cloud-send/kind?key=${encodeURIComponent(`bot:${botId}`)}`);
    const crown = ctx.copy && first && ctx.copyChief === true && record(held?.record) && Boolean(held.record.defaultBot);
    // Offered the role, the bot's MausBot mark goes beside the Chief's fields: My Cloud decides by it. Nothing else is added to what was planned.
    const names = [...new Set([...parts.filter((part) => !(ctx.copy && part === "chief")), ...(crown ? ["chief", "helper"] : [])])].flatMap((part) => MOVE_BOT_PARTS[part] ?? []);
    const fields = Object.fromEntries(names.map((name) => [name, record(held?.record) && held.record[name] !== undefined ? held.record[name] : null]));
    const answer = await ctx.session.call("PUT", "/api/cloud-send/kind", { v: 1, key: `bot:${botId}`, dataDir: held?.dataDir ?? "-", record: fields,
      ...(typeof held?.computer === "string" && held.computer ? { computer: held.computer } : {}), ...(record(held?.record) && held.record.defaultBot ? { sourceDefault: true } : {}),
      ...(ctx.copy ? { copy: true, ...(crown ? { first: true, bringing: Object.keys(entry(ctx.origin).brought ?? {}).map((key) => key.slice("bot:".length)), ...(ctx.owned ? { owned: true } : {}) } : {}) } : {}) });
    return answer.ok ? {} : Object.fromEntries(parts.filter((part) => MOVE_BOT_PARTS[part]).map((part) => [part, refusal(answer, "My Cloud refused this setting.")]));
  }

  /** Each bot's memory and journal, then what bots learned about the person and the teams' context and memory, merged
   * into My Cloud's: nothing is lost, nothing is doubled. */
  async function moveMemory(ctx, bots) {
    let merged = 0;
    for (const bot of bots) {
      try {
        const held = await localJson(`/api/cloud-send/memory?bot=${bot.id}`);
        const answer = await ctx.session.call("POST", "/api/cloud-send/memory", { v: 1, bot: bot.id, files: list(held?.files), journal: list(held?.journal) });
        if (!answer.ok) throw new Error(refusal(answer, "My Cloud could not keep this bot's memory."));
        merged += (answer.body?.files ?? 0) + (answer.body?.journal ?? 0);
        if (list(answer.body?.failed).length) failed(ctx, `memory:${bot.id}`, "memory", bot.name, "My Cloud could not keep some of this bot's memory notes: they are too long.", true);
      } catch (error) { failed(ctx, `memory:${bot.id}`, "memory", bot.name, error?.message); }
    }
    try {
      const shared = await localJson("/api/cloud-send/memory");
      const answer = await ctx.session.call("POST", "/api/cloud-send/memory", { v: 1, about: shared?.about ?? { learned: [], removed: [] }, teams: list(shared?.teams) });
      if (!answer.ok) throw new Error(refusal(answer, "My Cloud could not keep what your bots learned and your teams' notes."));
      merged += (answer.body?.about ?? 0) + (answer.body?.teams ?? 0);
      if (list(answer.body?.failed).length) failed(ctx, "memory:shared", "memory", "About me and teams", "My Cloud has no room for some of what your bots learned about you.", true);
    } catch (error) { failed(ctx, "memory:shared", "memory", "About me and teams", error?.message); }
    ctx.result.memory = merged;
  }

  /** Each conversation's own settings My Cloud's copy lacks: its model, approval, snooze and project; a room's time limit
   * and audience floor. A copy sends a setting to a conversation once (`settings`: the ones it sent or found there):
   * one cleared there afterwards reads as lacking, and stays cleared. */
  async function moveSettings(ctx) {
    const here = list((await localJson(scoped("/api/cloud-send/chats")))?.conversations);
    const answer = await ctx.session.call("GET", scoped("/api/cloud-send/chats"));
    if (!answer.ok) throw new Error(refusal(answer, "My Cloud did not list its conversations."));
    const there = new Map(list(answer.body?.conversations).filter(record).map((head) => [head.threadId, record(head.settings) ? head.settings : {}]));
    const seen = ctx.copy ? (entry(ctx.origin).settings ??= {}) : null;
    const lacking = here.filter((head) => record(head) && record(head.settings) && there.has(head.threadId)).map((head) => {
      const done = new Set(seen?.[head.threadId] ?? []);
      return { threadId: head.threadId, settings: Object.fromEntries(Object.entries(head.settings).filter(([key]) => !done.has(key))), all: Object.keys(head.settings) };
    }).filter((head) => Object.keys(head.settings).some((key) => there.get(head.threadId)[key] === undefined));
    let changed = 0;
    for (let i = 0; i < lacking.length; i += SETTINGS_BATCH) {
      const batch = lacking.slice(i, i + SETTINGS_BATCH);
      const sent = await ctx.session.call("POST", "/api/cloud-send/chats/settings", { v: 1, conversations: batch.map(({ threadId, settings }) => ({ threadId, settings })) });
      if (!sent.ok) throw new Error(refusal(sent, "My Cloud could not set its conversations as they were."));
      changed += Number.isSafeInteger(sent.body?.changed) ? sent.body.changed : 0;
      if (seen) { for (const head of batch) seen[head.threadId] = [...new Set([...(seen[head.threadId] ?? []), ...head.all])]; persist(); }
    }
    if (seen) {
      // What My Cloud already had of a conversation's settings is its own from now on, set or later cleared.
      for (const head of here) if (record(head) && record(head.settings) && there.has(head.threadId)) {
        const has = Object.keys(head.settings).filter((key) => there.get(head.threadId)[key] !== undefined && !(seen[head.threadId] ?? []).includes(key));
        if (has.length) seen[head.threadId] = [...(seen[head.threadId] ?? []), ...has];
      }
      persist();
    }
    return changed;
  }

  /** The attachments My Cloud lacks of those this computer's chats name, in bytes; each one's size is kept in
   * `ctx.attachmentSizes`. */
  async function missingAttachmentBytes(ctx) {
    const listed = list((await localJson(scoped("/api/cloud-send/chats?attachments=1"), { timeoutMs: LOCAL_LISTING_MS }))?.attachments).filter((item) => record(item) && typeof item.name === "string" && Number.isSafeInteger(item.size));
    ctx.attachmentSizes = new Map(listed.map((item) => [item.name, item.size]));
    let bytes = 0;
    for (let i = 0; i < listed.length; i += ATTACHMENT_NAMES) {
      const asked = listed.slice(i, i + ATTACHMENT_NAMES);
      const answer = await ctx.session.call("POST", "/api/cloud-send/chats/attachments", { names: asked.map((item) => item.name) });
      const missing = new Set(answer.ok ? list(answer.body?.missing) : []);
      for (const item of asked) if (missing.has(item.name)) bytes += item.size;
    }
    return bytes;
  }

  /** Room for `bytes` on My Cloud: true when it fits now or once its volume grew; why not otherwise. */
  async function makeRoom(session, bytes, measured) {
    const disk = (() => { try { return space?.disk() ?? null; } catch { return null; } })();
    const fit = moveFit({ localBytes: bytes, freeBytes: measured.freeBytes, volumeBytes: measured.volumeBytes, disk, copies: 1 });
    if (fit.fit === "now") return null;
    if (fit.fit === "never" || !space) return "My Cloud does not have enough space for this computer's files. Delete some there, or choose a bigger plan.";
    const grown = await growToFit(fit, { grow: (sizeGb) => space.grow(sizeGb), free: async () => {
      const answer = await session.call("GET", scoped("/api/cloud-send/files"));
      return answer.ok && Number.isSafeInteger(answer.body?.space?.freeBytes) ? answer.body.space.freeBytes : null;
    } });
    return grown === "grown" ? null : grown === "full" ? "My Cloud does not have enough space for this computer's files." : "My Cloud could not make room for this computer's files just now. It tries again next time.";
  }

  /** One file in parts, from where My Cloud's copy ends; on a conflict, once more beside My Cloud's own file, under the
   * first name that is free there and no other file's here (`names`). */
  async function sendFile(ctx, file, label, names) {
    let to = file.to, mode = file.mode, expect = file.expect, offset = 0, kept = Boolean(file.kept), nth = 0;
    for (let rounds = 0; rounds < 100_000; rounds++) {
      const length = Math.min(FILE_PART_BYTES, file.size - offset);
      const bytes = length > 0 ? await localBytes(`/api/cloud-send/files?path=${encodeURIComponent(file.path)}&offset=${offset}&length=${length}`) : new Uint8Array();
      if (!bytes || bytes.length !== length) throw new Error("This file could not be read on this computer.");
      const query = new URLSearchParams({ path: to, size: String(file.size), sha256: file.sha256, offset: String(offset), mode, ...(expect ? { expect } : {}) });
      const answer = await ctx.session.upload(`/api/cloud-send/files?${query}`, bytes, "application/octet-stream");
      if (answer.status === 201) return { to, kept };
      if (answer.ok && Number.isSafeInteger(answer.body?.received)) { offset = answer.body.received; continue; }
      if (answer.status === 409 && answer.body?.conflict === true && nth < NAMES_BESIDE) { do to = keptBoth(file.path, label, ++nth); while (names.has(to)); mode = "new"; expect = undefined; kept = true; continue; }
      if (answer.status === 409 && Number.isSafeInteger(answer.body?.received)) { offset = Math.min(answer.body.received, file.size); continue; }
      throw new Error(refusal(answer, "My Cloud could not take this file."));
    }
    throw new Error("My Cloud could not take this file.");
  }

  /** My Cloud's files of these bots, a bot at a time (one answer for every bot of a big workspace is more than a slow
   * Cloud hashes in time), each given as long as hashing that bot's files here could take there; and its free space. */
  async function cloudFiles(ctx, here, carried) {
    const bytes = new Map();
    for (const file of here) bytes.set(ownerOf(file.path), (bytes.get(ownerOf(file.path)) ?? 0) + file.size);
    const scopedRoute = scoped("/api/cloud-send/files");
    const asks = scopedRoute.includes("bot=") ? [[scopedRoute, here.reduce((sum, file) => sum + file.size, 0)]]
      : [...bytes].map(([bot, size]) => [`/api/cloud-send/files?bot=${bot}`, size]);
    if (!asks.length) asks.push([carried.size && !scopedRoute.includes("bot=") ? `/api/cloud-send/files?bot=${[...carried][0]}` : scopedRoute, 0]);
    const files = [], folds = {};
    let space = null, respells = true;
    for (const [route, size] of asks) {
      const listed = await ctx.session.call("GET", route, undefined, { timeoutMs: Math.min(LISTING_MAX_MS, LISTING_MS + Math.round(size / 20_000)) });
      if (!listed.ok) throw new Error(refusal(listed, "My Cloud did not list its files."));
      files.push(...parseFiles(listed.body));
      if (record(listed.body?.space)) space = listed.body.space;
      Object.assign(folds, listed.body?.folds);
      respells &&= listed.body?.respells === true;
    }
    return { there: new Map(files.map((file) => [file.path, file])), space, folds, respells };
  }

  /** The files of bots coming back (`returning`) that were renamed here only in case or accents since the bot was last there
   * (`was`), given that name there too: on a disk that tells the two apart a folder would be split between them. One that
   * can't be keeps its name; what the file holds is planned like any other's. */
  async function respell(ctx, here, there, sent, returning) {
    const renamed = here.filter((file) => typeof file.was === "string" && returning.has(ownerOf(file.path)) && !there.has(file.path) && there.has(file.was));
    await together(renamed, () => 0, async ({ path, was }) => {
      const held = there.get(was);
      const answer = await ctx.session.upload(`/api/cloud-send/files?${new URLSearchParams({ path, was, sha256: held.sha256 })}`, new Uint8Array(), "application/octet-stream");
      if (answer.status === 409 && answer.body?.respelled === false) return;
      // Not known to be done or not: planned by either name it could be stored under the wrong one.
      if (!answer.ok) throw new Error(refusal(answer, "My Cloud could not take this file."));
      there.delete(was);
      there.set(path, { ...held, path });
      if (sent[was]) { sent[path] = sent[was]; delete sent[was]; persist(); }
    });
  }

  /** The bots' files My Cloud lacks, once it has room for them and for the attachments still to go. */
  async function moveFiles(ctx, bots, label) {
    const carried = new Set(bots.map((bot) => bot.id));
    const own = await localJson(scoped("/api/cloud-send/files"), { timeoutMs: LOCAL_LISTING_MS });
    const here = parseFiles(own).filter((file) => carried.has(ownerOf(file.path)));
    const { there, space: measured, folds, respells } = await cloudFiles(ctx, here, carried);
    const kept = entry(ctx.origin);
    const returning = new Set(bots.filter((bot) => ctx.cloudItems?.get(`bot:${bot.id}`)?.returning).map((bot) => bot.id));
    if (respells) await respell(ctx, here, there, kept.files, returning);
    const plan = planFiles(here, there, kept.files, label, returning, foldFor(own, { folds }));
    ctx.result.files = { sent: 0, kept: 0 };
    const bytes = plan.reduce((sum, file) => sum + file.size, 0) + await missingAttachmentBytes(ctx);
    if (measured && bytes) {
      const short = await makeRoom(ctx.session, bytes, measured);
      if (short) return void failed(ctx, "files", "files", "Files", short);
    }
    progress(plan.length ? { done: 0, total: plan.length } : null);
    const names = new Set(here.map((file) => file.path));
    let done = 0;
    const sendOne = async (file) => {
      try {
        const stored = await sendFile(ctx, file, label, names);
        kept.files[stored.to] = file.sha256;
        ctx.result.files.sent++;
        if (stored.kept) ctx.result.files.kept++;
        persist();
      } catch (error) { failed(ctx, `file:${file.path}`, "files", file.path.split("/").pop(), error?.message); }
      progress({ done: ++done, total: plan.length });
    };
    // My Cloud gathers a file's parts by its bytes' hash, not its path: two files of the same bytes at once would mix.
    const sameBytes = [...Map.groupBy(plan, (file) => file.sha256).values()];
    await together(sameBytes, ([file]) => file.size, async (files) => { for (const file of files) await sendOne(file); });
  }

  /** A copy's own, once its bots are on My Cloud: a note for each thing that is different there and was left as it is
   * (the three-way rule kept My Cloud's), and My Cloud told which bots this copy brought (`bots`: the ones it lacked
   * before this pass) and which it had already (`seen`, for which it only notes the time when it knows them as this
   * computer's; server/cloud-send-lineage.ts). A Cloud too old to keep that loses nothing else. */
  async function copied(ctx, bots) {
    for (const row of ctx.planned.values()) if (row.differs?.length) ctx.result.notes.push({ kind: "theirs", item: row.label });
    ctx.noted = true;
    if (!ctx.from?.environmentId || !bots.length) return;
    // A bot an earlier pass of a copy made there, cut short before My Cloud was told, is still one this copy brought.
    // One My Cloud held before this pass, listed or not (`held`: one nobody used there), it had already.
    const kept = entry(ctx.origin);
    const had = (bot) => (ctx.cloudItems.has(`bot:${bot.id}`) || ctx.held?.has(bot.id) === true) && kept.brought?.[`bot:${bot.id}`] !== true;
    const told = await ctx.session.call("POST", "/api/cloud-send/copied", { v: 1, from: { environmentId: ctx.from.environmentId, label: ctx.from.label ?? "" },
      bots: bots.filter((bot) => !had(bot)).map((bot) => bot.id), seen: bots.filter(had).map((bot) => bot.id) }).catch(() => null);
    if (told?.ok && Object.keys(kept.brought ?? {}).length) { kept.brought = {}; persist(); }
  }

  return { sendKind, sendBotFields, moveMemory, moveSettings, moveFiles, copied };
}
