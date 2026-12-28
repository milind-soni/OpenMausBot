import { useCallback, useEffect, useState } from "react";
import { addBrowserPick, browserPicksFor, removeBrowserPick } from "@/lib/browser-picks";
import { hasDraftComposer, offerDraftFiles } from "@/lib/drafts";
import { randomUuid } from "@/lib/random-uuid";
import { browserPickSite, type BrowserPick, type PagePick } from "../../../shared/browser-pick";

/** The conversation a pointing session began in: its picks and pictures go there and nowhere else. */
export interface AnnotationTarget {
  readonly botId: string;
  readonly threadId: string;
  /** The composer draft of that conversation, as the message box names it. */
  readonly draftId: string;
}

export const botDraftId = (botId: string, threadId: string) => `bot:${botId}:${threadId}`;

/** The most of a site's name a picture's file name keeps, so a long host never makes the name too long to send. */
const SITE_IN_NAME = 60;

/** A pick's picture file: the page's site and what was picked, unique so its chip can take exactly it off the message. */
export function pictureName(pick: Pick<BrowserPick, "what" | "pageUrl">, unique: string): string {
  const site = browserPickSite(pick.pageUrl).replace(/[^\w.-]/g, "").slice(0, SITE_IN_NAME);
  return `${site || "page"}-${pick.what}-${unique}.png`;
}

/** The pictures of the browser picks a sent message names: it shows them whole, in their own shape. */
export function pickPictures(pointed: ReadonlyArray<{ picture?: string }> | undefined): ReadonlySet<string> | undefined {
  const names = pointed?.flatMap((part) => (part.picture ? [part.picture] : []));
  return names?.length ? new Set(names) : undefined;
}

/** given: the chip, and its picture, are in the message box. noComposer: no message box shows that conversation.
 * full: the message box has no room for it. Only "given" leaves anything behind. */
export type GivePickOutcome = "given" | "noComposer" | "full";

/** Puts a pick in its conversation's message box as a chip, its picture beside it as an attachment. */
export async function givePick(target: AnnotationTarget, pick: BrowserPick, picture: Blob | null): Promise<GivePickOutcome> {
  if (!hasDraftComposer(target.draftId)) return "noComposer";
  const name = picture ? pictureName(pick, randomUuid().slice(0, 8)) : null;
  const chip = addBrowserPick(target.threadId, name ? { ...pick, picture: name } : pick);
  if (!chip) return "full";
  if (!picture || !name) return "given";
  const offered = await offerDraftFiles(target.draftId, [new File([picture], name, { type: "image/png" })]);
  if (offered === "taken" || !browserPicksFor(target.threadId).some((each) => each.id === chip.id)) return "given";
  removeBrowserPick(target.threadId, chip.id);
  return offered === "absent" ? "noComposer" : "full";
}

/** The answer a `picked` message carries, from this app's own server: checked for shape, not trusted for words. */
export function pagePickFrom(value: unknown): PagePick | null {
  if (!value || typeof value !== "object") return null;
  const pick = value as PagePick;
  const view = pick.viewport;
  if (typeof pick.pageUrl !== "string" || typeof pick.title !== "string" || !view || typeof view.width !== "number" || typeof view.height !== "number") return null;
  const element = pick.element && typeof pick.element === "object" && typeof pick.element.tag === "string" && pick.element.rect ? pick.element : null;
  return { ...pick, scroll: pick.scroll ?? { x: 0, y: 0 }, element };
}

/** The panel stays open across conversations, so a session ends as soon as it shows another bot or thread. */
export function useAnnotationTarget(botId: string, threadId: string) {
  const [target, setTarget] = useState<AnnotationTarget | null>(null);
  const current = target && target.botId === botId && target.threadId === threadId ? target : null;
  useEffect(() => {
    if (target && !current) setTarget(null);
  }, [target, current]);
  const open = useCallback(() => setTarget({ botId, threadId, draftId: botDraftId(botId, threadId) }), [botId, threadId]);
  const close = useCallback(() => setTarget(null), []);
  return { target: current, open, close };
}
