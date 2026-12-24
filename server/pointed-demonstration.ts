// A screen recording the person made on their own Mac, handed to the bot with their message. Every word in it is
// another app's (window titles, element labels), typed into another app, or a machine's hearing of the person, so it
// reaches the model only inside a records block.
import { z } from "zod";

import type { AppPointedRef } from "../shared/app.ts";
import { POINT_LIMITS } from "../shared/app-frame/point.ts";
import { DEMONSTRATION_LIMITS as LIMITS, demonstrationClock, type DemonstrationPick, type DemonstrationStep } from "../shared/demonstration.ts";
import { clean, recordsBlock } from "./records-block.ts";

const words = (limit: number) => z.string().max(limit * 2);
const coordinate = z.number().min(-LIMITS.coordinate).max(LIMITS.coordinate);
const size = z.number().min(0).max(LIMITS.coordinate);

const step = z.object({
  kind: z.enum(["click", "type", "key", "scroll", "app", "point", "mark"]),
  at: z.number().int().min(0).max(LIMITS.duration),
  app: words(LIMITS.app).optional(),
  window: words(LIMITS.window).optional(),
  text: words(LIMITS.text).optional(),
  role: words(LIMITS.role).optional(),
  x: coordinate.optional(),
  y: coordinate.optional(),
  picture: z.string().min(1).max(LIMITS.picture).optional(),
}).strict();

export const demonstrationPickSchema = z.object({
  kind: z.literal("demonstration"),
  duration: z.number().int().min(0).max(LIMITS.duration),
  display: z.object({ width: size, height: size }).strict(),
  steps: z.array(step).max(LIMITS.steps),
  narration: z.string().max(LIMITS.narration * 2).optional(),
  note: z.string().max(POINT_LIMITS.note * 2).optional(),
}).strict().refine((pick) => pick.steps.filter((each) => each.picture).length <= LIMITS.pictures);

const NOTE = "While writing this message the person recorded their own screen, outside OpenMausBot, and attached frames from the recording. Each step below is something they did, at its time into the recording; a step that names a picture has that frame attached, with a ring where they clicked and any trail they drew. Places are display points from the display's top left.";

const KIND_WORDS: Record<DemonstrationStep["kind"], string> = {
  click: "clicked",
  type: "typed",
  key: "pressed",
  scroll: "scrolled",
  app: "switched to",
  point: "pointed with a trail at",
  mark: "pointed at",
};

const pt = (value: number) => Math.round(value);
const counted = (count: number) => `${count} ${count === 1 ? "step" : "steps"}`;

/** Security: what was typed into a password field is never handed on, even if a sender included it. */
const hidden = (each: DemonstrationStep) => each.kind === "type" && each.role === "AXSecureTextField";

function stepLine(each: DemonstrationStep): string {
  const text = hidden(each) ? "(hidden)" : each.text ? clean(each.text, LIMITS.text) : "";
  const role = each.role ? ` (${clean(each.role, LIMITS.role)})` : "";
  const what = each.kind === "app" ? clean(each.app ?? "", LIMITS.app) || "another app" : text ? `“${text}”${role}` : role.trim() || "";
  const where = each.x !== undefined && each.y !== undefined ? ` at x ${pt(each.x)}, y ${pt(each.y)}` : "";
  const app = each.kind !== "app" && each.app ? `; app: ${clean(each.app, LIMITS.app)}` : "";
  const window = each.window && clean(each.window, LIMITS.window) ? `; window: “${clean(each.window, LIMITS.window)}”` : "";
  const picture = each.picture ? `; picture: ${clean(each.picture, LIMITS.picture)}` : "";
  return ` ${demonstrationClock(each.at)} ${KIND_WORDS[each.kind]}${what ? ` ${what}` : ""}${where}${app}${window}${picture}`;
}

function lines(pick: DemonstrationPick, number: number): string[] {
  const head = `${number}. a recording of ${demonstrationClock(pick.duration)} on a ${pt(pick.display.width)}×${pt(pick.display.height)} display, ${counted(pick.steps.length)}`;
  const said = pick.narration?.trim() ? [`said while recording: “${clean(pick.narration, LIMITS.narration)}”`] : [];
  return [head, ...pick.steps.map((each) => `${number}.${stepLine(each)}`), ...said.map((line) => `${number}. ${line}`)];
}

/** The recordings of one message, numbered as their chips are across the whole message. */
export function demonstrationBlock(picks: ReadonlyArray<{ pick: DemonstrationPick; number: number }>): string {
  const notes = picks.flatMap(({ pick, number }) => (pick.note?.trim() ? [`${number}. ${clean(pick.note, POINT_LIMITS.note)}`] : []));
  return [
    NOTE,
    recordsBlock("the person's screen recording, describing what they did", picks.flatMap(({ pick, number }) => lines(pick, number))),
    ...(notes.length ? ["The person's notes on those recordings, by number:", ...notes] : []),
  ].join("\n");
}

/** The chip on the person's message: how long it ran and how many steps it has. */
export function demonstrationRef(pick: DemonstrationPick): AppPointedRef {
  const picture = pick.steps.find((each) => each.picture)?.picture;
  return { appId: "", label: clean(`A recording, ${demonstrationClock(pick.duration)}, ${counted(pick.steps.length)}`, 200), ...(picture ? { picture } : {}) };
}
