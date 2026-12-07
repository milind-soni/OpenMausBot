export const PINNED_CIRCLE_DRAG_TYPE = "application/x-openmausbot-pinned-circle";

export type PinnedCircleDropPlace = "before" | "after";
export type PinnedCircleDrop = { id: string; place: PinnedCircleDropPlace; axis: "x" | "y" };

export function placePinnedCircle(
  ids: readonly string[],
  from: string,
  target: string,
  place: PinnedCircleDropPlace,
): string[] {
  if (from === target || !ids.includes(from) || !ids.includes(target)) return [...ids];
  const next = ids.filter((id) => id !== from);
  next.splice(next.indexOf(target) + (place === "after" ? 1 : 0), 0, from);
  return next;
}

function mergedOrder(saved: readonly string[], shown: readonly string[], lead: string | undefined): string[] {
  const first = lead && shown.includes(lead) && !saved.includes(lead) ? [lead] : [];
  return [...new Set([...first, ...saved, ...shown])];
}

export function reorderPinnedCircles(
  saved: readonly string[],
  shown: readonly string[],
  from: string,
  target: string,
  place: PinnedCircleDropPlace,
  lead?: string,
): string[] | null {
  if (from === target || !shown.includes(from) || !shown.includes(target)) return null;
  const merged = mergedOrder(saved, shown, lead);
  const next = placePinnedCircle(merged, from, target, place);
  return next.every((id, index) => id === merged[index]) ? null : next;
}

/** A bot joining the pinned ones lands beside the one it was dropped on, or last. */
export function insertPinnedCircle(
  saved: readonly string[],
  shown: readonly string[],
  added: string,
  target: string | null,
  place: PinnedCircleDropPlace,
  lead?: string,
): string[] {
  const next = mergedOrder(saved, shown, lead).filter((id) => id !== added);
  const at = target ? next.indexOf(target) : -1;
  next.splice(at < 0 ? next.length : at + (place === "after" ? 1 : 0), 0, added);
  return next;
}

export function pinnedCircleDropPlace(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  rtl = false,
): { place: PinnedCircleDropPlace; axis: "x" | "y" } {
  const dx = clientX - (rect.left + rect.width / 2);
  const dy = clientY - (rect.top + rect.height / 2);
  if (Math.abs(dx) >= Math.abs(dy)) {
    const before = rtl ? dx > 0 : dx < 0;
    return { place: before ? "before" : "after", axis: "x" };
  }
  return { place: dy < 0 ? "before" : "after", axis: "y" };
}

export function rankPinnedCircles<T extends { id: string }>(bots: readonly T[], order: readonly string[], lead?: string): T[] {
  if (order.length === 0) return [...bots];
  const rank = new Map(order.map((id, index) => [id, index]));
  const of = (bot: T) => rank.get(bot.id) ?? (bot.id === lead ? -1 : Number.MAX_SAFE_INTEGER);
  return [...bots].sort((a, b) => of(a) - of(b));
}
