import { isShellCommandCall } from "../../../shared/tool-name.ts";
import type { WireToolDiff } from "../../../shared/wire.ts";
import { extractMcpImages, isOwnScreenToolName } from "../../mcp-tool-images.ts";
import { commandSummary, toolDetailPreview, toolDisplaySummary, toolResultPreview, toolTitleSummary } from "../../tool-summary.ts";
import { captureAcpEditDiff } from "./edit-diff.ts";
import type { ToolCallFields } from "./tool-call-details.ts";

export interface AcpToolDetailFields {
  title: string;
  summary?: string;
  displaySummary?: string;
  input?: string;
  diff?: WireToolDiff;
}

export type AcpToolUpdateEvent = {
  type: "item.updated";
  itemType: "tool";
  itemId: string;
} & AcpToolDetailFields;

function firstLocationPath(fields: ToolCallFields): string | undefined {
  if (Array.isArray(fields.locations)) {
    for (const loc of fields.locations as Array<{ path?: unknown } | null>) {
      if (typeof loc?.path === "string" && loc.path.trim()) return loc.path;
    }
  }
  if (Array.isArray(fields.content)) {
    for (const part of fields.content as Array<{ type?: unknown; path?: unknown } | null>) {
      if (part?.type === "diff" && typeof part.path === "string" && part.path.trim()) return part.path;
    }
  }
  return undefined;
}

const FILE_TARGET_KEYS = ["path", "file_path", "filePath", "target_file", "file", "uri", "filename", "notebook_path"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasFileTarget(rawInput: unknown): boolean {
  if (!isPlainObject(rawInput)) return false;
  return FILE_TARGET_KEYS.some((key) => typeof rawInput[key] === "string" && rawInput[key].trim().length > 0);
}

function acpCommandSummary({ kind, title, rawInput }: ToolCallFields): string | undefined {
  if (kind && kind !== "execute") return undefined;
  const command = commandSummary(rawInput) || undefined;
  return kind === "execute" || isShellCommandCall(title, command) ? command : undefined;
}

export function acpToolDetailFields(fields: ToolCallFields): AcpToolDetailFields {
  const summary = acpCommandSummary(fields);
  const displaySummary = toolDisplaySummary(fields);
  const title = toolTitleSummary(fields.title, summary);
  const locationPath = firstLocationPath(fields);
  const previewSource =
    locationPath && !hasFileTarget(fields.rawInput)
      ? isPlainObject(fields.rawInput)
        ? { ...fields.rawInput, path: locationPath }
        : fields.rawInput === undefined
          ? { path: locationPath }
          : fields.rawInput
      : fields.rawInput;
  const input = toolDetailPreview(previewSource) ?? (locationPath ? toolDetailPreview({ path: locationPath }) : undefined);
  return {
    title,
    ...(summary !== undefined ? { summary } : {}),
    ...(displaySummary !== undefined ? { displaySummary } : {}),
    ...(input !== undefined ? { input } : {}),
  };
}

function isTerminalStatus(status: string): boolean {
  return status === "completed" || status === "failed";
}

/** Tracks started ACP tool items so follow-up tool_call_update payloads enrich without downgrading or repeating after completion. */
export class AcpToolTracker {
  private readonly readWorkspace: boolean;
  constructor(readWorkspace = true) { this.readWorkspace = readWorkspace; }

  private readonly shown = new Map<string, { details: AcpToolDetailFields; status: string; kind?: string }>();
  private readonly diskReadAttempted = new Set<string>();

  private clear(itemId: string): void {
    this.shown.delete(itemId);
    this.diskReadAttempted.delete(itemId);
  }

  start(itemId: string, fields: ToolCallFields, cwd?: string): AcpToolDetailFields {
    this.diskReadAttempted.delete(itemId);
    const rawStatus = (fields as { status?: unknown }).status;
    const effectiveStatus = typeof rawStatus === "string" && rawStatus ? rawStatus : "pending";
    const terminal = isTerminalStatus(effectiveStatus);
    const base = acpToolDetailFields(fields);
    const diff = captureAcpEditDiff(fields, {
      cwd,
      allowDiskRead: this.readWorkspace && !terminal,
      status: effectiveStatus,
      onDiskRead: () => this.diskReadAttempted.add(itemId),
    });
    const details: AcpToolDetailFields = { ...base, ...(diff !== undefined ? { diff } : {}) };
    if (terminal) {
      this.clear(itemId);
    } else {
      this.shown.set(itemId, { details, status: effectiveStatus, kind: fields.kind });
    }
    return details;
  }

  update(
    itemId: string,
    fields: ToolCallFields,
    ended: ReadonlySet<string>,
    cwd?: string,
    status?: unknown,
  ): AcpToolUpdateEvent | null {
    if (ended.has(itemId)) {
      this.clear(itemId);
      return null;
    }
    const tracked = this.shown.get(itemId);
    if (!tracked) return null;
    const previous = tracked.details;
    if (typeof status === "string" && status) tracked.status = status;
    if (fields.kind) tracked.kind = fields.kind;
    const effectiveStatus = tracked.status;
    const terminal = isTerminalStatus(effectiveStatus);
    const candidate = acpToolDetailFields({ ...fields, kind: tracked.kind, title: fields.title ?? previous.title });
    const summary = candidate.summary ?? previous.summary;
    const displaySummary = candidate.displaySummary ?? previous.displaySummary;
    const input = candidate.input ?? previous.input;
    const title = candidate.summary
      ? candidate.title
      : previous.summary
        ? previous.title
        : candidate.title === "tool" && previous.title !== "tool"
          ? previous.title
          : candidate.title;
    let diff = previous.diff;
    if (diff === undefined && effectiveStatus !== "failed") {
      const allowDiskRead = this.readWorkspace && effectiveStatus === "pending" && !this.diskReadAttempted.has(itemId);
      const captured = captureAcpEditDiff(fields, {
        cwd,
        allowDiskRead,
        status: effectiveStatus,
        onDiskRead: () => this.diskReadAttempted.add(itemId),
      });
      if (captured !== undefined) diff = captured;
    }
    const unchanged =
      title === previous.title &&
      summary === previous.summary &&
      displaySummary === previous.displaySummary &&
      input === previous.input &&
      diff === previous.diff;
    if (terminal) this.clear(itemId);
    if (unchanged) return null;
    const next: AcpToolDetailFields = {
      title,
      ...(summary !== undefined ? { summary } : {}),
      ...(displaySummary !== undefined ? { displaySummary } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(diff !== undefined ? { diff } : {}),
    };
    if (!terminal) tracked.details = next;
    return { type: "item.updated", itemType: "tool", itemId, ...next };
  }
}

export type AcpToolEndEvent = { type: "item.completed" } & (
  | ({ itemType: "tool"; itemId: string | undefined; ok: boolean } & ReturnType<typeof toolResultPreview>)
  | { itemType: "assistant_image"; data: string; fromTool: true }
  | { itemType: "assistant_image"; data: string; alt: string }
);

function toolResultImages(update: { content?: unknown; rawOutput?: unknown }) {
  const fromContent = extractMcpImages(update.content);
  return fromContent.length ? fromContent : extractMcpImages(update.rawOutput);
}

/**
 * The events that end a finished tool item: its completion, then any images its result carries. An item already in
 * `ended` gets none, and an item that ends here joins it: ACP v1 lets an update name a tool call that already finished.
 * OpenMausBot's own computer/browser calls (named by this update or listed in `own.ids` when they started) add no images.
 * `made` reads the images the engine's own media tool made (the bot's, not a tool result's), counted like any it makes.
 */
export function acpToolEndEvents(
  update: { status?: unknown; rawOutput?: unknown; content?: unknown; title?: unknown },
  itemId: string | undefined,
  ended: Set<string>,
  own: { ids: Set<string>; servers: ReadonlySet<string> },
  made?: (update: { rawOutput?: unknown; content?: unknown }) => string[],
): AcpToolEndEvent[] {
  if (itemId !== undefined) {
    if (ended.has(itemId)) return [];
    ended.add(itemId);
  }
  const ownScreen = (itemId !== undefined && own.ids.delete(itemId)) || isOwnScreenToolName(update.title, own.servers);
  const madeImages = update.status === "failed" ? [] : made?.(update) ?? [];
  const imageEvents: AcpToolEndEvent[] = madeImages.length
    ? madeImages.map((data) => ({ type: "item.completed", itemType: "assistant_image", data, alt: "Generated image" }))
    : (ownScreen ? [] : toolResultImages(update)).map((img) => ({ type: "item.completed", itemType: "assistant_image", data: img.data, fromTool: true }));
  const content = Array.isArray(update.content) ? update.content.map(part => part?.type === "content" ? part.content : part) : update.content;
  const result = toolResultPreview(update.rawOutput ?? content, update.status !== "failed");
  if ((result.resultReceipt === "verified" || result.resultReceipt === "failed") && update.rawOutput != null && content !== undefined) {
    const other = toolResultPreview(content, update.status !== "failed");
    if (result.resultReceipt === "verified") result.resultReceipt = Array.isArray(content) && content.length > 1 ? undefined : other.resultReceipt ?? result.resultReceipt;
    else if (other.resultReceipt === "uncertain" || other.resultReceipt === "blocked" || other.resultReceipt === "pending") result.resultReceipt = other.resultReceipt;
    if (!result.resultReceipt) result.output = JSON.stringify({ result: result.output });
  }
  return [
    { type: "item.completed", itemType: "tool", itemId, ok: update.status !== "failed", ...result },
    ...imageEvents,
  ];
}
