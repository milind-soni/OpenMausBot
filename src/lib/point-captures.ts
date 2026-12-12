// Point and ask's captures made while this app's window is in front: the open conversation's message box takes each as
// a chip, its picture beside it as an attachment, the same way a browser pick waits there.
import { useEffect } from "react";
import { addBrowserPick, browserPicksFor } from "./browser-picks";
import { hasDraftComposer, offerDraftFiles } from "./drafts";
import { pictureName } from "./point-chat";
import { randomUuid } from "./random-uuid";
import type { PointCaptureView, PointPictureView } from "../../shared/point-and-ask";
import { sameScreenPick } from "../../shared/screen-pick";

interface Target {
  draftId: string;
  threadId: string;
}

/** The message boxes showing now, the latest last; the latest one that still shows takes a capture. */
const targets: Target[] = [];
/** A taken capture's chip, by the capture's number, until its picture arrives. */
const waiting = new Map<number, { target: Target; chip: string; name: string }>();
let stop: (() => void) | null = null;

/** Whether the message box took the capture; it is refused when no message box shows or it has no room left. */
export function takeCapture(view: PointCaptureView): boolean {
  const target = [...targets].reverse().find((each) => hasDraftComposer(each.draftId));
  if (!target) return false;
  // The same thing pointed at again is in the message already.
  if (browserPicksFor(target.threadId).some((each) => each.kind === "screen" && sameScreenPick(each, view.pick))) return true;
  const name = pictureName({ id: view.id, app: `${view.app ?? ""}-${randomUuid().slice(0, 6)}` });
  const chip = addBrowserPick(target.threadId, { ...view.pick, picture: name });
  if (!chip) return false;
  waiting.set(view.id, { target, chip: chip.id, name });
  return true;
}

/** The picture of a taken capture joins the message while its chip is there. A capture with no picture keeps its chip
 * alone: a send names only the pictures the message carries. */
export async function takeCapturePicture(picture: PointPictureView): Promise<void> {
  const taken = waiting.get(picture.id);
  waiting.delete(picture.id);
  if (!taken || !("bytes" in picture) || !browserPicksFor(taken.target.threadId).some((each) => each.id === taken.chip)) return;
  await offerDraftFiles(taken.target.draftId, [new File([new Uint8Array(picture.bytes)], taken.name, { type: "image/jpeg" })]);
}

/** The message box of `threadId` takes captures while it shows. */
export function usePointCaptureIntake(draftId: string, threadId: string): void {
  useEffect(() => {
    const bridge = typeof window === "undefined" ? undefined : window.ogb?.pointCaptures;
    if (!bridge || !threadId) return;
    const target = { draftId, threadId };
    targets.push(target);
    stop ??= bridge((message) => {
      if (message.kind === "capture") return takeCapture(message.value);
      void takeCapturePicture(message.value);
      return false;
    });
    return () => {
      targets.splice(targets.indexOf(target), 1);
      if (targets.length) return;
      stop?.();
      stop = null;
    };
  }, [draftId, threadId]);
}
