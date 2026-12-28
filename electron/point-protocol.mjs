// Electron's side of the Pointer helper's stdin/stdout protocol (native/pointer/Sources/PointerCore/Wire.swift): one
// JSON object per line, points and rects in global display points from the top left of the main display.

import { isAbsolute } from "node:path";

export const POINTER_PROTOCOL = 3;
const TEXT_LIMIT = 200;
const LINE_LIMIT = 64 * 1024;
const PATH_LIMIT = 64;
const ICON = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const ICON_LIMIT = 48 * 1024;
const REASONS = new Set(["key", "escape", "modifier"]);
const SECURE = "AXSecureTextField";
/** Fields whose value is what the person typed: never shown, never sent (shared/screen-pick.ts TYPED_ROLES). */
const TYPED_ROLES = new Set(["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", SECURE]);

const finite = value => typeof value === "number" && Number.isFinite(value);
const text = value => (typeof value === "string" && value.trim() ? value.slice(0, TEXT_LIMIT) : undefined);
const record = value => typeof value === "object" && value !== null && !Array.isArray(value);

function point(value) {
  return record(value) && finite(value.x) && finite(value.y) ? { x: value.x, y: value.y } : null;
}

function rect(value) {
  if (!record(value) || ![value.x, value.y, value.width, value.height].every(finite) || value.width < 0 || value.height < 0) return null;
  return { x: value.x, y: value.y, width: value.width, height: value.height };
}

function app(value) {
  if (!record(value) || !text(value.name)) return null;
  return { name: text(value.name), ...(text(value.bundleId) ? { bundleId: text(value.bundleId) } : {}), ...(Number.isInteger(value.pid) ? { pid: value.pid } : {}) };
}

function element(value) {
  const box = record(value) ? rect(value.rect) : null;
  if (!box) return null;
  const described = { rect: box };
  for (const key of ["role", "subrole", "title", "description", "value"]) if (text(value[key])) described[key] = text(value[key]);
  // Security: what was typed in a field, or a password, is dropped even if a helper sent it.
  if (TYPED_ROLES.has(described.role) || TYPED_ROLES.has(described.subrole)) delete described.value;
  return described;
}

function path(value) {
  if (!Array.isArray(value) || value.length < 2 || value.length > PATH_LIMIT) return null;
  const points = value.map(each => (Array.isArray(each) && each.length === 3 && each.every(finite) && Number.isInteger(each[2]) && each[2] >= 0 ? [each[0], each[1], each[2]] : null));
  return points.every(Boolean) ? points : null;
}

const WHATS = new Set(["spot", "trail", "area"]);

function capture(value) {
  const at = point(value.point), display = rect(value.display);
  if (!Number.isInteger(value.id) || !at || !display || !WHATS.has(value.what)) return null;
  const trail = value.what === "trail" ? path(value.path) : null;
  if (value.what === "trail" && !trail) return null;
  const area = value.what === "area" ? rect(value.area) : null;
  if (value.what === "area" && !(area?.width > 0 && area.height > 0)) return null;
  return {
    type: "capture", id: value.id, what: value.what, point: at, display,
    ...(trail ? { path: trail } : {}),
    ...(area ? { area } : {}),
    ...(app(value.app) ? { app: app(value.app) } : {}),
    ...(element(value.element) ? { element: element(value.element) } : {}),
    ...(element(value.startElement) ? { startElement: element(value.startElement) } : {}),
    ...(text(value.windowTitle) ? { windowTitle: text(value.windowTitle) } : {}),
    ...(typeof value.icon === "string" && value.icon.length <= ICON_LIMIT && ICON.test(value.icon) ? { icon: value.icon } : {}),
  };
}

function picture(value) {
  if (!Number.isInteger(value.id)) return null;
  if (value.error === "no-access" || value.error === "failed") return { type: "picture", id: value.id, error: value.error };
  if (typeof value.file !== "string" || !isAbsolute(value.file) || !Number.isInteger(value.width) || !Number.isInteger(value.height)) return null;
  return { type: "picture", id: value.id, file: value.file, width: value.width, height: value.height };
}

/** One line from the helper as an event, or null when it is not one this side knows. */
export function parsePointerLine(line) {
  if (typeof line !== "string" || !line.trim() || line.length > LINE_LIMIT) return null;
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!record(value)) return null;
  switch (value.type) {
    case "ready":
      return value.protocol === POINTER_PROTOCOL ? { type: "ready", accessibility: value.accessibility === true, screenRecording: value.screenRecording === true } : null;
    case "access":
      return { type: "access", accessibility: value.accessibility === true };
    case "screen-access":
      return { type: "screen-access", screenRecording: value.screenRecording === true };
    case "hold":
    case "needs-access":
      return point(value.point) ? { type: value.type, point: point(value.point) } : null;
    case "capture":
      return capture(value);
    case "picture":
      return picture(value);
    case "cancel":
      return REASONS.has(value.reason) ? { type: "cancel", reason: value.reason } : null;
    case "escape":
    case "triple-tap":
    case "allow":
      return { type: value.type };
    case "log":
      return text(value.message) ? { type: "log", message: text(value.message) } : null;
    case "recording":
      if (value.state === "started") return finite(value.at) ? { type: "recording", state: "started", at: value.at } : null;
      if (value.state === "failed") return { type: "recording", state: "failed", reason: value.reason === "no-access" ? "no-access" : "failed" };
      return value.state === "stop-asked" ? { type: "recording", state: "stop-asked" } : null;
    case "recorded":
      return typeof value.directory === "string" && isAbsolute(value.directory) ? { type: "recorded", directory: value.directory, ok: value.ok === true } : null;
    case "voice":
    case "trail":
    case "voice-model":
    case "transcript":
      return voiceEvent(value);
    default:
      return null;
  }
}

/** A command for the helper, as its line. */
export function pointerCommand(type, fields = {}) {
  return `${JSON.stringify({ ...fields, type })}\n`;
}

const local = (rect, display) => ({ ...rect, x: rect.x - display.x, y: rect.y - display.y });
const localElement = (found, display) => (found ? { ...found, rect: local(found.rect, display) } : undefined);

/** A capture as the `screen` pointed item a send carries (shared/screen-pick.ts): places counted from the top left of
 * its display. The picture's name is added once it is attached; an area's picture is the area alone. */
export function screenPick(event) {
  const { display } = event;
  return {
    kind: "screen", what: event.what,
    ...(event.app ? { app: { name: event.app.name, ...(event.app.bundleId ? { bundleId: event.app.bundleId } : {}) } } : {}),
    ...(event.windowTitle ? { windowTitle: event.windowTitle } : {}),
    display: { width: display.width, height: display.height },
    point: { x: event.point.x - display.x, y: event.point.y - display.y },
    ...(event.path ? { path: event.path.map(([x, y, ms]) => [x - display.x, y - display.y, ms]) } : {}),
    ...(event.area ? { area: local(event.area, display), pictureRect: local(event.area, display) } : {}),
    ...(event.element ? { element: localElement(event.element, display) } : {}),
    ...(event.startElement ? { startElement: localElement(event.startElement, display) } : {}),
  };
}

/** shared/screen-pick.ts SCREEN_PICK_LIMITS: what a send may carry (point-protocol.test.mjs keeps them equal). */
export const SAID_LIMITS = Object.freeze({ said: 4_000, saidWords: 600, word: 64, marks: 8 });
const KINDS = new Set(["source", "destination", "target", "reference"]);
const whole = (value) => Number.isInteger(value) && value >= -600_000 && value <= 600_000;
const word = (value) => (typeof value === "string" && value.length > 0 && value.length <= SAID_LIMITS.word ? value : null);

/** What a local model heard: its text, each word `[text, startMs, endMs, path point or null]` on the trail's clock,
 * and the pointing words `[word, kind, from point, to point]`. */
export function said(value) {
  if (!record(value) || typeof value.text !== "string" || !value.text.trim()) return null;
  const words = Array.isArray(value.words) ? value.words.slice(0, SAID_LIMITS.saidWords).filter((each) => Array.isArray(each) && each.length === 4
    && word(each[0]) && whole(each[1]) && whole(each[2]) && (each[3] === null || (Number.isInteger(each[3]) && each[3] >= 0 && each[3] < PATH_LIMIT))) : [];
  const marks = Array.isArray(value.marks) ? value.marks.slice(0, SAID_LIMITS.marks).filter((each) => Array.isArray(each) && each.length === 4
    && word(each[0]) && KINDS.has(each[1]) && [each[2], each[3]].every((at) => Number.isInteger(at) && at >= 0 && at < PATH_LIMIT)) : [];
  return { text: Array.from(value.text.trim()).slice(0, SAID_LIMITS.said).join(""), words, marks };
}

function voiceEvent(value) {
  switch (value.type) {
    case "voice":
      return { type: "voice", available: value.available === true };
    case "trail":
      return finite(value.at) && finite(value.startedAt) ? { type: "trail", at: value.at, startedAt: value.startedAt } : null;
    case "voice-model":
      return text(value.model) && ["loading", "ready", "failed"].includes(value.state)
        ? { type: "voice-model", model: text(value.model), state: value.state, ...(finite(value.ms) ? { ms: value.ms } : {}) } : null;
    case "transcript": {
      if (!Number.isInteger(value.job) || value.job <= 0) return null;
      if (typeof value.error === "string") return { type: "transcript", job: value.job, error: value.error.slice(0, 40) };
      if (value.text === "") return { type: "transcript", job: value.job, text: "", words: [], marks: [] };
      const heard = said(value);
      return heard ? { type: "transcript", job: value.job, ...heard } : null;
    }
    default:
      return null;
  }
}
