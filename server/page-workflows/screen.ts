// The apps on a lent computer as a workflow sees them: found by name on the live screen every time, never by a recorded
// position or id. Only the arguments a lent screen accepts are used (electron/lent-screen-tools.mjs), so a window is read
// from the driver's markdown tree.
import { setTimeout as delay } from "node:timers/promises";
import type { ComputerCaller } from "../saved-steps/resolve.ts";

export interface ScreenItem { role: string; name: string; value: string; token?: string; disabled?: true }
export interface Target { app: string; window?: string; role?: string; name?: string; text?: string; value?: string; nth?: number }

const ROW = /^\s*- (?:\[(\d+)\] )?(.+)$/;
const DETAILS = /^(.+?)(?: "(.*?)")?(?: = "(.*?)")?(?: \((.*?)\))?(?: \[(.*)\])?$/;
const MAX_ELEMENTS = 1_500;
const POLL_MS = 300;
/** A look that began in time may finish this much after it. */
const LATE_MS = 5_000;
export const FIND_MS = 5_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const same = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();
const plainRole = (role: string) => role.replace(/^AX/, "").toLowerCase();
const roleFits = (role: string, wanted: string) => {
  const asked = plainRole(wanted.trim());
  const has = plainRole(role);
  return has === asked || has.endsWith(` ${asked}`) || (asked === "text" && has === "statictext") || (asked === "field" && ["textfield", "textarea", "entry"].includes(has));
};

/** The rows of a window's markdown tree, or null when it can't be trusted. Safety invariant: numbered rows only ever count
 * up. Text on screen that imitates a row repeats or skips back over a number, and would name the wrong element. */
export function screenItems(tree: string, snapshot: string): ScreenItem[] | null {
  const items: ScreenItem[] = [];
  let last = -1;
  for (const line of tree.split("\n")) {
    const row = ROW.exec(line);
    if (!row) continue;
    const found = DETAILS.exec(row[2]!);
    if (!found) return null;
    const [, role, title, value, description, details] = found;
    if (row[1] !== undefined) {
      const index = Number(row[1]);
      if (index <= last) return null;
      last = index;
    }
    items.push({
      role: role!, name: title || description || "", value: value ?? "",
      ...(row[1] !== undefined ? { token: `${snapshot}:${row[1]}` } : {}), ...(details?.includes("enabled=false") ? { disabled: true as const } : {}),
    });
  }
  return items;
}

export function matching(items: readonly ScreenItem[], target: Omit<Target, "app" | "window">): ScreenItem[] {
  return items.filter((item) => (target.role === undefined || roleFits(item.role, target.role))
    && (target.name === undefined || same(item.name, target.name))
    && (target.value === undefined || same(item.value, target.value))
    && (target.text === undefined || `${item.name}\n${item.value}`.toLowerCase().includes(target.text.trim().toLowerCase())));
}

export const describeTarget = (target: Target) => [
  target.role ?? (target.name !== undefined ? "item" : "text"), ...(target.name !== undefined ? [`"${target.name}"`] : []),
  ...(target.text !== undefined ? [`"${target.text}"`] : []), ...(target.value !== undefined ? [`holding "${target.value}"`] : []), `in ${target.app}`,
].join(" ");

export class ScreenError extends Error {}

export interface LentScreen {
  open(app: string, signal: AbortSignal, sending?: () => void): Promise<void>;
  read(target: Target, signal: AbortSignal): Promise<ScreenItem[]>;
  /** Waits for `target` to be there, or `gone`. */
  until(target: Target, gone: boolean, ms: number, signal: AbortSignal): Promise<ScreenItem[]>;
  /** One action on an item found again now, or on the app's window when `on` names none. */
  act(tool: string, args: Record<string, unknown>, on: Target, signal: AbortSignal, sending?: () => void): Promise<void>;
}

export function lentScreen(caller: ComputerCaller): LentScreen {
  const pids = new Map<string, number>();

  async function call(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    const result = await caller.call(tool, args, signal);
    if (!result.ok) throw new ScreenError(result.error);
    return result.structured;
  }

  async function pidOf(app: string, signal: AbortSignal): Promise<number> {
    const known = pids.get(app);
    if (known) return known;
    const { apps } = await call("list_apps", {}, signal);
    const running = (Array.isArray(apps) ? apps : []).filter((one): one is Record<string, unknown> => isRecord(one) && typeof one.pid === "number" && one.pid > 0 && one.running !== false
      && [one.name, one.bundle_id].some((name) => typeof name === "string" && same(name, app)));
    if (!running.length) throw new ScreenError(`${app} is not open on that computer.`);
    if (running.length > 1) throw new ScreenError(`More than one ${app} is open on that computer.`);
    pids.set(app, running[0]!.pid as number);
    return running[0]!.pid as number;
  }

  async function windowOf(target: Target, signal: AbortSignal): Promise<{ pid: number; window_id: number }> {
    const pid = await pidOf(target.app, signal);
    const { windows } = await call("list_windows", { pid, on_screen_only: false }, signal);
    const open = (Array.isArray(windows) ? windows : []).filter((one): one is Record<string, unknown> => isRecord(one) && one.pid === pid && typeof one.window_id === "number"
      && (target.window === undefined ? one.layer === undefined || one.layer === 0 : typeof one.title === "string" && one.title.toLowerCase().includes(target.window.toLowerCase())));
    if (!open.length) {
      pids.delete(target.app);
      throw new ScreenError(target.window === undefined ? `${target.app} has no window open.` : `${target.app} has no window called "${target.window}".`);
    }
    const front = (one: Record<string, unknown>) => (one.is_on_screen === false ? -1e9 : 0) + (typeof one.title === "string" && one.title ? 0.5 : 0) + (typeof one.z_index === "number" ? one.z_index : 0);
    open.sort((left, right) => front(right) - front(left));
    return { pid, window_id: open[0]!.window_id as number };
  }

  async function look(target: Target, signal: AbortSignal) {
    const at = await windowOf(target, signal);
    const state = await call("get_window_state", { ...at, include_screenshot: false, max_elements: MAX_ELEMENTS }, signal);
    const items = typeof state.tree_markdown === "string" && typeof state.snapshot_id === "string" ? screenItems(state.tree_markdown, state.snapshot_id) : null;
    if (!items) throw new ScreenError(`${target.app}'s window could not be read.`);
    return { at, items, partial: state.truncated === true || state.degraded === true };
  }

  async function seek<T>(ms: number, signal: AbortSignal, attempt: () => Promise<{ done: T; why?: undefined } | { done?: undefined; why: string }>): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const tried = await attempt().catch((error: unknown) => {
        if (error instanceof ScreenError && / has no window| is not open /.test(error.message)) return { why: error.message };
        throw error;
      });
      if (tried.why === undefined) {
        if (Date.now() > deadline + LATE_MS) throw new ScreenError("The app answered too late.");
        return tried.done;
      }
      if (Date.now() + POLL_MS > deadline) throw new ScreenError(tried.why);
      await delay(POLL_MS, undefined, { signal });
    }
  }

  return {
    async open(app, signal, sending = () => {}) {
      signal.throwIfAborted();
      sending();
      const launched = await call("launch_app", /^[\w-]+(?:\.[\w-]+)+$/.test(app) ? { bundle_id: app } : { name: app }, signal);
      if (typeof launched.pid === "number" && launched.pid > 0) pids.set(app, launched.pid);
      await seek(FIND_MS * 2, signal, async () => ({ done: await windowOf({ app }, signal) }));
    },
    read: async (target, signal) => matching((await look(target, signal)).items, target),
    until: (target, gone, ms, signal) => seek(ms, signal, async () => {
      const seen = await look(target, signal);
      const found = matching(seen.items, target);
      if (!gone) return found.length ? { done: found } : { why: `There is no ${describeTarget(target)}.` };
      if (seen.partial) return { why: `Only part of ${target.app}'s window could be read, so it can't be told whether ${describeTarget(target)} is gone.` };
      return found.length ? { why: `${describeTarget(target)} is still there.` } : { done: found };
    }),
    async act(tool, args, on, signal, sending = () => {}) {
      if (on.role === undefined && on.name === undefined && on.text === undefined && on.value === undefined) {
        const at = await windowOf(on, signal);
        sending();
        await call(tool, { ...args, ...at }, signal);
        return;
      }
      const target = await seek(FIND_MS, signal, async () => {
        const seen = await look(on, signal);
        const found = matching(seen.items, on).filter((item) => item.token !== undefined);
        if (!found.length) return { why: `There is no ${describeTarget(on)}.` };
        if (on.nth === undefined && (found.length > 1 || seen.partial)) {
          throw new ScreenError(found.length > 1 ? `There are ${found.length} matches for ${describeTarget(on)}; the workflow must say which with nth.`
            : `Only part of ${on.app}'s window could be read, so ${describeTarget(on)} may not be the only one.`);
        }
        const item = found[on.nth ?? 0];
        if (!item) return { why: `There are only ${found.length} matches for ${describeTarget(on)}.` };
        return item.disabled ? { why: `${describeTarget(on)} is switched off right now.` } : { done: { ...seen.at, element_token: item.token! } };
      });
      sending();
      await call(tool, { ...args, ...target }, signal);
    },
  };
}
