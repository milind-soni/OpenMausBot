// The parts of a bot's page the person pointed at, waiting in the composer for their next message.
import { useSyncExternalStore } from "react";
import { POINT_LIMITS, type PointedElement } from "../../shared/app-frame/point";
import { anchorIn, FILE_COMMENT_LIMITS, isStoredFileComment, type FileComment } from "../../shared/file-comment";
import { storeDraftPart, storedDraftPart } from "./drafts";
import { randomUuid } from "./random-uuid";

export interface PointedChip extends PointedElement {
  id: string;
  /** The page's title when it was picked. */
  title: string;
}

let chips: Readonly<Record<string, readonly PointedChip[]>> = {};
const listeners = new Set<() => void>();

function set(next: Readonly<Record<string, readonly PointedChip[]>>) {
  chips = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const EMPTY: readonly PointedChip[] = [];

export function usePointedChips(threadId: string): readonly PointedChip[] {
  return useSyncExternalStore(subscribe, () => chips[threadId] ?? EMPTY, () => EMPTY);
}

export const pointedChipCount = (threadId: string): number => (chips[threadId] ?? EMPTY).length;

/** The same part picked twice stays one chip, in its place and with its note. Past `limit` (the message's room left
 * beside its browser picks) a new part is refused (false), so earlier picks are never dropped. */
export function addPointedChip(threadId: string, chip: Omit<PointedChip, "id">, limit: number = POINT_LIMITS.perMessage): boolean {
  const list = chips[threadId] ?? EMPTY;
  const same = list.findIndex((each) => {
    if (each.appId !== chip.appId || each.selector !== chip.selector) return false;
    if (!each.range || !chip.range) return !each.range && !chip.range;
    return each.rev === chip.rev && each.range.start === chip.range.start && each.range.end === chip.range.end
      && each.range.fingerprint === chip.range.fingerprint;
  });
  if (same >= 0) {
    const { note: _note, ...picked } = chip;
    set({ ...chips, [threadId]: list.map((each, index) => (index === same ? { ...each, ...picked } : each)) });
    return true;
  }
  if (list.length >= limit) return false;
  set({ ...chips, [threadId]: [...list, { ...chip, id: randomUuid() }] });
  return true;
}

/** The person's note on one chip; an empty note removes it. */
export function setPointedNote(threadId: string, id: string, note: string): void {
  const list = chips[threadId];
  if (!list?.some((chip) => chip.id === id)) return;
  const clipped = Array.from(note).slice(0, POINT_LIMITS.note).join("");
  set({ ...chips, [threadId]: list.map((chip) => {
    if (chip.id !== id) return chip;
    const { note: _old, ...rest } = chip;
    return clipped.trim() ? { ...rest, note: clipped } : rest;
  }) });
}

export function removePointedChip(threadId: string, id: string): void {
  const list = chips[threadId];
  if (!list?.some((chip) => chip.id === id)) return;
  set({ ...chips, [threadId]: list.filter((chip) => chip.id !== id) });
}

/** The chips a send carries, taken out of the composer; `restore` puts them back when the send fails. Comments on files
 * ride along unless `files` is false, at least one of them when any waits, since a send of comments alone needs one; the
 * page chips and comments that do not fit wait for the next message. A sent comment stays in its file's list until it
 * is resolved. */
export function takePointedChips(threadId: string, { files = true } = {}): { pointed: PointedElement[]; comments: FileComment[]; commentIds: string[]; restore(): void } | null {
  const all = chips[threadId] ?? EMPTY;
  const queued = files ? commentsOf(threadId).filter((comment) => comment.status === "queued") : [];
  if (!all.length && !queued.length) return null;
  const sent = queued.slice(0, Math.max(queued.length ? 1 : 0, POINT_LIMITS.perMessage - all.length));
  const list = all.slice(0, POINT_LIMITS.perMessage - sent.length);
  const sentIds = new Set(sent.map((comment) => comment.id));
  if (list.length) {
    const { [threadId]: _taken, ...rest } = chips;
    set(all.length > list.length ? { ...rest, [threadId]: all.slice(list.length) } : rest);
  }
  if (sent.length) setComments(threadId, (each) => (sentIds.has(each.id) ? { ...each, status: "sent" } : each));
  return {
    pointed: list.map(({ id: _id, title: _title, note, ...element }) => (note?.trim() ? { ...element, note: note.trim() } : element)),
    comments: sent.map(({ id: _id, status: _status, moved: _moved, gone: _gone, ...comment }) => ({ ...comment, note: comment.note.trim() })),
    commentIds: [...sentIds],
    restore: () => {
      if (list.length) set({ ...chips, [threadId]: [...list, ...(chips[threadId] ?? EMPTY)].slice(0, POINT_LIMITS.perMessage) });
      requeueFileComments(threadId, [...sentIds]);
    },
  };
}

/** Comments a send took that never arrived go back to the message box, a sent one whose quote left the file meanwhile
 * included, still marked gone. */
export function requeueFileComments(threadId: string, ids: readonly string[]): void {
  if (!ids.length) return;
  const taken = new Set(ids);
  setComments(threadId, (each) => (taken.has(each.id) && (each.status === "sent" || (each.status === "resolved" && each.gone)) ? { ...each, status: "queued" } : each));
}

export function forgetPointedChips(): void {
  for (const threadId of Object.keys(comments)) storeDraftPart(COMMENTS_KEY, threadId, undefined);
  comments = {};
  set({});
}

/** queued: in the composer for the next message, where a saved comment goes; open: in its file's list only, taken out
 * of the composer by hand; sent: went with a message; resolved: by hand, or because an edit took its quote away. */
export type FileCommentStatus = "open" | "queued" | "sent" | "resolved";

export interface FileCommentEntry extends FileComment {
  id: string;
  status: FileCommentStatus;
  /** An edit left more than one copy of the quote that fits; the comment went to the nearest, which may be wrong. */
  moved?: boolean;
  /** Its quote is no longer in the file; a comment waiting to be sent keeps waiting, and goes as it was left. */
  gone?: boolean;
}

let comments: Readonly<Record<string, readonly FileCommentEntry[]>> = {};
const NO_COMMENTS: readonly FileCommentEntry[] = [];
const COMMENTS_KEY = "omb-file-comments";
const STATUSES: readonly string[] = ["open", "queued", "sent", "resolved"] satisfies FileCommentStatus[];

function isStoredComment(value: unknown): value is FileCommentEntry {
  if (!isStoredFileComment(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.id === "string" && typeof entry.note === "string" && STATUSES.includes(entry.status as string);
}

function commentsOf(threadId: string): readonly FileCommentEntry[] {
  const list = comments[threadId];
  if (list) return list;
  const stored = storedDraftPart(COMMENTS_KEY, threadId);
  const restored = Array.isArray(stored) ? stored.filter(isStoredComment) : NO_COMMENTS;
  comments = { ...comments, [threadId]: restored };
  return restored;
}

function keepComments(threadId: string, list: readonly FileCommentEntry[]) {
  comments = { ...comments, [threadId]: list };
  const unresolved = list.filter((comment) => comment.status !== "resolved");
  storeDraftPart(COMMENTS_KEY, threadId, unresolved.length ? unresolved : undefined);
  set({ ...chips });
}

function setComments(threadId: string, change: (comment: FileCommentEntry) => FileCommentEntry | null) {
  const list = commentsOf(threadId);
  const next = list.flatMap((comment) => {
    const changed = change(comment);
    return changed ? [changed] : [];
  });
  if (next.length === list.length && next.every((comment, index) => comment === list[index])) return;
  keepComments(threadId, next);
}

export function fileCommentsFor(threadId: string): readonly FileCommentEntry[] {
  return commentsOf(threadId);
}

export function useFileComments(threadId: string): readonly FileCommentEntry[] {
  return useSyncExternalStore(subscribe, () => fileCommentsFor(threadId), () => NO_COMMENTS);
}

/** Puts a new comment in the composer, to go with the next message. Past the per-message limit of unresolved comments
 * in one conversation a new one is refused (false). */
export function addFileComment(threadId: string, comment: FileComment): boolean {
  const list = commentsOf(threadId);
  if (list.filter((each) => each.status !== "resolved").length >= POINT_LIMITS.perMessage) return false;
  const note = Array.from(comment.note).slice(0, FILE_COMMENT_LIMITS.note).join("");
  keepComments(threadId, [...list, { ...comment, note, id: randomUuid(), status: "queued" }]);
  return true;
}

export function setFileCommentStatus(threadId: string, id: string, status: FileCommentStatus): void {
  setComments(threadId, (comment) => (comment.id === id && comment.status !== status ? { ...comment, status } : comment));
}

export function removeFileComment(threadId: string, id: string): void {
  setComments(threadId, (comment) => (comment.id === id ? null : comment));
}

/** Puts a file's open comments in the composer, to go with the next message. */
export function queueFileComments(threadId: string, path: string): void {
  setComments(threadId, (comment) => (comment.path === path && comment.status === "open" ? { ...comment, status: "queued" } : comment));
}

/** After a text file changed: each comment moves with its quote, found again by its surroundings. One whose quote is
 * gone is resolved, unless it waits in the message box: that one stays there, marked gone. */
export function reattachFileComments(threadId: string, path: string, source: string): void {
  setComments(threadId, (comment) => {
    if (comment.path !== path || comment.status === "resolved" || comment.anchor.kind !== "lines") return comment;
    const old = comment.anchor;
    const found = anchorIn(source, comment.quote, comment.before, comment.after, old.start);
    if (!found) {
      if (comment.status === "sent") return { ...comment, status: "resolved", gone: true };
      return comment.status !== "queued" ? { ...comment, status: "resolved" } : comment.gone ? comment : { ...comment, gone: true };
    }
    const { ambiguous, ...placed } = found;
    const { anchor } = placed;
    const { gone: _gone, ...here } = comment;
    if (!comment.gone && anchor.kind === "lines" && anchor.start === old.start && anchor.end === old.end && anchor.startLine === old.startLine && anchor.endLine === old.endLine
      && Boolean(comment.moved) === ambiguous && placed.before === comment.before && placed.after === comment.after) return comment;
    return { ...here, ...placed, moved: ambiguous };
  });
}

