import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { HOME_WIDGET_ID, HOME_WIDGET_LIMITS, HOME_WIDGET_SIZES, type HomeWidget } from "../../shared/home-widget.ts";
import { writeFileAtomic } from "../atomic.ts";

const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export const homeWidgetsFile = (dataDir: string) => join(dataDir, "home-widgets.json");

export type PinInput = Pick<HomeWidget, "botId" | "threadId" | "title" | "size" | "root"> & { id?: string };
export type PinResult = { ok: true; widget: HomeWidget; created: boolean } | { ok: false; status: 404 | 409; error: string };

export const NO_SUCH_HOME_WIDGET = "No widget of yours is pinned with that widget_id. Leave widget_id out to pin a new one.";

/** null when the file is there but isn't one this build reads. */
function readFile(file: string): HomeWidget[] | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  try {
    const parsed = JSON.parse(text) as { version?: unknown; widgets?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.widgets)) return null;
    return parsed.widgets.filter((widget): widget is HomeWidget => typeof widget?.id === "string" && HOME_WIDGET_ID.test(widget.id) &&
      typeof widget.botId === "string" && typeof widget.threadId === "string" && typeof widget.title === "string" &&
      HOME_WIDGET_SIZES.includes(widget.size) && typeof widget.root?.type === "string");
  } catch {
    return null;
  }
}

/** The widgets bots pinned for phones' home screens, in one small JSON file in the data folder. */
export class HomeWidgetStore {
  private widgets: HomeWidget[];
  private readonly file: string;
  /** False when the file was there but unreadable: it starts empty, and nothing is written over it. */
  readonly readable: boolean;

  constructor(dataDir: string) {
    this.file = homeWidgetsFile(dataDir);
    const read = readFile(this.file);
    this.readable = read !== null;
    this.widgets = read ?? [];
  }

  private save(): void {
    if (!this.readable) throw new Error("home-widgets.json can't be read, so nothing is written over it");
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, widgets: this.widgets }), { mode: 0o600 });
  }

  list(): readonly HomeWidget[] {
    return this.widgets;
  }

  get(id: string): HomeWidget | null {
    return this.widgets.find((widget) => widget.id === id) ?? null;
  }

  /** Replaces the bot's own widget `id` in place, keeping the chat it was made in, or pins a new one within the limits. */
  pin(input: PinInput, now = Date.now()): PinResult {
    const { id, botId, title, size, root } = input;
    if (id !== undefined) {
      const existing = this.get(id);
      if (!existing || existing.botId !== botId) return { ok: false, status: 404, error: NO_SUCH_HOME_WIDGET };
      const widget: HomeWidget = { ...existing, title, size, root, updatedAt: now };
      this.widgets = this.widgets.map((one) => (one.id === id ? widget : one));
      this.save();
      return { ok: true, widget, created: false };
    }
    if (this.widgets.filter((widget) => widget.botId === botId).length >= HOME_WIDGET_LIMITS.perBot) {
      return { ok: false, status: 409, error: `You already have ${HOME_WIDGET_LIMITS.perBot} pinned widgets, the most one bot may have. Replace one by passing its widget_id, or unpin one with unpin_widget first.` };
    }
    if (this.widgets.length >= HOME_WIDGET_LIMITS.total) {
      return { ok: false, status: 409, error: `This place already holds ${HOME_WIDGET_LIMITS.total} pinned widgets, the most it keeps. Replace one of yours by passing its widget_id, or ask the person to remove one they no longer use.` };
    }
    const widget: HomeWidget = {
      id: `hw${Array.from(randomBytes(16), (byte) => ALPHANUMERIC[byte % ALPHANUMERIC.length]).join("")}`,
      botId, threadId: input.threadId, title, size, root, createdAt: now, updatedAt: now,
    };
    this.widgets = [widget, ...this.widgets];
    this.save();
    return { ok: true, widget, created: true };
  }

  remove(id: string): HomeWidget | null {
    const widget = this.get(id);
    if (!widget) return null;
    this.widgets = this.widgets.filter((one) => one.id !== id);
    this.save();
    return widget;
  }

  /** The ids it removed. */
  removeForBot(botId: string): string[] {
    const ids = this.widgets.filter((widget) => widget.botId === botId).map((widget) => widget.id);
    if (!ids.length) return [];
    this.widgets = this.widgets.filter((widget) => widget.botId !== botId);
    this.save();
    return ids;
  }
}
