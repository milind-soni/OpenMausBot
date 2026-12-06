// Opt-in macOS visible browser lanes: places up to two bot-owned Chrome windows side by side on a selected display
// without stealing focus from the person's foreground app, verifies cleanup before returning a slot, and stops both
// lanes on full desktop takeover.
import { execFile } from "node:child_process";

export interface MacWindowBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MacDisplayInfo {
  id: string;
  name: string;
  primary: boolean;
  scale: number;
  visibleFrame: MacWindowBounds;
}

export interface MacWindowSlot {
  readonly slotIndex: number;
  readonly key: string;
  readonly display: MacDisplayInfo;
  readonly bounds: MacWindowBounds;
  release(verifyCleanup?: () => Promise<boolean> | boolean): Promise<boolean>;
}

type Run = (file: string, args: string[], timeoutMs: number) => Promise<string>;

const runOsascript: Run = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout)),
    );
  });

/** Queries AppKit for connected displays and converts each screen's visibleFrame to top-left coordinates relative to the primary screen. */
const LIST_MAC_DISPLAYS_JXA = `
ObjC.import("AppKit");
const screens = $.NSScreen.screens;
const count = screens.count;
const primaryHeight = count > 0 ? screens.objectAtIndex(0).frame.size.height : 0;
const out = [];
for (let i = 0; i < count; i++) {
  const s = screens.objectAtIndex(i);
  const vf = s.visibleFrame;
  const desc = s.deviceDescription;
  const num = desc.objectForKey("NSScreenNumber");
  const id = num ? String(ObjC.unwrap(num)) : String(i + 1);
  const name = s.localizedName ? String(ObjC.unwrap(s.localizedName)) : ("Display " + (i + 1));
  out.push({
    id,
    name,
    primary: i === 0,
    scale: Math.round(s.backingScaleFactor * 100) / 100,
    visibleFrame: {
      left: Math.round(vf.origin.x),
      top: Math.round(primaryHeight - (vf.origin.y + vf.size.height)),
      width: Math.round(vf.size.width),
      height: Math.round(vf.size.height),
    },
  });
}
JSON.stringify(out);
`;

const FRONTMOST_PID_JXA = `
ObjC.import("AppKit");
const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
app ? String(app.processIdentifier) : "";
`;

const ACTIVATE_PID_JXA = (pid: number) => `
ObjC.import("AppKit");
const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Math.trunc(pid)});
if (app) app.activateWithOptions(0);
`;

export const DEFAULT_MAC_DISPLAY: MacDisplayInfo = {
  id: "primary",
  name: "Primary Display",
  primary: true,
  scale: 2,
  visibleFrame: { left: 0, top: 25, width: 1512, height: 957 },
};

export async function listMacDisplays({
  platform = process.platform,
  runCommand = runOsascript,
}: {
  platform?: NodeJS.Platform;
  runCommand?: Run;
} = {}): Promise<MacDisplayInfo[]> {
  if (platform !== "darwin") return [];
  try {
    const raw = await runCommand("osascript", ["-l", "JavaScript", "-e", LIST_MAC_DISPLAYS_JXA], 5_000);
    const parsed = JSON.parse(raw.trim()) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is MacDisplayInfo =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as MacDisplayInfo).id === "string" &&
        typeof (entry as MacDisplayInfo).visibleFrame?.width === "number" &&
        typeof (entry as MacDisplayInfo).visibleFrame?.height === "number",
    );
  } catch {
    return [];
  }
}

export function selectMacDisplay(displays: readonly MacDisplayInfo[], displayId?: string | null): MacDisplayInfo {
  if (displays.length === 0) return DEFAULT_MAC_DISPLAY;
  if (displayId) {
    const exact = displays.find((d) => d.id === displayId || d.name === displayId);
    if (exact) return exact;
  }
  return displays.find((d) => d.primary) ?? displays[0]!;
}

/** Splits `display.visibleFrame` into 1 or 2 non-overlapping side-by-side window rectangles. */
export function slotBoundsForDisplay(display: MacDisplayInfo, slotCount = 2): MacWindowBounds[] {
  const vf = display.visibleFrame;
  const count = Math.max(1, Math.min(2, Math.trunc(slotCount)));
  if (count === 1) return [{ ...vf }];
  const gap = vf.width >= 200 ? 8 : 0;
  const leftWidth = Math.floor((vf.width - gap) / 2);
  const rightWidth = vf.width - leftWidth - gap;
  return [
    { left: vf.left, top: vf.top, width: leftWidth, height: vf.height },
    { left: vf.left + leftWidth + gap, top: vf.top, width: rightWidth, height: vf.height },
  ];
}

export async function captureMacFrontmostPid({
  platform = process.platform,
  runCommand = runOsascript,
}: {
  platform?: NodeJS.Platform;
  runCommand?: Run;
} = {}): Promise<number | null> {
  if (platform !== "darwin") return null;
  try {
    const raw = (await runCommand("osascript", ["-l", "JavaScript", "-e", FRONTMOST_PID_JXA], 3_000)).trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export async function restoreMacFocus(
  pid: number | null | undefined,
  {
    platform = process.platform,
    runCommand = runOsascript,
  }: {
    platform?: NodeJS.Platform;
    runCommand?: Run;
  } = {},
): Promise<void> {
  if (platform !== "darwin" || !pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    await runCommand("osascript", ["-l", "JavaScript", "-e", ACTIVATE_PID_JXA(pid)], 3_000);
  } catch {}
}

type SlotEntry =
  | { state: "free" }
  | { state: "occupied"; key: string; display: MacDisplayInfo; bounds: MacWindowBounds }
  | { state: "cleaning"; key: string }
  | { state: "dirty"; key: string };

export interface MacWindowPoolOptions {
  maxSlots?: number;
  displayId?: () => string | undefined;
  displays?: () => Promise<MacDisplayInfo[]>;
  log?: (line: string) => void;
}

/**
 * Pool of up to 2 side-by-side macOS browser window slots on a selected display.
 * A released slot is only returned to the pool after cleanup verification succeeds.
 */
export class MacWindowPool {
  readonly #maxSlots: number;
  readonly #slots: SlotEntry[];
  readonly #options: MacWindowPoolOptions;

  constructor(options: MacWindowPoolOptions = {}) {
    this.#maxSlots = Math.max(1, Math.min(2, options.maxSlots ?? 2));
    this.#slots = Array.from({ length: this.#maxSlots }, () => ({ state: "free" as const }));
    this.#options = options;
  }

  get maxSlots(): number {
    return this.#maxSlots;
  }

  activeKeys(): string[] {
    const keys: string[] = [];
    for (const slot of this.#slots) {
      if (slot.state === "occupied") keys.push(slot.key);
    }
    return keys;
  }

  slotOf(key: string): { slotIndex: number; display: MacDisplayInfo; bounds: MacWindowBounds } | null {
    for (let i = 0; i < this.#slots.length; i++) {
      const slot = this.#slots[i]!;
      if (slot.state === "occupied" && slot.key === key) {
        return { slotIndex: i, display: slot.display, bounds: slot.bounds };
      }
    }
    return null;
  }

  /** Acquires a visible window slot for `key`, or null if all slots are occupied or awaiting cleanup. */
  async acquire(key: string, maxSlotsOverride?: number): Promise<MacWindowSlot | null> {
    const limit = Math.max(1, Math.min(this.#maxSlots, maxSlotsOverride ?? this.#maxSlots));
    for (let i = 0; i < limit; i++) {
      const entry = this.#slots[i]!;
      if (entry.state === "occupied" && entry.key === key) {
        return this.#handle(i, key, entry.display, entry.bounds);
      }
    }
    let freeIndex = -1;
    for (let i = 0; i < limit; i++) {
      if (this.#slots[i]!.state === "free") {
        freeIndex = i;
        break;
      }
    }
    if (freeIndex < 0) return null;

    // Reserve synchronously before awaiting display enumeration so concurrent callers don't race for the same slot.
    this.#slots[freeIndex] = { state: "cleaning", key };
    try {
      const displays = await (this.#options.displays ?? (() => listMacDisplays()))();
      const display = selectMacDisplay(displays, this.#options.displayId?.());
      const layout = slotBoundsForDisplay(display, limit);
      const bounds = layout[freeIndex] ?? layout[0]!;
      this.#slots[freeIndex] = { state: "occupied", key, display, bounds };
      return this.#handle(freeIndex, key, display, bounds);
    } catch (error) {
      this.#slots[freeIndex] = { state: "free" };
      throw error;
    }
  }

  #handle(slotIndex: number, key: string, display: MacDisplayInfo, bounds: MacWindowBounds): MacWindowSlot {
    return {
      slotIndex,
      key,
      display,
      bounds,
      release: (verifyCleanup) => this.release(key, verifyCleanup),
    };
  }

  /** Releases `key`'s slot only after `verifyCleanup` confirms the window/process is gone. */
  async release(key: string, verifyCleanup?: () => Promise<boolean> | boolean): Promise<boolean> {
    const index = this.#slots.findIndex(
      (entry) => (entry.state === "occupied" || entry.state === "dirty") && entry.key === key,
    );
    if (index < 0) return true;
    this.#slots[index] = { state: "cleaning", key };
    let clean = true;
    if (verifyCleanup) {
      try {
        clean = Boolean(await verifyCleanup());
      } catch (error) {
        clean = false;
        this.#options.log?.(`macOS window slot ${index} (${key}) cleanup check failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const current = this.#slots[index];
    if (current?.state === "cleaning" && current.key === key) {
      this.#slots[index] = clean ? { state: "free" } : { state: "dirty", key };
    }
    return clean;
  }

  /** Stops all active visible lanes (used on full desktop takeover). */
  async stopAll(closeLane: (key: string) => Promise<void>): Promise<void> {
    const keys = this.activeKeys();
    await Promise.allSettled(keys.map((key) => closeLane(key)));
  }

  snapshot(): Array<{ slotIndex: number; state: SlotEntry["state"]; key?: string }> {
    return this.#slots.map((entry, slotIndex) => ({
      slotIndex,
      state: entry.state,
      ...(entry.state === "free" ? {} : { key: entry.key }),
    }));
  }
}
