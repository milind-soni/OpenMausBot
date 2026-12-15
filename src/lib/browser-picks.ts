// What the person pointed at, marked or drew in the bot's browser or on their own screen, waiting in the composer beside
// the page's own picks.
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { Attachment } from "./composer-attachments";
import { draftAttachmentNames, hasDraftComposer, removeDraftPicture, changeDraftAttachmentPending, offerDraftFiles, useDraftFileOffers } from "./drafts";
import { POINT_LIMITS } from "../../shared/app-frame/point";
import type { BrowserPick } from "../../shared/browser-pick";
import type { PointedItem } from "../../shared/file-comment";
import type { PointCaptureView, PointMainMessage, PointPictureView, PointRecordingView, PointWordsView } from "../../shared/point-and-ask";
import { clipSaid, sameScreenPick, type ScreenPick } from "../../shared/screen-pick";
import { clipDemonstration, demonstrationPictures, type DemonstrationPick } from "../../shared/demonstration";
import { dropRecordingVideo, keepRecordingVideo } from "./recording-video";
import { pictureName } from "./point-chat";
import { pointedChipCount, takePointedChips } from "./pointed-chips";
import { randomUuid } from "./random-uuid";

export type ComposerPick = BrowserPick | ScreenPick | DemonstrationPick;
/** `picture`: a browser or screen pick's own picture; a recording names its pictures in its steps. */
export type BrowserPickChip = ComposerPick & { id: string; picture?: string };

let picks: Readonly<Record<string, readonly BrowserPickChip[]>> = {};
const listeners = new Set<() => void>();
const EMPTY: readonly BrowserPickChip[] = [];

function set(next: Readonly<Record<string, readonly BrowserPickChip[]>>) {
  picks = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function browserPicksFor(threadId: string): readonly BrowserPickChip[] {
  return picks[threadId] ?? EMPTY;
}

export function useBrowserPicks(threadId: string): readonly BrowserPickChip[] {
  return useSyncExternalStore(subscribe, () => browserPicksFor(threadId), () => EMPTY);
}

/** The page's picks and the browser's share one per-message limit, so every chip and its picture go in one send. */
export const pointedRoomLeft = (threadId: string): number => POINT_LIMITS.perMessage - pointedChipCount(threadId) - browserPicksFor(threadId).length;

/** Past the per-message limit a new pick is refused (null), so earlier ones are never dropped. */
export function addBrowserPick(threadId: string, pick: ComposerPick): BrowserPickChip | null {
  const list = browserPicksFor(threadId);
  if (pointedRoomLeft(threadId) <= 0) return null;
  const chip = { ...pick, id: randomUuid() };
  set({ ...picks, [threadId]: [...list, chip] });
  return chip;
}

/** The person's note on one pick; an empty note removes it. */
export function setBrowserPickNote(threadId: string, id: string, note: string): void {
  const list = picks[threadId];
  if (!list?.some((pick) => pick.id === id)) return;
  const clipped = Array.from(note).slice(0, POINT_LIMITS.note).join("");
  set({ ...picks, [threadId]: list.map((pick) => {
    if (pick.id !== id) return pick;
    const { note: _old, ...rest } = pick;
    return clipped.trim() ? { ...rest, note: clipped } : rest;
  }) });
}

/** Takes one pick out; the caller takes its picture out of the message too. */
export function removeBrowserPick(threadId: string, id: string): BrowserPickChip | null {
  const list = picks[threadId];
  const removed = list?.find((pick) => pick.id === id) ?? null;
  if (removed) {
    dropRecordingVideo(id);
    for (const [captureId, taken] of takenCaptures) if (taken.chip === id) finishCapture(captureId);
    set({ ...picks, [threadId]: list!.filter((pick) => pick.id !== id) });
  }
  return removed;
}

/** Whether a chip in this conversation still names the picture, so a picture whose chip was removed while it was
 * being added is dropped. */
export const pictureStillPicked = (threadId: string, name: string): boolean => browserPicksFor(threadId).some((pick) => (pick.kind === "demonstration" ? demonstrationPictures(pick).includes(name) : pick.picture === name));

/** Takes one step out of a recording's chip; the caller takes its picture, the name returned, out of the message. */
export function removeRecordingStep(threadId: string, id: string, index: number): string | null {
  const list = picks[threadId];
  const pick = list?.find((each) => each.id === id);
  if (!list || pick?.kind !== "demonstration" || !pick.steps[index]) return null;
  set({ ...picks, [threadId]: list.map((each) => (each === pick ? { ...pick, steps: pick.steps.filter((_, at) => at !== index) } : each)) });
  return pick.steps[index]!.picture ?? null;
}

/** A goal, or the first message of a new conversation, carries none of this one's browser picks, so each picked picture
 * waits beside its pick for the next message here. Returns what the message sends and what stays in the box. */
export function picturesForSend<A extends Attachment>(threadId: string, attachments: readonly A[], carriesPicks: boolean): { sent: A[]; left: A[] } {
  const left = carriesPicks ? [] : attachments.filter((each) => each.kind === "image" && pictureStillPicked(threadId, each.name));
  return { sent: attachments.filter((each) => !left.includes(each)), left };
}

/** The message box's side of a pick's picture: it takes the picture as if the person picked it, unless the pick's chip
 * was removed while the picture was on its way, and tells the pick which pictures it took. A single bot's message box
 * also takes Show and tell's captures while it shows. */
export function usePickPictureIntake(draftId: string, threadId: string,
  intake: (files: File[], keep: (attachment: Attachment) => boolean) => Promise<Attachment[]>): void {
  usePointCaptureIntake(draftId, threadId);
  const latest = useRef(intake);
  useEffect(() => { latest.current = intake; });
  useDraftFileOffers(draftId, useCallback(async (files: File[]) => {
    const added = await latest.current(files, (attachment) => attachment.kind === "image" && pictureStillPicked(threadId, attachment.name));
    // An image uploads straight into the draft, so the intake hands back nothing for it: a picture is taken once it
    // waits in the draft under its own name (a failed upload has left it) and its pick still names it.
    const waiting = draftAttachmentNames(draftId);
    return files.flatMap(({ name }) => (added.some((attachment) => attachment.kind === "image" && attachment.name === name)
      || (waiting.has(name) && pictureStillPicked(threadId, name)) ? [name] : []));
  }, [draftId, threadId]));
}

/** The file names of a message's attachments, which a pick's picture is named by. */
export function attachedNames(attachments: ReadonlyArray<{ kind: string; name?: string }>): ReadonlySet<string> {
  return new Set(attachments.flatMap((attachment) => (attachment.name ? [attachment.name] : [])));
}

/** The picks a send carries, at most `room` of them, taken out of the composer; a picture the person took off the
 * message is no longer named. `restore` puts them back when the send fails. */
export function takeBrowserPicks(threadId: string, attached: ReadonlySet<string>, room: number): { picks: ComposerPick[]; restore(): void } | null {
  const list = browserPicksFor(threadId);
  const sent = list.slice(0, Math.max(0, room));
  if (!sent.length) return null;
  set({ ...picks, [threadId]: list.slice(sent.length) });
  return {
    picks: sent.map(({ id: _id, ...each }) => {
      if (each.kind === "demonstration") {
        const { note, picture: _none, ...pick } = each;
        return { ...pick, steps: pick.steps.map(({ picture, ...step }) => (picture && attached.has(picture) ? { ...step, picture } : step)), ...(note?.trim() ? { note: note.trim() } : {}) };
      }
      const { picture, note, ...pick } = each;
      return { ...pick, ...(picture && attached.has(picture) ? { picture } : {}), ...(note?.trim() ? { note: note.trim() } : {}) };
    }),
    restore: () => set({ ...picks, [threadId]: [...sent, ...browserPicksFor(threadId)].slice(0, POINT_LIMITS.perMessage) }),
  };
}

/** Everything one send points at within the per-message limit, in the chips' order: the page's picks, the browser's,
 * then comments on files (`commentIds` names those). `restore` puts all of it back when the message box has no page or
 * browser pick since; `fits` says whether it has. */
export function takeAllPointed(threadId: string, attachments: ReadonlyArray<{ kind: string; name?: string }>): { pointed: Array<PointedItem | ComposerPick>; commentIds: string[]; fits(): boolean; restore(): void } | null {
  const points = takePointedChips(threadId);
  const browser = takeBrowserPicks(threadId, attachedNames(attachments), POINT_LIMITS.perMessage - (points?.pointed.length ?? 0) - (points?.comments.length ?? 0));
  if (!points && !browser) return null;
  const fits = () => pointedChipCount(threadId) === 0 && browserPicksFor(threadId).length === 0;
  return {
    pointed: [...(points?.pointed ?? []), ...(browser?.picks ?? []), ...(points?.comments ?? [])],
    commentIds: points?.commentIds ?? [],
    fits,
    restore: () => { if (!fits()) return; points?.restore(); browser?.restore(); },
  };
}

interface CaptureTarget {
  draftId: string;
  threadId: string;
}

/** Single bots' message boxes mounted now, the latest last. */
const captureTargets: CaptureTarget[] = [];
/** A taken capture's chip, by the capture's number, until its picture arrives or the input takes it after all. */
const takenCaptures = new Map<number, { target: CaptureTarget; chip: string; name: string }>();
const captureWaits = new Map<number, { draftId: string; timer: ReturnType<typeof setTimeout> }>();
function finishCapture(id: number) {
  const waiting = captureWaits.get(id);
  if (!waiting) return;
  clearTimeout(waiting.timer);
  captureWaits.delete(id);
  changeDraftAttachmentPending(waiting.draftId, false);
}
let stopCaptures: (() => void) | null = null;

const chipElement = (id: string) => (typeof document === "undefined" ? null : document.querySelector(`[data-pick-id="${CSS.escape(id)}"]`));

/** Whether the person can see this chip now: the page shows, the chip has a place on it, and nothing (a sheet, Settings,
 * a first-run screen) lies over it. */
function chipShown(id: string): boolean {
  const element = chipElement(id);
  if (!element || document.visibilityState !== "visible") return false;
  const box = element.getBoundingClientRect();
  if (!(box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < window.innerHeight && box.left < window.innerWidth)) return false;
  const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return Boolean(top && (top === element || element.contains(top)));
}

/** Whether a single bot's message box that can be seen took the capture as a chip. A chip nobody would see is taken
 * back, so the capture goes to the input instead and never vanishes. */
export async function takeCapture(view: PointCaptureView): Promise<boolean> {
  const target = [...captureTargets].reverse().find((each) => hasDraftComposer(each.draftId));
  if (!target) return false;
  const same = browserPicksFor(target.threadId).find((each) => each.kind === "screen" && sameScreenPick(each, view.pick));
  if (same) {
    if (!chipShown(same.id)) return false;
    if (same.picture) removeDraftPicture(target.draftId, same.picture);
    removeBrowserPick(target.threadId, same.id);
    for (const [id, taken] of takenCaptures) if (taken.chip === same.id) { finishCapture(id); takenCaptures.delete(id); }
    for (const [id, spoken] of spokenChips) if (spoken.chip === same.id) spokenChips.delete(id);
  }
  const name = pictureName({ id: view.id, app: `${view.app ?? ""}-${randomUuid().slice(0, 6)}` });
  const chip = addBrowserPick(target.threadId, { ...view.pick, picture: name });
  if (!chip) return false;
  // The chip is drawn on the next render.
  await new Promise((resolve) => setTimeout(resolve, 30));
  if (!chipShown(chip.id)) {
    removeBrowserPick(target.threadId, chip.id);
    return false;
  }
  takenCaptures.set(view.id, { target, chip: chip.id, name });
  changeDraftAttachmentPending(target.draftId, true);
  captureWaits.set(view.id, { draftId: target.draftId, timer: setTimeout(() => finishCapture(view.id), 10_000) });
  for (const old of [...takenCaptures.keys()].slice(0, -32)) { finishCapture(old); takenCaptures.delete(old); }
  spokenChips.set(view.id, { threadId: target.threadId, chip: chip.id });
  for (const old of [...spokenChips.keys()].slice(0, -32)) spokenChips.delete(old);
  return true;
}

/** A taken capture's chip, by the capture's number, for the words heard after it. */
const spokenChips = new Map<number, { threadId: string; chip: string }>();

/** What was said while a taken capture was drawn joins its chip, and so the message. */
export function takeCaptureWords({ id, said }: PointWordsView): void {
  const spoken = spokenChips.get(id);
  spokenChips.delete(id);
  const list = spoken ? picks[spoken.threadId] : undefined;
  if (!spoken || !list?.some((pick) => pick.id === spoken.chip)) return;
  set({ ...picks, [spoken.threadId]: list.map((pick) => (pick.id === spoken.chip && pick.kind === "screen" ? { ...pick, said: clipSaid(said) } : pick)) });
}

/** The picture of a taken capture joins the message while its chip is there. A capture with no picture keeps its chip
 * alone: a send names only the pictures the message carries. */
export async function takeCapturePicture(picture: PointPictureView): Promise<void> {
  const taken = takenCaptures.get(picture.id);

  try {
    if (!taken || !("bytes" in picture) || !browserPicksFor(taken.target.threadId).some(each => each.id === taken.chip)) return;
    await offerDraftFiles(taken.target.draftId, [new File([new Uint8Array(picture.bytes)], taken.name, { type: "image/jpeg" })]);
  } finally { finishCapture(picture.id); }
}

/** A taken recording's chip, by the recording's number, for the input taking it after all. */
const takenRecordings = new Map<number, { target: CaptureTarget; chip: string }>();

/** A finished recording lands as one chip in a single bot's message box that can be seen, its frames as the message's
 * pictures and its video kept here to play. Anywhere else it goes to the input. */
export async function takeRecording(view: PointRecordingView): Promise<boolean> {
  const target = [...captureTargets].reverse().find((each) => hasDraftComposer(each.draftId));
  if (!target) return false;
  const chip = addBrowserPick(target.threadId, clipDemonstration(view.pick));
  if (!chip) return false;
  await new Promise((resolve) => setTimeout(resolve, 30));
  if (!chipShown(chip.id)) {
    removeBrowserPick(target.threadId, chip.id);
    return false;
  }
  if (view.video) keepRecordingVideo(chip.id, view.video);
  takenRecordings.set(view.id, { target, chip: chip.id });
  for (const old of [...takenRecordings.keys()].slice(0, -32)) takenRecordings.delete(old);
  const named = new Set(demonstrationPictures(view.pick));
  const files = view.frames.filter((frame) => named.has(frame.name)).map((frame) => new File([new Uint8Array(frame.bytes)], frame.name, { type: "image/jpeg" }));
  if (files.length) {
    changeDraftAttachmentPending(target.draftId, true);
    void offerDraftFiles(target.draftId, files).finally(() => changeDraftAttachmentPending(target.draftId, false));
  }
  return true;
}

function heardCapture(message: PointMainMessage): boolean | Promise<boolean> {
  if (message.kind === "capture") return takeCapture(message.value);
  if (message.kind === "recording") return takeRecording(message.value);
  if (message.kind === "picture") void takeCapturePicture(message.value);
  else if (message.kind === "words") takeCaptureWords(message.value);
  else {
    const recording = takenRecordings.get(message.value.id);
    takenRecordings.delete(message.value.id);
    const removed = recording ? removeBrowserPick(recording.target.threadId, recording.chip) : null;
    if (recording && removed?.kind === "demonstration") for (const name of demonstrationPictures(removed)) removeDraftPicture(recording.target.draftId, name);
    const taken = takenCaptures.get(message.value.id);
    takenCaptures.delete(message.value.id);
    finishCapture(message.value.id);
    spokenChips.delete(message.value.id);
    if (taken) {
      removeBrowserPick(taken.target.threadId, taken.chip);
      removeDraftPicture(taken.target.draftId, taken.name);
    }
  }
  return false;
}

/** A single bot's message box takes captures while it is mounted; a room's never does (its drafts are `group:`). */
export function usePointCaptureIntake(draftId: string, threadId: string): void {
  useEffect(() => {
    const bridge = typeof window === "undefined" ? undefined : window.ogb?.pointCaptures;
    if (!bridge || !threadId || !draftId.startsWith("bot:")) return;
    const target = { draftId, threadId };
    captureTargets.push(target);
    stopCaptures ??= bridge(heardCapture);
    return () => {
      captureTargets.splice(captureTargets.indexOf(target), 1);
      for (const [id, taken] of takenCaptures) if (taken.target === target) { finishCapture(id); takenCaptures.delete(id); spokenChips.delete(id); }
      if (captureTargets.length) return;
      stopCaptures?.();
      stopCaptures = null;
    };
  }, [draftId, threadId]);
}
