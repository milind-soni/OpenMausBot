import { departmentHasChief, type ReachBot } from "../../shared/department-reach";
import { departmentsLinked, type DepartmentCoordination } from "../../shared/departments";
import type { Point, Tile } from "./team-canvas";
import type { TeamMapSection } from "./team-map";

export interface DepartmentLinkLine {
  key: string;
  from: string;
  to: string;
  mode: DepartmentCoordination["mode"];
  path: string;
  start: Point;
  end: Point;
  label: Point;
  /** Spots along the link for its label, nearest the middle first. */
  along: Point[];
}

type Box = Pick<Tile, "x" | "y" | "width" | "height">;

export interface Curve { start: Point; first: Point; second: Point; end: Point }

const DETOUR = 56;
const SAMPLES = 24;
const round = (n: number) => Math.round(n * 100) / 100;
const ALONG = [0.5, 0.42, 0.58, 0.34, 0.66];
/** Room kept clear around a label, and how far beside its link a label steps when the link itself is crowded. */
const LABEL_MARGIN = 4;
const LABEL_STEP = 14;

const curvePoint = ({ start, first, second, end }: Curve, t: number): Point => {
  const u = 1 - t;
  return {
    x: u * u * u * start.x + 3 * u * u * t * first.x + 3 * u * t * t * second.x + t * t * t * end.x,
    y: u * u * u * start.y + 3 * u * u * t * first.y + 3 * u * t * t * second.y + t * t * t * end.y,
  };
};

/** Whether the open segment (a, b) intersects the strict interior of `tile` (Liang-Barsky). */
export function segmentCrossesTile(a: Point, b: Point, tile: Box): boolean {
  const xMin = tile.x, xMax = tile.x + tile.width;
  const yMin = tile.y, yMax = tile.y + tile.height;
  const dx = b.x - a.x, dy = b.y - a.y;
  let t0 = 0, t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0;
    const r = q / p;
    if (p < 0) {
      if (r >= t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r <= t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, a.x - xMin)
    && clip(dx, xMax - a.x)
    && clip(-dy, a.y - yMin)
    && clip(dy, yMax - a.y)
    && t0 < t1
  );
}

function crossedTileCount(curve: Curve, tiles: readonly Tile[]): number {
  const points: Point[] = [];
  for (let step = 0; step <= SAMPLES; step++) points.push(curvePoint(curve, step / SAMPLES));
  let hits = 0;
  for (const tile of tiles) {
    for (let i = 0; i < SAMPLES; i++) {
      if (segmentCrossesTile(points[i]!, points[i + 1]!, tile)) {
        hits += 1;
        break;
      }
    }
  }
  return hits;
}

const crossesTiles = (curve: Curve, tiles: readonly Tile[]) => crossedTileCount(curve, tiles) > 0;

function directCurve(from: Tile, to: Tile): Curve {
  const sideBySide = from.x + from.width <= to.x || to.x + to.width <= from.x;
  const forward = sideBySide ? from.x < to.x : from.y < to.y;
  const anchor = (tile: Tile, leaving: boolean): Point => {
    const far = leaving === forward;
    return sideBySide
      ? { x: far ? tile.x + tile.width : tile.x, y: tile.y + tile.height / 2 }
      : { x: tile.x + tile.width / 2, y: far ? tile.y + tile.height : tile.y };
  };
  const start = anchor(from, true), end = anchor(to, false);
  const bend = sideBySide ? (end.x - start.x) / 2 : (end.y - start.y) / 2;
  const first = sideBySide ? { x: start.x + bend, y: start.y } : { x: start.x, y: start.y + bend };
  const second = sideBySide ? { x: end.x - bend, y: end.y } : { x: end.x, y: end.y - bend };
  return { start, first, second, end };
}

/** Control coordinate so a cubic Bezier with endpoints (a, b) peaks past `target` at t = 0.5. */
function overshootControl(a: number, b: number, target: number, below: boolean): number {
  const required = (target - 0.125 * (a + b)) / 0.75;
  return below ? Math.min(target, required) : Math.max(target, required);
}

function detours(from: Tile, to: Tile, blocking: readonly Tile[]): Curve[] {
  const all = [from, to, ...blocking];
  const maxRight = Math.max(...all.map((tile) => tile.x + tile.width));
  const minLeft = Math.min(...all.map((tile) => tile.x));
  const maxBottom = Math.max(...all.map((tile) => tile.y + tile.height));
  const minTop = Math.min(...all.map((tile) => tile.y));
  const midY = (tile: Tile) => tile.y + tile.height / 2;
  const midX = (tile: Tile) => tile.x + tile.width / 2;
  const sideways = (edge: (tile: Tile) => number, target: number, leftSide: boolean): Curve => {
    const sx = edge(from), ex = edge(to);
    const out = overshootControl(sx, ex, target, leftSide);
    return {
      start: { x: sx, y: midY(from) }, first: { x: out, y: midY(from) },
      second: { x: out, y: midY(to) }, end: { x: ex, y: midY(to) },
    };
  };
  const upDown = (edge: (tile: Tile) => number, target: number, topSide: boolean): Curve => {
    const sy = edge(from), ey = edge(to);
    const out = overshootControl(sy, ey, target, topSide);
    return {
      start: { x: midX(from), y: sy }, first: { x: midX(from), y: out },
      second: { x: midX(to), y: out }, end: { x: midX(to), y: ey },
    };
  };
  const out: Curve[] = [];
  for (const pad of [DETOUR, DETOUR * 2.5, DETOUR * 5]) {
    out.push(
      upDown((tile) => tile.y, minTop - pad, true),
      upDown((tile) => tile.y + tile.height, maxBottom + pad, false),
      sideways((tile) => tile.x + tile.width, maxRight + pad, false),
      sideways((tile) => tile.x, minLeft - pad, true),
    );
  }
  return out;
}

const curveLength = ({ start, first, second, end }: Curve) =>
  Math.hypot(first.x - start.x, first.y - start.y)
  + Math.hypot(second.x - first.x, second.y - first.y)
  + Math.hypot(end.x - second.x, end.y - second.y);

export function svgPath({ start, first, second, end }: Curve): string {
  return `M ${round(start.x)} ${round(start.y)} C ${round(first.x)} ${round(first.y)}, ${round(second.x)} ${round(second.y)}, ${round(end.x)} ${round(end.y)}`;
}

export const curveAlong = (curve: Curve): Pick<DepartmentLinkLine, "label" | "along"> =>
  ({ label: curvePoint(curve, 0.5), along: ALONG.map((t) => curvePoint(curve, t)) });

/** Straight between two departments, or around `others` when one is in the way. */
export function routeCurve(from: Tile, to: Tile, others: readonly Tile[]): Curve {
  const direct = directCurve(from, to);
  if (!crossesTiles(direct, others)) return direct;
  const all = [from, to, ...others];
  const best = detours(from, to, others)
    .map((candidate) => ({ candidate, hits: crossedTileCount(candidate, all), length: curveLength(candidate) }))
    .sort((left, right) => left.hits - right.hits || left.length - right.length)[0];
  return best && (best.hits === 0 || best.hits < crossedTileCount(direct, others)) ? best.candidate : direct;
}

/** Which departments' bots reach each other on their own, and how: through their Chiefs under that rule (two departments
 * with no Chief between them don't meet), each pair the
 * different-people bridge links while departments are open, and none while they are closed. */
function linkOf(coordination: DepartmentCoordination | null | undefined, bots: readonly ReachBot[]): ((a: string, b: string) => DepartmentCoordination["mode"] | null) | null {
  const reach = coordination?.reach ?? "open";
  if (!coordination || reach === "closed") return null;
  if (reach === "chiefs") return (a, b) => (departmentHasChief(bots, a) || departmentHasChief(bots, b) ? "chiefs" : null);
  return coordination.enabled ? (a, b) => (departmentsLinked(coordination, a, b) ? coordination.mode : null) : null;
}

/** Curved lines connecting named departments whose bots reach each other, on the Team Map. */
export function departmentLinkLines(
  sections: ReadonlyArray<Pick<TeamMapSection, "key">>,
  tiles: readonly Tile[],
  coordination?: DepartmentCoordination | null,
  bots: readonly ReachBot[] = [],
): DepartmentLinkLine[] {
  const linked = linkOf(coordination, bots);
  if (!linked) return [];
  const named: Array<{ key: string; tile: Tile }> = [];
  sections.forEach((section, index) => {
    const tile = tiles[index];
    if (section.key && tile) named.push({ key: section.key, tile });
  });
  if (named.length < 2) return [];
  const allTiles = tiles.filter(Boolean);
  const lines: DepartmentLinkLine[] = [];
  for (let i = 0; i < named.length; i++) {
    for (let j = i + 1; j < named.length; j++) {
      const a = named[i], b = named[j];
      const mode = linked(a.key, b.key);
      if (!mode) continue;
      const others = allTiles.filter((tile) => tile !== a.tile && tile !== b.tile);
      const curve = routeCurve(a.tile, b.tile, others);
      lines.push({
        key: `${a.key}::${b.key}`,
        from: a.key,
        to: b.key,
        mode,
        path: svgPath(curve),
        start: curve.start,
        end: curve.end,
        ...curveAlong(curve),
      });
    }
  }
  return lines;
}

/** The points of an SVG cubic `M x y C x1 y1 x2 y2 x y`, sampled along it. */
function pathPoints(path: string): Point[] {
  const n = path.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  if (n.length !== 8) return [];
  const curve: Curve = { start: { x: n[0]!, y: n[1]! }, first: { x: n[2]!, y: n[3]! }, second: { x: n[4]!, y: n[5]! }, end: { x: n[6]!, y: n[7]! } };
  return Array.from({ length: SAMPLES * 2 + 1 }, (_, step) => curvePoint(curve, step / (SAMPLES * 2)));
}

const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Where a link's label goes: the spot nearest the link's middle, on it or just beside it, where the label covers no
 * other line and no frame. The middle when nowhere is clear. */
export function linkLabelSpot(line: Pick<DepartmentLinkLine, "label" | "along">, size: { width: number; height: number }, paths: readonly string[], frames: readonly Box[]): Point {
  const crossing = paths.map(pathPoints).filter((points) => points.length > 0);
  const clear = (spot: Point) => {
    const box = { x: spot.x - size.width / 2 - LABEL_MARGIN, y: spot.y - size.height / 2 - LABEL_MARGIN, width: size.width + LABEL_MARGIN * 2, height: size.height + LABEL_MARGIN * 2 };
    if (frames.some((frame) => overlaps(box, frame))) return false;
    return !crossing.some((points) => points.some((point, index) => index > 0 && segmentCrossesTile(points[index - 1]!, point, box)));
  };
  const beside = size.width / 2 + LABEL_STEP;
  const spots = [...line.along, ...line.along.flatMap((spot) => [{ x: spot.x - beside, y: spot.y }, { x: spot.x + beside, y: spot.y }])];
  return spots.find(clear) ?? line.label;
}
