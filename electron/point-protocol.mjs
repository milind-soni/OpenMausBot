// Electron's side of the Pointer helper's stdin/stdout protocol (native/pointer/Sources/PointerCore/Wire.swift): one
// JSON object per line, points and rects in global display points from the top left of the main display.

export const POINTER_PROTOCOL = 1;
const TEXT_LIMIT = 200;
const LINE_LIMIT = 64 * 1024;
const REASONS = new Set(["key", "escape", "modifier"]);
const SOURCES = new Set(["accessibility", "pointer"]);
const SECURE = "AXSecureTextField";
/** Fields whose value is what the person typed: a label never shows it. */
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
  // Security: a password field's value is dropped even if a helper sent one.
  if (described.role === SECURE || described.subrole === SECURE) delete described.value;
  return described;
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
    case "hold":
    case "needs-access":
      return point(value.point) ? { type: value.type, point: point(value.point) } : null;
    case "point": {
      const at = point(value.point), box = rect(value.rect);
      if (!at || !box || !SOURCES.has(value.source)) return null;
      return {
        type: "point", point: at, rect: box, source: value.source,
        ...(app(value.app) ? { app: app(value.app) } : {}),
        ...(element(value.element) ? { element: element(value.element) } : {}),
        ...(text(value.windowTitle) ? { windowTitle: text(value.windowTitle) } : {}),
      };
    }
    case "cancel":
      return REASONS.has(value.reason) ? { type: "cancel", reason: value.reason } : null;
    case "escape":
    case "triple-tap":
    case "allow":
      return { type: value.type };
    case "log":
      return text(value.message) ? { type: "log", message: text(value.message) } : null;
    default:
      return null;
  }
}

/** A command for the helper, as its line. */
export function pointerCommand(type, fields = {}) {
  return `${JSON.stringify({ ...fields, type })}\n`;
}

/** What the input names the pointed thing by: its title, else its description, else its value unless it is typed text,
 * else nothing. */
export function pointedLabel(event) {
  const shown = event?.element ?? {};
  const typed = TYPED_ROLES.has(shown.role) || TYPED_ROLES.has(shown.subrole);
  const found = shown.title ?? shown.description ?? (typed ? undefined : shown.value) ?? "";
  const line = String(found).replace(/[\p{Cc}\s]+/gu, " ").trim();
  return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}
