import { useSyncExternalStore } from "react";

/** The window's edges the focus layout pulls a panel in from: the top bar, the sidebar and the bot panel. */
export type Edge = "top" | "left" | "right";
export type EdgeFlags = Readonly<Record<Edge, boolean>>;

/** `open`: pulled in from its edge and gone again once the cursor leaves it. `pinned`: Keep open, docked until turned off.
 * `arming`: the edge the cursor rests on, before it counts as a push. */
export interface EdgePull { open: EdgeFlags; pinned: EdgeFlags; arming: Edge | null }

export const EDGES: readonly Edge[] = ["top", "left", "right"];
export const EDGE_PINS_KEY = "openmausbot.edgePins.v1";
/** A push, not a pass: how long the cursor rests on an edge before its panel comes in. */
export const ARM_MS = 150;
/** How long a pulled panel stays once the cursor has left it. */
export const LEAVE_MS = 220;

const NONE: EdgeFlags = { top: false, left: false, right: false };
/** Before the person picks: the sidebar is docked, as in the apps people know; the top bar and bot panel pull in. */
export const DEFAULT_PINS: EdgeFlags = { top: false, left: true, right: false };

export const edgeShown = (state: EdgePull, edge: Edge): boolean => state.open[edge] || state.pinned[edge];

export function armed(state: EdgePull, edge: Edge): EdgePull {
  return edgeShown(state, edge) || state.arming === edge ? state : { ...state, arming: edge };
}

export function fired(state: EdgePull, edge: Edge): EdgePull {
  return state.arming === edge ? { ...state, arming: null, open: { ...state.open, [edge]: true } } : state;
}

export function disarmed(state: EdgePull, edge: Edge): EdgePull {
  return state.arming === edge ? { ...state, arming: null } : state;
}

export function closed(state: EdgePull, edge: Edge): EdgePull {
  return state.open[edge] ? { ...state, open: { ...state.open, [edge]: false } } : state;
}

/** Keep open on docks the panel; off lets it go at once, as the cursor leaving would. */
export function pinSet(state: EdgePull, edge: Edge, on: boolean): EdgePull {
  return { ...state, pinned: { ...state.pinned, [edge]: on }, open: { ...state.open, [edge]: false } };
}

/** The person's saved Keep open choices; an edge they never chose (or a value that isn't yes or no) keeps its default. */
export function readPins(value: string | null): EdgeFlags {
  try {
    const parsed: unknown = value ? JSON.parse(value) : null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_PINS;
    const pins = parsed as Partial<Record<Edge, unknown>>;
    const pick = (edge: Edge) => (typeof pins[edge] === "boolean" ? pins[edge] as boolean : DEFAULT_PINS[edge]);
    return { top: pick("top"), left: pick("left"), right: pick("right") };
  } catch {
    return DEFAULT_PINS;
  }
}

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

let state: EdgePull = { open: NONE, pinned: readPins(storage()?.getItem(EDGE_PINS_KEY) ?? null), arming: null };
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function set(next: EdgePull): void {
  if (next === state) return;
  const pinsChanged = next.pinned !== state.pinned;
  state = next;
  if (pinsChanged) {
    try { storage()?.setItem(EDGE_PINS_KEY, JSON.stringify(state.pinned)); } catch { /* full or blocked: the pins hold for this session */ }
  }
  for (const listener of listeners) listener();
}

function stop(key: string): void {
  clearTimeout(timers.get(key));
  timers.delete(key);
}

export function readEdgePull(): EdgePull {
  return state;
}

export function useEdgePull(): EdgePull {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, readEdgePull, readEdgePull);
}

/** The cursor came to rest on an edge: its panel comes in unless it moves off within ARM_MS. */
export function armEdge(edge: Edge): void {
  stop(`leave:${edge}`);
  if (edgeShown(state, edge)) return;
  set(armed(state, edge));
  if (!timers.has(`arm:${edge}`)) timers.set(`arm:${edge}`, setTimeout(() => { timers.delete(`arm:${edge}`); set(fired(state, edge)); }, ARM_MS));
}

export function disarmEdge(edge: Edge): void {
  stop(`arm:${edge}`);
  set(disarmed(state, edge));
}

/** The cursor is on the pulled panel: it stays. */
export function stayOnEdge(edge: Edge): void {
  stop(`leave:${edge}`);
}

/** The cursor left the pulled panel: it goes after LEAVE_MS, unless the cursor comes back or it is kept open. */
export function leaveEdge(edge: Edge): void {
  if (!state.open[edge] || state.pinned[edge] || timers.has(`leave:${edge}`)) return;
  timers.set(`leave:${edge}`, setTimeout(() => { timers.delete(`leave:${edge}`); set(closed(state, edge)); }, LEAVE_MS));
}

/** Pulled in by a click (the rail's search): it goes like any pulled panel. */
export function openEdge(edge: Edge): void {
  stop(`leave:${edge}`);
  set({ ...disarmed(state, edge), open: { ...state.open, [edge]: true } });
}

export function setEdgePin(edge: Edge, on: boolean): void {
  stop(`leave:${edge}`);
  set(pinSet(state, edge, on));
}

export function toggleEdgePin(edge: Edge): void {
  setEdgePin(edge, !state.pinned[edge]);
}

/** Esc: every panel goes and none is kept open. */
/** Esc: every panel pulled in from an edge goes; a docked (Keep open) panel stays, and its pin with it. */
export function dismissEdges(): void {
  for (const key of timers.keys()) stop(key);
  set({ open: NONE, pinned: state.pinned, arming: null });
}

export function closeEdges(): void {
  for (const key of timers.keys()) stop(key);
  set({ open: NONE, pinned: NONE, arming: null });
}
