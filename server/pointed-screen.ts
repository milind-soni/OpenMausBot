// What the person pointed at on their own screen (Point and ask, Mac), handed to the bot with their message. Every
// field but the kind of pick, the picture's name and the note is another app's own word, so it reaches the model only
// inside a records block.
import { z } from "zod";

import type { AppPointedRef } from "../shared/app.ts";
import { POINT_LIMITS } from "../shared/app-frame/point.ts";
import { SCREEN_PICK_LIMITS as LIMITS, screenPickWords, TYPED_ROLES, type ScreenElement, type ScreenPick, type ScreenSaid } from "../shared/screen-pick.ts";
import { clean, recordsBlock } from "./records-block.ts";

const coordinate = z.number().min(-LIMITS.coordinate).max(LIMITS.coordinate);
const size = z.number().min(0).max(LIMITS.coordinate);
const rect = z.object({ x: coordinate, y: coordinate, width: size, height: size }).strict();
const words = (limit: number) => z.string().max(limit * 2);
const element = z.object({
  role: words(LIMITS.role).optional(),
  subrole: words(LIMITS.role).optional(),
  title: words(LIMITS.text).optional(),
  description: words(LIMITS.text).optional(),
  value: words(LIMITS.text).optional(),
  rect,
}).strict();

const time = z.number().int().min(-LIMITS.duration).max(LIMITS.duration);
const pathIndex = z.number().int().min(0).max(LIMITS.path - 1);
const spoken = z.string().min(1).max(LIMITS.word * 2);
const said = z.object({
  text: z.string().min(1).max(LIMITS.said * 2),
  words: z.array(z.tuple([spoken, time, time, pathIndex.nullable()])).max(LIMITS.saidWords).optional(),
  marks: z.array(z.tuple([spoken, z.enum(["source", "destination", "target", "reference"]), pathIndex, pathIndex])).max(LIMITS.marks).optional(),
}).strict();

export const screenPickSchema = z.object({
  kind: z.literal("screen"),
  what: z.enum(["spot", "trail", "area"]),
  app: z.object({ name: words(LIMITS.app), bundleId: words(LIMITS.bundleId).optional() }).strict().optional(),
  windowTitle: words(LIMITS.window).optional(),
  display: z.object({ width: size, height: size }).strict(),
  point: z.object({ x: coordinate, y: coordinate }).strict(),
  area: rect.optional(),
  path: z.array(z.tuple([coordinate, coordinate, z.number().int().min(0).max(LIMITS.duration)])).min(2).max(LIMITS.path).optional(),
  element: element.optional(),
  startElement: element.optional(),
  pictureRect: rect.optional(),
  picture: z.string().min(1).max(LIMITS.picture).optional(),
  note: z.string().max(POINT_LIMITS.note * 2).optional(),
  said: said.optional(),
}).strict().refine((pick) => (pick.what === "trail") === Boolean(pick.path) && (pick.what === "area") === Boolean(pick.area));

const NOTE = "While writing this message the person pointed at their own screen, outside OpenMausBot. Each picture named is attached: the display as they saw it (or the picture crop specified below), with the pointer's path drawn as a line that is red where it started and turns amber toward where it was let go, or a pointer mark at a spot they held still; for an area they marked, just that area with nothing drawn on it. Places are display points from the display's top left. The app may have changed since.";

const pt = (value: number) => Math.round(value);

function described(found: ScreenElement | undefined): string {
  if (!found) return "";
  const typed = [found.role, found.subrole].some((role) => role && TYPED_ROLES.has(role));
  const parts = [
    found.role ? `role ${clean(found.role, LIMITS.role)}` : "",
    found.subrole ? `subrole ${clean(found.subrole, LIMITS.role)}` : "",
    found.title ? `title: ${clean(found.title, LIMITS.text)}` : "",
    found.description ? `description: ${clean(found.description, LIMITS.text)}` : "",
    // Security: what the person typed in a field, or a password, is never handed on even if a sender included it.
    found.value && !typed ? `value: ${clean(found.value, LIMITS.text)}` : "",
    `box x ${pt(found.rect.x)}, y ${pt(found.rect.y)}, ${pt(found.rect.width)}×${pt(found.rect.height)}`,
  ].filter(Boolean);
  return parts.join(", ");
}

const MARK_WORDS = { source: "the move's start", destination: "the move's end", target: "what it points at", reference: "another place it points at" } as const;

/** What the person said while drawing, from their own Mac's speech model: it is their words, but heard by a machine, so
 * it stays inside the records with the rest. */
function spokenLine(spoken: ScreenSaid | undefined): string {
  if (!spoken) return "";
  const words = spoken.words?.length
    ? `; words as said (word@path point, by index from 0): ${spoken.words.map(([word, , , at]) => `${clean(word, LIMITS.word)}${at === null ? "" : `@${at}`}`).join(" ")}`
    : "";
  const marks = spoken.marks?.length
    ? `; pointing words: ${spoken.marks.map(([word, kind, from, to]) => `“${clean(word, LIMITS.word)}” is ${MARK_WORDS[kind]}, path points ${from}–${to}`).join(", ")}`
    : "";
  return `; said while pointing: “${clean(spoken.text, LIMITS.said)}”${words}${marks}`;
}

function line(pick: ScreenPick, number: number): string {
  const app = pick.app ? `app: ${clean(pick.app.name, LIMITS.app) || "(unknown)"}${pick.app.bundleId ? ` (${clean(pick.app.bundleId, LIMITS.bundleId)})` : ""}` : "app: (unknown)";
  const window = pick.windowTitle && clean(pick.windowTitle, LIMITS.window) ? `; window: “${clean(pick.windowTitle, LIMITS.window)}”` : "";
  const display = `${pt(pick.display.width)}×${pt(pick.display.height)} display`;
  const at = pick.area
    ? `area x ${pt(pick.area.x)}, y ${pt(pick.area.y)}, ${pt(pick.area.width)}×${pt(pick.area.height)}`
    : `let go at x ${pt(pick.point.x)}, y ${pt(pick.point.y)}`;
  const path = pick.path ? `; path (x, y, ms): ${pick.path.map(([x, y, ms]) => `${pt(x)},${pt(y)},${ms}`).join(" ")}` : "";
  const end = described(pick.element);
  const start = described(pick.startElement);
  const picture = pick.picture ? `; picture: ${clean(pick.picture, LIMITS.picture)}${pick.pictureRect ? `; picture crop: x ${pt(pick.pictureRect.x)}, y ${pt(pick.pictureRect.y)}, ${pt(pick.pictureRect.width)}×${pt(pick.pictureRect.height)} display points` : ""}` : "";
  const kind = pick.what === "trail" ? "a trail drawn" : pick.what === "area" ? "an area marked" : "a spot held";
  const there = pick.what === "trail" ? "where it ended" : pick.what === "area" ? "at its middle" : "there";
  return `${number}. ${kind} on a ${display}, ${at}${path}; ${app}${window}${start ? `; element where it started: ${start}` : ""}${end ? `; element ${there}: ${end}` : ""}${picture}${spokenLine(pick.said)}`;
}

/** The screen picks of one message, numbered as their chips are across the whole message. */
export function screenBlock(picks: ReadonlyArray<{ pick: ScreenPick; number: number }>): string {
  const notes = picks.flatMap(({ pick, number }) => (pick.note?.trim() ? [`${number}. ${clean(pick.note, POINT_LIMITS.note)}`] : []));
  return [
    NOTE,
    recordsBlock("the person's screen, describing what they pointed at", picks.map(({ pick, number }) => line(pick, number))),
    ...(notes.length ? ["The person's notes on those parts, by number:", ...notes] : []),
  ].join("\n");
}

/** The chip on the person's message: the element's words and the app, else the kind of mark and the app. */
export function screenRef(pick: ScreenPick): AppPointedRef {
  const app = pick.app ? clean(pick.app.name, 40) : "";
  const named = pick.what === "area" ? "" : clean(screenPickWords(pick.element), POINT_LIMITS.label);
  const label = named ? `“${named}”` : pick.what === "trail" ? "a trail" : pick.what === "area" ? "an area" : "a spot";
  return { appId: "", label: app ? `${label} in ${app}` : label, ...(pick.picture ? { picture: pick.picture } : {}) };
}
