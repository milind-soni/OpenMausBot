// What the person pointed at in the bot's browser, handed to the bot with their message. Every field but the kind of
// pick, the picture's name and the note is the page's own word, so it reaches the model only inside a records block.
import { z } from "zod";

import type { AppPointedRef } from "../shared/app.ts";
import { BROWSER_PICK_LIMITS as LIMITS, browserPickSite, type BrowserPick } from "../shared/browser-pick.ts";
import { POINT_LIMITS } from "../shared/app-frame/point.ts";
import { clean, recordsBlock } from "./records-block.ts";

const coordinate = z.number().min(-LIMITS.coordinate).max(LIMITS.coordinate);
const size = z.number().min(0).max(LIMITS.coordinate);
const rect = z.object({ x: coordinate, y: coordinate, width: size, height: size }).strict();

export const browserPickSchema = z.object({
  kind: z.literal("browser"),
  what: z.enum(["element", "area", "drawing"]),
  pageUrl: z.string().max(LIMITS.url * 2),
  title: z.string().max(LIMITS.title * 2),
  viewport: z.object({ width: size, height: size }).strict(),
  scroll: z.object({ x: coordinate, y: coordinate }).strict().optional(),
  rect: rect.optional(),
  element: z.object({
    tag: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
    role: z.string().max(LIMITS.role),
    text: z.string().max(LIMITS.text * 2),
    selector: z.string().min(1).max(LIMITS.selector * 2),
    html: z.string().max(LIMITS.html * 2),
  }).strict().optional(),
  picture: z.string().min(1).max(LIMITS.picture).optional(),
  note: z.string().max(POINT_LIMITS.note * 2).optional(),
}).strict().refine((pick) => (pick.what === "element") === Boolean(pick.element) && (pick.what === "drawing" || Boolean(pick.rect)));

const NOTE = "While writing this message the person pointed at your browser. Find each spot on that page with your browser tools; it may have changed since. Each picture named is attached; boxes are page CSS px in the view they saw. After editing, reopen or inspect the result and verify the requested change before reporting it.";

const px = (value: number) => Math.round(value);

function line(pick: BrowserPick, number: number): string {
  const view = `${px(pick.viewport.width)}×${px(pick.viewport.height)} view${pick.scroll ? ` scrolled to ${px(pick.scroll.x)}, ${px(pick.scroll.y)}` : ""}`;
  const where = pick.rect ? `box x ${px(pick.rect.x)}, y ${px(pick.rect.y)}, ${px(pick.rect.width)}×${px(pick.rect.height)} in a ${view}` : `the whole ${view}`;
  const page = `page: ${clean(pick.pageUrl, LIMITS.url) || "(unknown)"}${clean(pick.title, LIMITS.title) ? ` “${clean(pick.title, LIMITS.title)}”` : ""}`;
  const picture = pick.picture ? `; picture: ${clean(pick.picture, LIMITS.picture)}` : "";
  const element = pick.element;
  if (pick.what === "element" && element) {
    return `${number}. element <${element.tag}>${element.role ? ` role ${clean(element.role, LIMITS.role)}` : ""}; text: ${clean(element.text, LIMITS.text) || "(none)"}; selector: ${clean(element.selector, LIMITS.selector)}; html: ${clean(element.html, LIMITS.html)}; ${where}; ${page}${picture}`;
  }
  return `${number}. ${pick.what === "area" ? "marked area" : "drawing"}: ${where}; ${page}${picture}`;
}

/** The browser picks of one message, numbered as their chips are across the whole message. */
export function browserBlock(picks: ReadonlyArray<{ pick: BrowserPick; number: number }>): string {
  const notes = picks.flatMap(({ pick, number }) => (pick.note?.trim() ? [`${number}. ${clean(pick.note, POINT_LIMITS.note)}`] : []));
  return [
    NOTE,
    recordsBlock("the bot's browser page, describing what the person pointed at", picks.map(({ pick, number }) => line(pick, number))),
    ...(notes.length ? ["The person's notes on those parts, by number:", ...notes] : []),
  ].join("\n");
}

/** The chip on the person's message: the element's words, or the kind of mark and the site. */
export function browserRef(pick: BrowserPick): AppPointedRef {
  const site = clean(browserPickSite(pick.pageUrl), 60);
  const words = pick.element ? clean(pick.element.text, POINT_LIMITS.label) : "";
  const label = pick.what === "element"
    ? (words ? `“${words}”` : `<${pick.element?.tag ?? "element"}>`)
    : pick.what === "area" ? "an area" : "a drawing";
  return { appId: "", label: site ? `${label} on ${site}` : label, ...(pick.picture ? { picture: pick.picture } : {}) };
}
