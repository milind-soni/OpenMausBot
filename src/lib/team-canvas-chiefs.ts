import { inChargeOf, type ReachBot } from "../../shared/department-reach";
import { arrowHead, type CardBox } from "./team-canvas-handoffs";
import { polylinePath } from "./team-canvas-computers";
import type { Point, Tile } from "./team-canvas";
import { curveAlong, linkLabelSpot, routeCurve, segmentCrossesTile, svgPath } from "./team-canvas-dept-links";
import type { TeamMapSection } from "./team-map";

/** A Chief of Staff in charge of a department other than its own. */
export interface ChiefLead {
  botId: string;
  name: string;
  /** The Chief's own department. */
  from: string;
  to: string;
}

export interface ChiefLine extends ChiefLead {
  key: string;
  path: string;
  arrow: string;
  label: Point;
}

type ChiefBot = ReachBot & { name: string };
type ChiefSection = Pick<TeamMapSection, "key"> & { chiefs: readonly ChiefBot[] };

const ROW_GAP = 88;
const COLUMN_GAP = 56;
const ROW_MAX = 4;
/** From a line's level stretch down to the department it ends at: room for the Chief's name between them. */
const DROP = 42;
const LANE = 6;
export const CHIEF_LABEL = { width: 140, height: 22 } as const;

export function chiefLeads(sections: readonly ChiefSection[]): ChiefLead[] {
  return sections.flatMap((section) => section.chiefs.flatMap((bot) => sections
    .filter((other) => other.key !== section.key && inChargeOf(bot, other.key))
    .map((other) => ({ botId: bot.id, name: bot.name, from: section.key, to: other.key }))));
}

/** `bot.managedSections` with `department` added or taken out. */
export function withLead(bot: Pick<ReachBot, "managedSections">, department: string, lead: boolean): string[] {
  const others = (bot.managedSections ?? []).filter((name) => name.trim() !== department);
  return lead ? [...others, department] : others;
}

/** Departments in rows, each below every department whose Chief is in charge of it; those outside the chain end the last row.
 * Two Chiefs in charge of each other's departments keep the map's order. Null when no Chief leads another department. */
export function chainRows(keys: readonly string[], leads: readonly ChiefLead[]): string[][] | null {
  if (!leads.length) return null;
  const below = new Map<string, string[]>();
  for (const { from, to } of leads) below.set(from, [...(below.get(from) ?? []), to]);
  const led = new Set(leads.map((lead) => lead.to));
  const inChain = new Set(leads.flatMap((lead) => [lead.from, lead.to]));
  const order: string[] = [];
  const kept: Array<[string, string]> = [];
  const open = new Set<string>(), done = new Set<string>();
  const visit = (key: string) => {
    open.add(key);
    for (const next of below.get(key) ?? []) {
      if (open.has(next)) continue;
      kept.push([key, next]);
      if (!done.has(next)) visit(next);
    }
    open.delete(key);
    done.add(key);
    order.unshift(key);
  };
  for (const key of [...keys.filter((name) => !led.has(name)), ...keys]) if (inChain.has(key) && !done.has(key)) visit(key);
  const depth = new Map(order.map((key) => [key, 0]));
  for (const key of order) for (const [from, to] of kept) if (from === key) depth.set(to, Math.max(depth.get(to)!, depth.get(from)! + 1));
  const last = Math.max(...depth.values());
  const rows: string[][] = [];
  for (let level = 0; level <= last; level++) rows.push(keys.filter((key) => depth.get(key) === level));
  rows[last]!.push(...keys.filter((key) => !inChain.has(key)));
  return rows.flatMap((row) => Array.from({ length: Math.ceil(row.length / ROW_MAX) }, (_, index) => row.slice(index * ROW_MAX, (index + 1) * ROW_MAX)));
}

/** Each row centred under the one above, in the order `keys` gives. */
export function layoutChain(keys: readonly string[], sizes: ReadonlyArray<{ width: number; height: number }>, rows: readonly string[][]): Tile[] {
  const sizeOf = new Map(keys.map((key, index) => [key, sizes[index]!]));
  const rowWidth = (row: readonly string[]) => row.reduce((sum, key) => sum + sizeOf.get(key)!.width, COLUMN_GAP * (row.length - 1));
  const width = Math.max(...rows.map(rowWidth));
  const placed = new Map<string, Point>();
  let y = 40;
  for (const row of rows) {
    let x = 40 + (width - rowWidth(row)) / 2;
    for (const key of row) {
      placed.set(key, { x, y });
      x += sizeOf.get(key)!.width + COLUMN_GAP;
    }
    y += Math.max(...row.map((key) => sizeOf.get(key)!.height)) + ROW_GAP;
  }
  return keys.map((key) => ({ key, ...placed.get(key)!, ...sizeOf.get(key)! }));
}

const crosses = (points: readonly Point[], tiles: readonly Tile[]) =>
  tiles.some((tile) => points.some((point, index) => index > 0 && segmentCrossesTile(points[index - 1]!, point, tile)));

/** A line from each Chief's card to every other department it is in charge of: straight down and across when that
 * department sits lower, as in an org chart, and a curve around the departments between them anywhere else. */
export function chiefLines(leads: readonly ChiefLead[], tiles: readonly Tile[], cards: ReadonlyMap<string, CardBox>, withComputers: ReadonlySet<string> = new Set()): ChiefLine[] {
  const tileOf = new Map(tiles.map((tile) => [tile.key, tile]));
  const chiefs = [...new Set(leads.map((lead) => lead.botId))];
  return leads.flatMap((lead) => {
    const from = tileOf.get(lead.from), to = tileOf.get(lead.to), card = cards.get(lead.botId);
    if (!from || !to || !card) return [];
    const others = tiles.filter((tile) => tile !== from && tile !== to);
    const arriving = leads.filter((other) => other.to === lead.to);
    const spread = Math.min(CHIEF_LABEL.width + 8, to.width / (arriving.length + 1));
    const endX = to.x + to.width / 2 + (arriving.indexOf(lead) - (arriving.length - 1) / 2) * spread;
    const startX = card.x + card.width / 2;
    const fromBottom = from.y + from.height;
    const covered = withComputers.has(from.key) || [...cards.values()].some((other) => other !== card
      && other.x < startX && startX < other.x + other.width && other.y > card.y && other.y < fromBottom);
    const start = { x: startX, y: covered ? fromBottom : card.y + card.height };
    const end = { x: endX, y: to.y };
    const lane = to.y - DROP - (chiefs.indexOf(lead.botId) % 4) * LANE;
    const named = { ...lead, key: `${lead.botId}:${lead.to}` };
    if (lane > fromBottom) {
      const out = Math.min(...tiles.filter((tile) => tile.y > fromBottom).map((tile) => tile.y)) - DROP;
      const last = [{ x: endX, y: lane }, end];
      const round = (sideX: number) => [start, { x: startX, y: out }, { x: sideX, y: out }, { x: sideX, y: lane }, ...last];
      const route = [[start, { x: startX, y: lane }, ...last], round(to.x - COLUMN_GAP / 2), round(to.x + to.width + COLUMN_GAP / 2)]
        .find((points) => !crosses(points, others));
      if (route) {
        return [{ ...named, path: polylinePath(route), arrow: arrowHead({ start: last[0]!, first: last[0]!, second: last[0]!, end }), label: { x: endX, y: to.y - DROP / 2 - 2 } }];
      }
    }
    const curve = routeCurve(from, to, others);
    const label = linkLabelSpot(curveAlong(curve), CHIEF_LABEL, [], tiles);
    return [{ ...named, path: svgPath(curve), arrow: arrowHead(curve), label }];
  });
}
