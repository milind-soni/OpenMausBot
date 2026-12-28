// Editing a page's artboards by hand. The host sends the editor's script to the page only when it is first needed; from
// then on the two speak in the messages below.
//
//   host → frame  mausbot/design-tools { source }          installs the editor (once)
//                 mausbot/design-edit  { on }               starts and stops editing
//                 mausbot/design-do    { do, … }            one command: DesignCommand
//                 mausbot/design-read  { id, what, … }      asks for the artboards, their fonts or a picture
//   frame → host  mausbot/design-state { state }            what is selected and what there is
//                 mausbot/design-ended {}                   Escape with nothing selected
//                 mausbot/design-answer { id, … }           the answer to a design-read
//
// Security: the page's own scripts can post the same messages, so everything here is the page's word. The host takes
// it from the frame's own window only, clips every field, and gives the text to a model only inside a records block.
import { POINT_LIMITS, readPart, type PointedPart } from "./point.ts";

export const DESIGN_TOOLS_METHOD = "mausbot/design-tools";
export const DESIGN_EDIT_METHOD = "mausbot/design-edit";
export const DESIGN_DO_METHOD = "mausbot/design-do";
export const DESIGN_READ_METHOD = "mausbot/design-read";
export const DESIGN_STATE_METHOD = "mausbot/design-state";
export const DESIGN_ENDED_METHOD = "mausbot/design-ended";
export const DESIGN_ANSWER_METHOD = "mausbot/design-answer";

export const DESIGN_LIMITS = {
  /** UTF-8 bytes of a page saved from hand edits; pictures the person adds are part of it. */
  pageBytes: 2 * 1024 * 1024,
  changes: 60,
  change: 400,
  layers: 400,
  layerName: 60,
  text: 4_000,
  /** One artboard's HTML as it goes to the bot, in characters. */
  html: 48_000,
  fonts: 24,
  tweaks: 24,
  /** Layers named to the bot when the person asks about what they have selected. */
  parts: 12,
} as const;

export const DESIGN_TOOLS = ["select", "hand", "text", "artboard", "note", "pencil", "rectangle", "ellipse", "line", "arrow"] as const;
export type DesignTool = (typeof DESIGN_TOOLS)[number];
export type DesignAlign = "left" | "center" | "right" | "top" | "middle" | "bottom";

/** The CSS properties the panel sets. */
export const DESIGN_PROPS = [
  "color", "background-color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-decoration-line",
  "width", "height", "padding", "gap", "border-radius", "border-width", "border-color", "border-style", "opacity",
] as const;
export type DesignProp = (typeof DESIGN_PROPS)[number];

export type DesignCommand =
  | { do: "undo" | "redo" | "duplicate" | "remove" | "group" | "ungroup" | "guides" | "newPage" | "removePage" }
  | { do: "style"; props: Partial<Record<DesignProp, string>> }
  | { do: "text" | "name"; value: string }
  | { do: "place"; x?: number; y?: number }
  | { do: "tweak"; name: string; value: string }
  | { do: "free"; on: boolean }
  | { do: "flip"; axis: "x" | "y" }
  | { do: "align"; to: DesignAlign }
  | { do: "select"; layer: number; add?: boolean }
  | { do: "tool"; tool: DesignTool }
  | { do: "image"; src: string; width: number; height: number };

export type DesignRead =
  | { what: "boards"; whole?: boolean }
  | { what: "fonts" }
  /** The selected layers, described as a pointed part is. */
  | { what: "parts" }
  | { what: "picture"; board: number; type: "image/png" | "image/jpeg"; fontCss?: string };

export interface DesignLayer {
  id: number;
  depth: number;
  name: string;
  kind: "artboard" | "note" | "drawing" | "text" | "image" | "box";
  selected: boolean;
}

export interface DesignSelection {
  kind: DesignLayer["kind"];
  /** An artboard's name; "" for anything else. */
  name: string;
  /** The words of a layer that holds nothing but text; null otherwise. */
  text: string | null;
  free: boolean;
  /** Whether the layer lays its children out in a row, a column or a grid. */
  layout: boolean;
  group: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** #rrggbb, or "" for none. */
  color: string;
  fill: string;
  borderColor: string;
  /** Text against what is behind it; null when a picture or a gradient is. */
  contrast: number | null;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  italic: boolean;
  underline: boolean;
  lineHeight: number;
  textAlign: string;
  padding: number;
  gap: number;
  radius: number;
  borderWidth: number;
  opacity: number;
}

/** A control the bot declared for the whole design, in `<script type="application/json" data-tweaks>`: each sets one CSS
 * variable. A switch is a choice of two. */
export interface DesignTweak {
  /** The CSS variable, "--accent". */
  name: string;
  label: string;
  type: "color" | "range" | "choice" | "switch";
  value: string;
  /** Colours to offer, the choices, or a switch's on and off. */
  options: Array<{ label: string; value: string }>;
  min: number;
  max: number;
  step: number;
  unit: string;
}

export interface DesignState {
  tool: DesignTool;
  guides: boolean;
  tweaks: DesignTweak[];
  layers: DesignLayer[];
  count: number;
  selection: DesignSelection | null;
  fonts: string[];
  undo: boolean;
  redo: boolean;
  /** Steps made so far; it moves with every edit, undo and redo, so a new number means something to save. */
  revision: number;
}

/** A page or a section of the canvas, in document order. */
export interface DesignGroup {
  kind: "page" | "section";
  name: string;
  /** Which of the canvas's own groups this was when editing began; null for one the person added. */
  from: number | null;
  /** The page a section is on, by its place in the same list. */
  in: number | null;
}

/** One thing that lies on the canvas: an artboard, a note or a drawing. */
export interface DesignBoard {
  kind: "artboard" | "note" | "drawing";
  /** The section or page it is in, by its place in the answer's `groups`. */
  in: number | null;
  name: string;
  /** Which of the page's own this was when editing began; null for one the person added. */
  from: number | null;
  html: string;
}

export type DesignAnswer =
  /** `tweaks`: the words of the page's tweak stylesheet, "" for none. */
  | { what: "boards"; boards: DesignBoard[]; groups: DesignGroup[]; tweaks: string; changes: string[]; revision: number; page?: string }
  | { what: "parts"; parts: PointedPart[] }
  | { what: "fonts"; sheets: string[]; faces: Array<{ family: string; weight: string; style: string; range: string }> }
  /** `width` and `height` in the design's own px; `pixels` is what the picture holds. */
  | { what: "picture"; url: string; width: number; height: number; pixels: { width: number; height: number } }
  | { what: "failed" };

const message = (method: string, params: Record<string, unknown>) => ({ jsonrpc: "2.0" as const, method, params });
export const designToolsMessage = (source: string, name: "design" | "draw" = "design") => message(DESIGN_TOOLS_METHOD, { source, name });
export const designEditMessage = (on: boolean) => message(DESIGN_EDIT_METHOD, { on });
export const designDoMessage = (command: DesignCommand) => message(DESIGN_DO_METHOD, { ...command });
export const designReadMessage = (id: string, read: DesignRead) => message(DESIGN_READ_METHOD, { id, ...read });

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const words = (value: unknown, limit: number): string => (typeof value === "string" ? value.slice(0, limit) : "");
const line = (value: unknown, limit: number): string => words(value, limit * 4).replace(/\s+/g, " ").trim().slice(0, limit);
const amount = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? Math.min(1e6, Math.max(-1e6, value)) : 0);
const HEX = /^#[0-9a-f]{6}$/;
const hex = (value: unknown): string => (typeof value === "string" && HEX.test(value) ? value : "");
const oneOf = <T extends string>(value: unknown, list: readonly T[], otherwise: T): T => (list.includes(value as T) ? value as T : otherwise);
const KINDS: ReadonlyArray<DesignLayer["kind"]> = ["artboard", "note", "drawing", "text", "image", "box"];
const TWEAKS: ReadonlyArray<DesignTweak["type"]> = ["color", "range", "choice", "switch"];
const TWEAK_NAME = /^--[a-zA-Z][\w-]{0,60}$/;
const place = (value: unknown): number | null => (Number.isInteger(value) && (value as number) >= 0 ? value as number : null);

function heardFrom(event: { source: unknown; data: unknown }, frame: unknown, method: string): Json | null {
  if (frame === null || frame === undefined || event.source !== frame) return null;
  const data = event.data;
  return isRecord(data) && data.jsonrpc === "2.0" && data.method === method && data.id === undefined && isRecord(data.params) ? data.params : null;
}

function readSelection(value: unknown): DesignSelection | null {
  if (!isRecord(value)) return null;
  return {
    kind: oneOf(value.kind, KINDS, "box"), name: line(value.name, DESIGN_LIMITS.layerName), text: typeof value.text === "string" ? words(value.text, DESIGN_LIMITS.text) : null,
    free: value.free === true, layout: value.layout === true, group: value.group === true,
    x: amount(value.x), y: amount(value.y), width: amount(value.width), height: amount(value.height),
    color: hex(value.color), fill: hex(value.fill), borderColor: hex(value.borderColor), contrast: typeof value.contrast === "number" ? amount(value.contrast) : null,
    fontFamily: line(value.fontFamily, 80), fontSize: amount(value.fontSize), fontWeight: amount(value.fontWeight), italic: value.italic === true, underline: value.underline === true,
    lineHeight: amount(value.lineHeight), textAlign: oneOf(value.textAlign, ["left", "center", "right", "justify"], "left"),
    padding: amount(value.padding), gap: amount(value.gap), radius: amount(value.radius), borderWidth: amount(value.borderWidth), opacity: amount(value.opacity),
  };
}

function readTweak(value: Json): DesignTweak | null {
  const label = line(value.label, 60);
  if (typeof value.name !== "string" || !TWEAK_NAME.test(value.name) || !label) return null;
  const options = (Array.isArray(value.options) ? value.options : []).slice(0, 12).filter(isRecord).map((option) => ({ label: line(option.label, 40), value: line(option.value, 120) })).filter((option) => option.value);
  return { name: value.name, label, type: oneOf(value.type, TWEAKS, "choice"), value: line(value.value, 120), options, min: amount(value.min), max: amount(value.max), step: amount(value.step), unit: line(value.unit, 8) };
}

export function readDesignState(event: { source: unknown; data: unknown }, frame: unknown): DesignState | null {
  const state = heardFrom(event, frame, DESIGN_STATE_METHOD);
  if (!state || !Array.isArray(state.layers)) return null;
  const layers = state.layers.slice(0, DESIGN_LIMITS.layers).filter(isRecord).map((layer): DesignLayer => ({
    id: amount(layer.id), depth: Math.min(12, Math.max(0, amount(layer.depth))), name: line(layer.name, DESIGN_LIMITS.layerName), kind: oneOf(layer.kind, KINDS, "box"), selected: layer.selected === true,
  }));
  return {
    tool: oneOf(state.tool, DESIGN_TOOLS, "select"), guides: state.guides === true,
    tweaks: (Array.isArray(state.tweaks) ? state.tweaks : []).slice(0, DESIGN_LIMITS.tweaks).filter(isRecord).flatMap((tweak) => readTweak(tweak) ?? []), layers, count: amount(state.count), selection: readSelection(state.selection),
    fonts: (Array.isArray(state.fonts) ? state.fonts : []).slice(0, DESIGN_LIMITS.fonts).map((font) => line(font, 80)).filter(Boolean),
    undo: state.undo === true, redo: state.redo === true, revision: amount(state.revision),
  };
}

export const readDesignEnded = (event: { source: unknown; data: unknown }, frame: unknown): boolean => heardFrom(event, frame, DESIGN_ENDED_METHOD) !== null;

const PICTURE = /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/;

/** The answer to the read named `id`; null for any other message. */
export function readDesignAnswer(event: { source: unknown; data: unknown }, frame: unknown, id: string): DesignAnswer | null {
  const answer = heardFrom(event, frame, DESIGN_ANSWER_METHOD);
  if (!answer || answer.id !== id) return null;
  if (answer.what === "boards" && Array.isArray(answer.boards)) {
    const boards = answer.boards.slice(0, 600).filter(isRecord).map((board): DesignBoard => ({
      kind: oneOf(board.kind, ["artboard", "note", "drawing"], "artboard"), in: place(board.in), name: line(board.name, DESIGN_LIMITS.layerName), from: place(board.from), html: typeof board.html === "string" ? board.html : "",
    }));
    const changes = (Array.isArray(answer.changes) ? answer.changes : []).slice(0, DESIGN_LIMITS.changes).map((change) => line(change, DESIGN_LIMITS.change)).filter(Boolean);
    const groups = (Array.isArray(answer.groups) ? answer.groups : []).slice(0, 240).filter(isRecord).map((group): DesignGroup => ({
      kind: oneOf(group.kind, ["page", "section"], "section"), name: line(group.name, DESIGN_LIMITS.layerName), from: place(group.from), in: place(group.in),
    }));
    return { what: "boards", boards, groups, tweaks: words(answer.tweaks, 20_000), changes, revision: amount(answer.revision), ...(typeof answer.page === "string" ? { page: answer.page } : {}) };
  }
  if (answer.what === "parts" && Array.isArray(answer.parts)) return { what: "parts", parts: answer.parts.slice(0, DESIGN_LIMITS.parts).flatMap((part) => readPart(part) ?? []) };
  if (answer.what === "fonts" && Array.isArray(answer.sheets) && Array.isArray(answer.faces)) {
    return {
      what: "fonts", sheets: answer.sheets.slice(0, 12).map((sheet) => words(sheet, 2_000)).filter(Boolean),
      faces: answer.faces.slice(0, 200).filter(isRecord).map((face) => ({ family: line(face.family, 80), weight: line(face.weight, 20), style: line(face.style, 20), range: words(face.range, 2_000) })),
    };
  }
  if (answer.what === "picture" && typeof answer.url === "string" && PICTURE.test(answer.url)) {
    const pixels = isRecord(answer.pixels) ? answer.pixels : {};
    return { what: "picture", url: answer.url, width: amount(answer.width), height: amount(answer.height), pixels: { width: amount(pixels.width), height: amount(pixels.height) } };
  }
  return { what: "failed" };
}

/** The artboard's words on the chip that asks the bot to build it. */
export const designChipText = (name: string): string => line(name, POINT_LIMITS.label);
