import { useCallback, useEffect, useState, useSyncExternalStore, type SetStateAction } from "react";
import type { PointedItem } from "../../shared/file-comment.js";
import type { FollowUp } from "../../shared/follow-up.js";
import type { BrowserPick } from "../../shared/browser-pick.js";
import type { ScreenPick } from "../../shared/screen-pick.js";
import type { DemonstrationPick } from "../../shared/demonstration.js";
import type { ApprovalMode } from "../../shared/approval-mode.js";
import { isAttachment, type Attachment } from "./composer-attachments.js";

const KEY = "omb-drafts";
const ATTACHMENTS_KEY = "omb-draft-attachments";
const SEND_IDS_KEY = "omb-draft-send-ids";
const CHANNEL_MODES_KEY = "omb-draft-channel-modes";
const UNSENT_KEY = "omb-unsent-sends";
// The browser gives one origin about 5 MB for everything it stores, composer drafts included.
const UNSENT_MAX_CHARS = 1_000_000;
// Outside React, so a late failure from an unmounted composer cannot overwrite a newer draft.
const draftRevisions = new Map<string, number>();
const replyDrafts = new Map<string, string>();
type ChannelMode = "chat" | "goal";
type DraftRestore = { text: string; attachments: Attachment[]; channelMode?: ChannelMode };
type DraftRestoreListener = (draft: DraftRestore) => void;
const restoreListeners = new Map<string, Set<DraftRestoreListener>>();
const channelModeListeners = new Map<string, Set<() => void>>();
const attachmentPendingCounts = new Map<string, number>();
const attachmentPendingListeners = new Map<string, Set<() => void>>();
const sendRequests = new Set<string>();
const sendRequestListeners = new Map<string, Set<() => void>>();
export interface FailedComposerSend {
  id: string;
  sendId: string;
  text: string;
  requestText: string;
  replyToId?: string;
  threadId: string;
  channelMode?: "chat" | "goal";
  /** Bot ids picked from the @ list. */
  mentions?: string[];
  followUp?: FollowUp;
  /** The page parts, browser picks and file comments the send carried; a retry carries the same. */
  pointed?: Array<PointedItem | BrowserPick | ScreenPick | DemonstrationPick>;
  /** The ids of the file comments in `pointed`, in their file's list. */
  commentIds?: string[];
  newChat?: UnsentNewChat;
}
type FailedComposerSendInput = Omit<FailedComposerSend, "id">;
export interface ComposerSendSnapshot extends FailedComposerSendInput {
  draftId: string;
  revision: number;
  attachments: Attachment[];
}
const failedSends = new Map<string, FailedComposerSend[]>();
const failedSendListeners = new Map<string, Set<(sends: FailedComposerSend[]) => void>>();
type RestoredSend = { sendId: string; requestText?: string; commentIds?: string[] };
const restoredSends = new Map<string, RestoredSend>();
let failedSendSequence = 0;

type Values = Record<string, unknown>;
type Store = Pick<Storage, "getItem" | "setItem"> | undefined;

// localStorage can be unavailable or reject writes (private browsing, a full quota); memory answers every read.
const fallbackTextDrafts = new Map<string, string>();
const fallbackAttachmentDrafts = new Map<string, Attachment[]>();
const textDraftsByStore = new WeakMap<object, Map<string, string>>();
const attachmentDraftsByStore = new WeakMap<object, Map<string, Attachment[]>>();
const fallbackChannelModes = new Map<string, ChannelMode>();
const channelModesByStore = new WeakMap<object, Map<string, ChannelMode>>();

function memoryFor<T>(
  store: Store,
  stored: WeakMap<object, Map<string, T>>,
  fallback: Map<string, T>,
): Map<string, T> {
  if (!store) return fallback;
  const key = store as object;
  const existing = stored.get(key);
  if (existing) return existing;
  const created = new Map<string, T>();
  stored.set(key, created);
  return created;
}

function read(store: Store, key: string): Values {
  try {
    const raw = store?.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Values) : {};
  } catch {
    return {};
  }
}

export function getDraft(store: Store, id: string): string {
  const memory = memoryFor(store, textDraftsByStore, fallbackTextDrafts);
  if (memory.has(id)) return memory.get(id)!;
  const text = read(store, KEY)[id];
  const value = typeof text === "string" ? text : "";
  memory.set(id, value);
  return value;
}

export function setDraft(store: Store, id: string, text: string): void {
  memoryFor(store, textDraftsByStore, fallbackTextDrafts).set(id, text);
  if (store) saveDraftLater(store, id);
}

const SAVE_DELAY_MS = 500;
const unsavedDrafts = new Map<NonNullable<Store>, Set<string>>();
const clearedSendIds = new Set<string>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const page = (globalThis as { window?: Partial<EventTarget> }).window;
page?.addEventListener?.("blur", saveDrafts);
page?.addEventListener?.("pagehide", saveDrafts);
/** A page that closes, reloads or signs out ends its own requests: those sends were not refused. */
let closing = false;
page?.addEventListener?.("beforeunload", () => { closing = true; });

function saveLater(): void {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveDrafts, SAVE_DELAY_MS);
}

function saveDraftLater(store: NonNullable<Store>, id: string): void {
  const ids = unsavedDrafts.get(store) ?? new Set<string>();
  ids.add(id);
  unsavedDrafts.set(store, ids);
  saveLater();
}

export function saveDrafts(): void {
  clearTimeout(saveTimer);
  if (clearedSendIds.size) forgetStoredSendIds(getStore());
  for (const [store, ids] of unsavedDrafts) {
    const memory = memoryFor(store, textDraftsByStore, fallbackTextDrafts);
    const drafts = read(store, KEY);
    for (const id of ids) {
      const text = memory.get(id);
      if (text) drafts[id] = text;
      else delete drafts[id];
    }
    try {
      store.setItem(KEY, JSON.stringify(drafts));
      unsavedDrafts.delete(store);
    } catch {
    }
  }
}

export function getDraftChannelMode(store: Store, id: string): ChannelMode {
  const memory = memoryFor(store, channelModesByStore, fallbackChannelModes);
  if (memory.has(id)) return memory.get(id)!;
  const mode = read(store, CHANNEL_MODES_KEY)[id] === "goal" ? "goal" : "chat";
  memory.set(id, mode);
  return mode;
}

export function setDraftChannelMode(store: Store, id: string, mode: ChannelMode): void {
  memoryFor(store, channelModesByStore, fallbackChannelModes).set(id, mode);
  const modes = read(store, CHANNEL_MODES_KEY);
  if (mode === "goal") modes[id] = mode;
  else delete modes[id];
  try {
    store?.setItem(CHANNEL_MODES_KEY, JSON.stringify(modes));
  } catch {
  }
}

export function getDraftAttachments(store: Store, id: string): Attachment[] {
  const memory = memoryFor(store, attachmentDraftsByStore, fallbackAttachmentDrafts);
  if (memory.has(id)) return [...memory.get(id)!];
  const attachments = read(store, ATTACHMENTS_KEY)[id];
  const value = Array.isArray(attachments) ? attachments.filter(isAttachment) : [];
  memory.set(id, value);
  return [...value];
}

export function setDraftAttachments(store: Store, id: string, attachments: Attachment[]): void {
  memoryFor(store, attachmentDraftsByStore, fallbackAttachmentDrafts).set(id, [...attachments]);
  const drafts = read(store, ATTACHMENTS_KEY);
  // Blob URLs exist only for this document: persist only upload-complete attachments.
  const durable = attachments.flatMap((attachment): Attachment[] => {
    if (attachment.kind !== "image") return [attachment];
    if (!attachment.path || attachment.uploading) return [];
    return [{
      kind: "image",
      id: attachment.id,
      path: attachment.path,
      name: attachment.name,
      size: attachment.size,
      mime: attachment.mime,
    }];
  });
  if (durable.length) drafts[id] = durable;
  else delete drafts[id];
  try {
    store?.setItem(ATTACHMENTS_KEY, JSON.stringify(drafts));
  } catch {
  }
}

export function rememberReplyDraft(threadId: string, messageId: string): void {
  replyDrafts.set(threadId, messageId);
}

export function replyDraft(threadId: string): string | undefined {
  return replyDrafts.get(threadId);
}

export function clearReplyDraft(threadId: string): void {
  replyDrafts.delete(threadId);
}

export function selectReplyDraft(draftId: string, threadId: string, messageId: string): void {
  markDraftEdited(draftId);
  rememberReplyDraft(threadId, messageId);
}

export function discardReplyDraft(draftId: string, threadId: string): void {
  markDraftEdited(draftId);
  clearReplyDraft(threadId);
}

function resolveReplyMessage<T extends { id: string }>(threadId: string, messages: T[]): T | null {
  const replyId = replyDraft(threadId);
  return replyId ? (messages.find((message) => message.id === replyId) ?? null) : null;
}

export function useReplyDraft<T extends { id: string }>(
  threadId: string,
  draftId: string,
  messages: T[],
) {
  const [replyState, setReplyState] = useState<{ threadId: string; message: T | null }>(() => ({
    threadId,
    message: resolveReplyMessage(threadId, messages),
  }));
  const replyTo =
    replyState.threadId === threadId
      ? replyState.message
      : resolveReplyMessage(threadId, messages);

  useEffect(() => {
    setReplyState((current) => {
      if (current.threadId === threadId && current.message) return current;
      const message = resolveReplyMessage(threadId, messages);
      return message || current.message ? { threadId, message } : current;
    });
  }, [messages, threadId]);

  const selectReply = useCallback((message: T) => {
    selectReplyDraft(draftId, threadId, message.id);
    setReplyState({ threadId, message });
  }, [draftId, threadId]);

  const clearReply = useCallback(() => {
    discardReplyDraft(draftId, threadId);
    setReplyState({ threadId, message: null });
  }, [draftId, threadId]);

  const consumeReply = useCallback(() => {
    clearReplyDraft(threadId);
    setReplyState({ threadId, message: null });
  }, [threadId]);

  const restoreReply = useCallback((message: T, targetThreadId: string) => {
    const currentId = replyDraft(targetThreadId);
    if (currentId && currentId !== message.id) return;
    // Persist before touching React state: this view may have unmounted mid-request.
    rememberReplyDraft(targetThreadId, message.id);
    if (threadId === targetThreadId) {
      setReplyState((current) =>
        current.threadId === targetThreadId && current.message
          ? current
          : { threadId: targetThreadId, message },
      );
    }
  }, [threadId]);

  return { replyTo, selectReply, clearReply, consumeReply, restoreReply };
}

export function draftRevision(draftId: string): number {
  return draftRevisions.get(draftId) ?? 0;
}

export function markDraftEdited(draftId: string): void {
  restoredSends.delete(draftId);
  clearedSendIds.add(draftId);
  saveLater();
  draftRevisions.set(draftId, draftRevision(draftId) + 1);
}

export function restoredSendId(draftId: string): string | undefined {
  return restoredSend(draftId)?.sendId;
}

export function restoredRequestText(draftId: string): string | undefined {
  return restoredSend(draftId)?.requestText;
}

/** The send identity a restored draft may reuse with these file comments: the server answers a reused identity with
 * the first send's receipt, so a different set of comments needs a new one. */
export function restoredSendIdFor(draftId: string, commentIds: readonly string[]): string | undefined {
  const send = restoredSend(draftId);
  const before = [...(send?.commentIds ?? [])].sort();
  const now = [...commentIds].sort();
  return send && before.length === now.length && before.every((id, index) => id === now[index]) ? send.sendId : undefined;
}
function restoredSend(draftId: string): RestoredSend | undefined {
  const memory = restoredSends.get(draftId);
  if (memory) return memory;
  if (clearedSendIds.has(draftId)) return undefined;
  const stored = read(getStore(), SEND_IDS_KEY)[draftId];
  if (!stored || (typeof stored !== "string" && typeof stored !== "object")) return undefined;
  const value = typeof stored === "string" ? { sendId: stored } : stored as Record<string, unknown>;
  if (typeof value.sendId !== "string" || (value.requestText !== undefined && typeof value.requestText !== "string")) return undefined;
  const commentIds = Array.isArray(value.commentIds) ? value.commentIds.filter((id): id is string => typeof id === "string") : undefined;
  const send = { sendId: value.sendId, requestText: value.requestText, ...(commentIds?.length ? { commentIds } : {}) };
  restoredSends.set(draftId, send);
  return send;
}

function setStoredSendId(store: Store, draftId: string, send: RestoredSend): void {
  clearedSendIds.delete(draftId);
  const ids = read(store, SEND_IDS_KEY);
  ids[draftId] = send;
  try {
    store?.setItem(SEND_IDS_KEY, JSON.stringify(ids));
  } catch {
  }
}

function forgetStoredSendIds(store: Store): void {
  const ids = read(store, SEND_IDS_KEY);
  const stored = [...clearedSendIds].filter((draftId) => draftId in ids);
  for (const draftId of stored) delete ids[draftId];
  try {
    if (stored.length) store?.setItem(SEND_IDS_KEY, JSON.stringify(ids));
    clearedSendIds.clear();
  } catch {
  }
}

/** Something else the person was writing in a conversation, kept beside the composer's drafts so a reload keeps it. */
export function storedDraftPart(key: string, id: string): unknown {
  return read(getStore(), key)[id];
}

export function storeDraftPart(key: string, id: string, value: unknown): void {
  const store = getStore();
  const values = read(store, key);
  if (value === undefined) delete values[id];
  else values[id] = value;
  try {
    store?.setItem(key, JSON.stringify(values));
  } catch {
  }
}

export function restoreComposerDraft(id: string, draft: DraftRestore): void {
  const store = getStore();
  setDraft(store, id, draft.text);
  setDraftAttachments(store, id, draft.attachments);
  setDraftChannelMode(store, id, draft.channelMode ?? "chat");
  for (const listener of restoreListeners.get(id) ?? []) listener(draft);
}

export function appendComposerDraft(id: string, text: string): void {
  const store = getStore();
  const current = getDraft(store, id);
  markDraftEdited(id);
  restoreComposerDraft(id, {
    text: current ? `${current}\n\n${text}` : text,
    attachments: getDraftAttachments(store, id),
    channelMode: getDraftChannelMode(store, id),
  });
}

export function prependComposerDraft(id: string, text: string): void {
  const store = getStore();
  const current = getDraft(store, id);
  markDraftEdited(id);
  restoreComposerDraft(id, {
    text: current.trim() ? `${text}\n\n${current}` : text,
    attachments: getDraftAttachments(store, id),
    channelMode: getDraftChannelMode(store, id),
  });
}

/** Leads the draft with `text` once: asking again does not stack it. */
export function leadComposerDraft(id: string, text: string): void {
  if (!getDraft(getStore(), id).startsWith(text)) prependComposerDraft(id, text);
}

/** The names of the files a draft holds now, an image still uploading included. */
export const draftAttachmentNames = (id: string): ReadonlySet<string> => new Set(getDraftAttachments(getStore(), id).flatMap((attachment) => ("name" in attachment ? [attachment.name] : [])));
/** A retried private follow-up can reopen an empty thread without replacing a local edit. */
export function seedEmptyComposerDraft(id: string, text: string): void {
  const store=getStore();
  if (!getDraft(store,id) && !getDraftAttachments(store,id).length) startComposerDraft(id,text,[]);
}

/** Puts a starter in the draft: it replaces an empty draft or another starter left as it was, and leads words already typed. */
export function startComposerDraft(id: string, text: string, starters: readonly string[]): void {
  const store = getStore(), current = getDraft(store, id);
  if (current.trim() && !starters.includes(current)) return leadComposerDraft(id, text);
  markDraftEdited(id);
  restoreComposerDraft(id, { text, attachments: getDraftAttachments(store, id), channelMode: getDraftChannelMode(store, id) });
}

export function appendDraftAttachments(id: string, additions: Attachment[]): void {
  if (additions.length === 0) return;
  markDraftEdited(id);
  const store = getStore();
  const draft = {
    text: getDraft(store, id),
    attachments: [...getDraftAttachments(store, id), ...additions],
  };
  setDraftAttachments(store, id, draft.attachments);
  for (const listener of restoreListeners.get(id) ?? []) listener(draft);
}

export function replaceDraftAttachment(
  id: string,
  attachmentId: string,
  replacement: Attachment | null,
): boolean {
  const store = getStore();
  const current = getDraftAttachments(store, id);
  const index = current.findIndex((attachment) => attachment.id === attachmentId);
  if (index === -1) return false;
  const attachments = replacement
    ? current.map((attachment, at) => (at === index ? replacement : attachment))
    : current.filter((_, at) => at !== index);
  const draft = { text: getDraft(store, id), attachments };
  setDraftAttachments(store, id, attachments);
  for (const listener of restoreListeners.get(id) ?? []) listener(draft);
  return true;
}

export function removeDraftPicture(id: string, name: string): void {
  for (const attachment of getDraftAttachments(getStore(), id)) {
    if (attachment.kind === "image" && attachment.name === name) replaceDraftAttachment(id, attachment.id, null);
  }
}

export function changeDraftAttachmentPending(id: string, pending: boolean): void {
  const previous = attachmentPendingCounts.get(id) ?? 0;
  const next = pending ? previous + 1 : Math.max(0, previous - 1);
  if (next === previous) return;
  if (next > 0) attachmentPendingCounts.set(id, next);
  else attachmentPendingCounts.delete(id);
  for (const listener of attachmentPendingListeners.get(id) ?? []) listener();
}

function subscribeToAttachmentPending(id: string, listener: () => void): () => void {
  const listeners = attachmentPendingListeners.get(id) ?? new Set<() => void>();
  listeners.add(listener);
  attachmentPendingListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) attachmentPendingListeners.delete(id);
  };
}

export function isDraftAttachmentPending(id: string): boolean {
  return (attachmentPendingCounts.get(id) ?? 0) > 0;
}

export function useDraftAttachmentPending(id: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => subscribeToAttachmentPending(id, listener),
    [id],
  );
  const snapshot = useCallback(() => isDraftAttachmentPending(id), [id]);
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

/** Adds a citation from the Cite card; `send` (Cmd/Ctrl+Enter there) also sends the message. */
export function addCitationToDraft(id: string, citation: Attachment, send: boolean): void {
  appendDraftAttachments(id, [citation]);
  if (send) requestDraftSend(id);
}

/** The names of the offered files the message box took; a full message box takes fewer. */
type DraftFileTaker = (files: File[]) => Promise<readonly string[]>;
const fileOfferListeners = new Map<string, Set<DraftFileTaker>>();

export const hasDraftComposer = (id: string): boolean => Boolean(fileOfferListeners.get(id)?.size);

/** Hands files made outside the message box (an annotated page) to the composer showing this draft, which takes them
 *  as if the person picked them. "absent" when no composer shows it, "refused" when it did not take every file. */
export async function offerDraftFiles(id: string, files: File[]): Promise<"taken" | "refused" | "absent"> {
  const [take] = fileOfferListeners.get(id) ?? [];
  if (!take) return "absent";
  const taken = new Set(await take(files));
  return files.every((file) => taken.has(file.name)) ? "taken" : "refused";
}

export function useDraftFileOffers(id: string, take: DraftFileTaker): void {
  useEffect(() => {
    const listeners = fileOfferListeners.get(id) ?? new Set<DraftFileTaker>();
    listeners.add(take);
    fileOfferListeners.set(id, listeners);
    return () => {
      listeners.delete(take);
      if (listeners.size === 0) fileOfferListeners.delete(id);
    };
  }, [id, take]);
}

const placeKeepingSends = new Set<string>();

/** A send from the Cite card leaves the reader where they were, instead of taking the conversation to its end. */
export function keepReadingPlaceFor(sendId: string): void {
  placeKeepingSends.add(sendId);
}

export function keepsReadingPlace(sendId: string): boolean {
  return placeKeepingSends.has(sendId);
}

/** Asks the composer showing this draft to send it, for a send started outside the message box (the Cite card). */
function requestDraftSend(id: string): void {
  if (!sendRequestListeners.get(id)?.size) return;
  sendRequests.add(id);
  for (const listener of sendRequestListeners.get(id) ?? []) listener();
}

function takeDraftSendRequest(id: string): boolean {
  if (!sendRequests.delete(id)) return false;
  for (const listener of sendRequestListeners.get(id) ?? []) listener();
  return true;
}

/** An image upload failed: a Cite card send waiting for it is dropped, so the message is not sent without the image.
 *  The text and the citation stay in the message box. */
export function cancelDraftSendRequest(id: string): void {
  takeDraftSendRequest(id);
}

function subscribeToSendRequests(id: string, listener: () => void): () => void {
  const listeners = sendRequestListeners.get(id) ?? new Set<() => void>();
  listeners.add(listener);
  sendRequestListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    sendRequestListeners.delete(id);
    sendRequests.delete(id);
  };
}

/** Sends the draft when the Cite card asks, from an effect: it runs after the render that holds what the card added.
 *  A request made while the composer can't send (an upload still running) waits until `ready`. */
export function useSendOnRequest(id: string, send: () => void, ready: boolean): void {
  const subscribe = useCallback(
    (listener: () => void) => subscribeToSendRequests(id, listener),
    [id],
  );
  const snapshot = useCallback(() => sendRequests.has(id), [id]);
  const requested = useSyncExternalStore(subscribe, snapshot, () => false);
  useEffect(() => {
    if (requested && ready && takeDraftSendRequest(id)) send();
  }, [requested, ready, id]);
}

function subscribeToDraftRestores(id: string, listener: DraftRestoreListener): () => void {
  const listeners = restoreListeners.get(id) ?? new Set<DraftRestoreListener>();
  listeners.add(listener);
  restoreListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) restoreListeners.delete(id);
  };
}

function publishFailedSends(id: string): void {
  const sends = failedSends.get(id) ?? [];
  for (const listener of failedSendListeners.get(id) ?? []) listener(sends);
}

export function failedComposerSends(id: string): FailedComposerSend[] {
  return failedSends.get(id) ?? [];
}

/** A send the server has not confirmed, kept where a reload or a relaunch finds it. */
type UnsentSend = FailedComposerSendInput & { draftId: string; sender: string | null };
/** The blank chat a send was made in: its folder, the choices its conversation still needs, the key that makes that
 * conversation once, whichever page asks for it, and the approval level the chat showed. */
export type UnsentNewChat = { projectId?: string; held: readonly object[]; key?: string; level?: ApprovalMode };

/** The blank chat of each send still waiting. A full or blocked store cannot lose it. */
const blankChats = new Map<string, UnsentNewChat>();

/** Who this page sends as; null until the server has said who is signed in. */
let sender: string | null = null;
const senderListeners = new Set<() => void>();
const heldBeforeSender = new Set<string>();

/** Security: a browser profile can be shared, so a saved message is offered only to the person who sent it, on the server
 * it was sent to. Everyone else's stay saved, unseen. */
export function showUnsentSendsOf(who: string): void {
  if (sender !== null) return;
  sender = who;
  const saved = storedUnsentSends(), stored = saved.map((send) => withOwnKey(send, saved));
  for (const { draftId, ...send } of stored) {
    if (send.sender !== who) continue;
    failedSends.set(draftId, [...failedComposerSends(draftId), { ...send, id: send.sendId }]);
    publishFailedSends(draftId);
  }
  if (heldBeforeSender.size || stored.some((send, index) => send !== saved[index])) storeUnsentSends(stored.map((send) => heldBeforeSender.has(send.sendId) ? { ...send, sender: who } : send));
  for (const listener of senderListeners) listener();
}

export function useUnsentSendsShown(): boolean {
  return useSyncExternalStore((listener) => {
    senderListeners.add(listener);
    return () => senderListeners.delete(listener);
  }, () => sender !== null, () => false);
}

function storedUnsentSends(): UnsentSend[] {
  try {
    const stored: unknown = JSON.parse(getStore()?.getItem(UNSENT_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((send): send is UnsentSend =>
      [send?.draftId, send?.sendId, send?.threadId, send?.text, send?.requestText].every((field) => typeof field === "string")) : [];
  } catch {
    return [];
  }
}

/** A key saved for blank chats in two folders names a conversation in only one of them, and nothing here says which. Each
 * gets a key of its own, the same one on every page. */
function withOwnKey(send: UnsentSend, saved: readonly UnsentSend[]): UnsentSend {
  const { newChat } = send, key = newChat?.key;
  if (!key || saved.every((other) => other.newChat?.key !== key || other.newChat.projectId === newChat.projectId)) return send;
  return { ...send, newChat: { ...newChat, key: `${key}-${newChat.projectId ?? "none"}` } };
}

function storeUnsentSends(sends: UnsentSend[]): void {
  const kept = [...sends];
  while (kept.length > 1 && JSON.stringify(kept).length > UNSENT_MAX_CHARS) kept.shift();
  try {
    getStore()?.setItem(UNSENT_KEY, JSON.stringify(kept));
  } catch {
  }
}

function dropUnsentSend(sendId: string): void {
  blankChats.delete(sendId);
  const sends = storedUnsentSends();
  const kept = sends.filter((send) => send.sendId !== sendId);
  if (kept.length < sends.length) storeUnsentSends(kept);
}

/** Keeps a send until `confirmSend`: a page that closes first shows it again beside its draft, with a Retry that
 * carries the same send identity. */
export function holdUnsentSend(draftId: string, sent: FailedComposerSendInput): void {
  const stored = storedUnsentSends();
  if (sender === null) heldBeforeSender.add(sent.sendId);
  storeUnsentSends([...stored.filter((send) => send.sendId !== sent.sendId), {
    draftId,
    sender,
    sendId: sent.sendId,
    text: sent.text,
    requestText: sent.requestText,
    replyToId: sent.replyToId,
    threadId: sent.threadId,
    channelMode: sent.channelMode,
    mentions: sent.mentions,
    followUp: sent.followUp,
    pointed: sent.pointed,
    commentIds: sent.commentIds,
    newChat: blankChats.get(sent.sendId) ?? sent.newChat,
  }]);
}

export function noteUnsentNewChat(sendId: string, newChat: UnsentNewChat): void {
  blankChats.set(sendId, newChat);
  const stored = storedUnsentSends();
  if (stored.some((send) => send.sendId === sendId)) storeUnsentSends(stored.map((send) => send.sendId === sendId ? { ...send, newChat } : send));
}

/** The blank chat of each message still waiting to be sent again beside this draft, oldest first. */
export const unsentNewChats = (draftId: string) => failedComposerSends(draftId).map((waiting) => waiting.newChat);

/** The server has this send: nothing offers to send it again. */
export function confirmSend(sendId: string): void {
  dropUnsentSend(sendId);
  for (const [draftId, sends] of failedSends) {
    for (const failed of sends) if (failed.sendId === sendId) forgetFailedComposerSend(draftId, failed.id);
  }
}

export function rememberFailedComposerSend(
  id: string,
  input: FailedComposerSendInput,
): FailedComposerSend {
  const newChat = blankChats.get(input.sendId) ?? input.newChat;
  const failed = { ...input, newChat, id: `${Date.now().toString(36)}-${++failedSendSequence}` };
  failedSends.set(id, [...failedComposerSends(id), failed]);
  holdUnsentSend(id, failed);
  publishFailedSends(id);
  return failed;
}

const newChatLandings = new Map<string, string>();

/** The blank chat's first send is retried in the conversation it created, and so is every other one still waiting in that
 * blank chat. A failure after that lands in that conversation's draft. */
export function noteNewChatLanding(sendId: string | undefined, threadId: string): void {
  if (!sendId) return;
  newChatLandings.set(sendId, threadId);
  const stored = storedUnsentSends(), first = stored.find((send) => send.sendId === sendId);
  if (!first) return;
  const { draftId: blank, newChat } = first, draftId = landedDraftId(first, threadId);
  const lands = (send: FailedComposerSendInput) => send.sendId === sendId || Boolean(newChat?.key && send.newChat?.key === newChat.key);
  storeUnsentSends(stored.map((send) => lands(send) ? { ...send, draftId, threadId, replyToId: undefined } : send));
  if (draftId === blank) return;
  const waiting = failedComposerSends(blank);
  failedSends.set(blank, waiting.filter((send) => !lands(send)));
  failedSends.set(draftId, [...failedComposerSends(draftId), ...waiting.filter(lands).map((send) => ({ ...send, threadId, replyToId: undefined }))]);
  publishFailedSends(blank);
  publishFailedSends(draftId);
}

const landedDraftId = (sent: { draftId: string; threadId: string }, threadId: string): string =>
  `${sent.draftId.slice(0, -sent.threadId.length)}${threadId}`;

function landedSend(sent: ComposerSendSnapshot): ComposerSendSnapshot {
  const threadId = sent.sendId ? newChatLandings.get(sent.sendId) : undefined;
  if (!threadId || !sent.threadId?.startsWith("new-chat-") || !sent.draftId.endsWith(`:${sent.threadId}`)) return sent;
  newChatLandings.delete(sent.sendId);
  const draftId = landedDraftId(sent, threadId);
  // The blank chat's revision is not this conversation's. An untouched new conversation takes the prompt back; one the person already edited keeps its text and holds the failure beside it.
  return { ...sent, threadId, draftId, revision: draftRevision(draftId) === 0 ? 0 : -1, replyToId: undefined };
}

/** A failed send goes back into its untouched draft, or beside an edited one, or when the page closes, with a Retry. `keepBeside` sends it beside
 * the draft anyway, for a send whose pointed parts no longer fit back into the message box. */
export function recoverFailedComposerSend(sent: ComposerSendSnapshot, keepBeside = false): "restored" | "outbox" {
  sent = landedSend(sent);
  if (keepBeside || closing || draftRevision(sent.draftId) !== sent.revision) {
    rememberFailedComposerSend(sent.draftId, {
      sendId: sent.sendId,
      text: sent.text,
      requestText: sent.requestText,
      replyToId: sent.replyToId,
      threadId: sent.threadId,
      channelMode: sent.channelMode,
      mentions: sent.mentions,
      followUp: sent.followUp,
      ...(sent.pointed?.length ? { pointed: sent.pointed } : {}),
      ...(sent.commentIds?.length ? { commentIds: sent.commentIds } : {}),
    });
    return "outbox";
  }
  markDraftEdited(sent.draftId);
  restoreComposerDraft(sent.draftId, {
    text: sent.text,
    attachments: sent.attachments,
    channelMode: sent.channelMode,
  });
  // The response may have vanished after the server accepted it: the next Send reuses this identity.
  const retry = { sendId: sent.sendId, requestText: sent.requestText, ...(sent.commentIds?.length ? { commentIds: sent.commentIds } : {}) };
  restoredSends.set(sent.draftId, retry);
  setStoredSendId(getStore(), sent.draftId, retry);
  saveDrafts();
  dropUnsentSend(sent.sendId);
  return "restored";
}

export function forgetFailedComposerSend(id: string, failedId: string): void {
  const sends = failedComposerSends(id);
  const forgotten = sends.find((failed) => failed.id === failedId);
  if (forgotten) dropUnsentSend(forgotten.sendId);
  const remaining = sends.filter((failed) => failed.id !== failedId);
  if (remaining.length > 0) failedSends.set(id, remaining);
  else failedSends.delete(id);
  publishFailedSends(id);
}

export function useFailedComposerSends(id: string): FailedComposerSend[] {
  const [sends, setSends] = useState(() => failedComposerSends(id));
  useEffect(() => {
    setSends(failedComposerSends(id));
    const listeners = failedSendListeners.get(id) ?? new Set<(next: FailedComposerSend[]) => void>();
    listeners.add(setSends);
    failedSendListeners.set(id, listeners);
    return () => {
      listeners.delete(setSends);
      if (listeners.size === 0) failedSendListeners.delete(id);
    };
  }, [id]);
  return sends;
}

// With storage blocked the localStorage getter itself throws, and `typeof` doesn't shield it.
function getStore(): Store {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** A draft's channel mode, the same in every place that shows it: the composer's chip and the bot panel's switch. */
export function useComposerChannelMode(id: string): [ChannelMode, (next: SetStateAction<ChannelMode>) => void] {
  const store = getStore();
  const [mode, setMode] = useState(() => getDraftChannelMode(store, id));
  useEffect(() => {
    const sync = () => setMode(getDraftChannelMode(store, id));
    const unsubscribe = subscribeToDraftRestores(id, sync);
    const listeners = channelModeListeners.get(id) ?? new Set<() => void>();
    listeners.add(sync);
    channelModeListeners.set(id, listeners);
    sync();
    return () => {
      unsubscribe();
      listeners.delete(sync);
      if (listeners.size === 0 && channelModeListeners.get(id) === listeners) channelModeListeners.delete(id);
    };
  }, [id, store]);
  const set = useCallback((next: SetStateAction<ChannelMode>) => {
    const value = typeof next === "function" ? next(getDraftChannelMode(store, id)) : next;
    setDraftChannelMode(store, id, value);
    setMode(value);
    for (const listener of Array.from(channelModeListeners.get(id) ?? [])) listener();
  }, [id, store]);
  return [mode, set];
}

export function useDraft(id: string, legacyId?: string): [string, (next: string) => void] {
  const store = getStore();
  const [text, setText] = useState(() => {
    const current = getDraft(store, id);
    if (current || !legacyId) return current;
    const legacy = getDraft(store, legacyId);
    if (!legacy) return "";
    setDraft(store, id, legacy);
    setDraft(store, legacyId, "");
    return legacy;
  });
  const set = useCallback(
    (next: string) => {
      setText(next);
      setDraft(store, id, next);
    },
    [store, id],
  );
  useEffect(() => {
    const unsubscribe = subscribeToDraftRestores(id, (draft) => setText(draft.text));
    // A rejected request may have restored storage between this mount's init and its listener attaching.
    setText(getDraft(store, id));
    return () => {
      unsubscribe();
      saveDrafts();
    };
  }, [id, store]);
  return [text, set];
}

export function useComposerDraft(
  id: string,
  legacyId?: string,
): [
  string,
  (next: string) => void,
  Attachment[],
  (next: SetStateAction<Attachment[]>) => void,
] {
  const store = getStore();
  const [text, setText] = useDraft(id, legacyId);
  const [attachments, setAttachmentState] = useState(() => {
    const current = getDraftAttachments(store, id);
    if (current.length > 0 || !legacyId) return current;
    const legacy = getDraftAttachments(store, legacyId);
    if (legacy.length === 0) return [];
    setDraftAttachments(store, id, legacy);
    setDraftAttachments(store, legacyId, []);
    return legacy;
  });
  useEffect(() => {
    const unsubscribe = subscribeToDraftRestores(id, (draft) => setAttachmentState(draft.attachments));
    setAttachmentState(getDraftAttachments(store, id));
    return unsubscribe;
  }, [id, store]);
  const setAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      if (typeof next !== "function") {
        // Persist before rendering: this component may have unmounted while the request ran.
        setDraftAttachments(store, id, next);
        setAttachmentState(next);
        return;
      }
      setAttachmentState((previous) => {
        const value = next(previous);
        setDraftAttachments(store, id, value);
        return value;
      });
    },
    [store, id],
  );
  return [text, setText, attachments, setAttachments];
}
