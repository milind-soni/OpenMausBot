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
}

interface Curve { start: Point; first: Point; second: Point; end: Point }

const DETOUR = 56;
const round = (n: number) => Math.round(n * 100) / 100;

const curvePoint = ({ start, first, second, end }: Curve, t: number): Point => {
  const u = 1 - t;
  return {
    x: u * u * u * start.x + 3 * u * u * t * first.x + 3 * u * t * t * second.x + t * t * t * end.x,
    y: u * u * u * start.y + 3 * u * u * t * first.y + 3 * u * t * t * second.y + t * t * t * end.y,
  };
};

const inside = (point: Point, tile: Tile) =>
  point.x > tile.x && point.x < tile.x + tile.width && point.y > tile.y && point.y < tile.y + tile.height;

const crossesTiles = (curve: Curve, tiles: Tile[]) => tiles.some((tile) => {
  for (let step = 1; step < 20; step++) if (inside(curvePoint(curve, step / 20), tile)) return true;
  return false;
});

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

function detours(from: Tile, to: Tile, blocking: Tile[]): Curve[] {
  const all = [from, to, ...blocking];
  const right = Math.max(...all.map((tile) => tile.x + tile.width)) + DETOUR;
  const left = Math.min(...all.map((tile) => tile.x)) - DETOUR;
  const bottom = Math.max(...all.map((tile) => tile.y + tile.height)) + DETOUR;
  const top = Math.min(...all.map((tile) => tile.y)) - DETOUR;
  const midY = (tile: Tile) => tile.y + tile.height / 2;
  const midX = (tile: Tile) => tile.x + tile.width / 2;
  const sideways = (edge: (tile: Tile) => number, out: number): Curve => ({
    start: { x: edge(from), y: midY(from) }, first: { x: out, y: midY(from) },
    second: { x: out, y: midY(to) }, end: { x: edge(to), y: midY(to) },
  });
  const upDown = (edge: (tile: Tile) => number, out: number): Curve => ({
    start: { x: midX(from), y: edge(from) }, first: { x: midX(from), y: out },
    second: { x: midX(to), y: out }, end: { x: midX(to), y: edge(to) },
  });
  return [
    upDown((tile) => tile.y, top),
    upDown((tile) => tile.y + tile.height, bottom),
    sideways((tile) => tile.x + tile.width, right),
    sideways((tile) => tile.x, left),
  ];
}

const curveLength = ({ start, first, second, end }: Curve) =>
  Math.hypot(first.x - start.x, first.y - start.y)
  + Math.hypot(second.x - first.x, second.y - first.y)
  + Math.hypot(end.x - second.x, end.y - second.y);

function svgPath({ start, first, second, end }: Curve): string {
  return `M ${round(start.x)} ${round(start.y)} C ${round(first.x)} ${round(first.y)}, ${round(second.x)} ${round(second.y)}, ${round(end.x)} ${round(end.y)}`;
}

/** Curved lines connecting linked named departments on the Team Map when inter-department coordination is on. */
export function departmentLinkLines(
  sections: ReadonlyArray<Pick<TeamMapSection, "key">>,
  tiles: readonly Tile[],
  coordination?: DepartmentCoordination | null,
): DepartmentLinkLine[] {
  if (!coordination?.enabled) return [];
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
      if (!departmentsLinked(coordination, a.key, b.key)) continue;
      const others = allTiles.filter((tile) => tile !== a.tile && tile !== b.tile);
      const direct = directCurve(a.tile, b.tile);
      const curve = !crossesTiles(direct, others)
        ? direct
        : (detours(a.tile, b.tile, others)
          .filter((candidate) => !crossesTiles(candidate, [a.tile, b.tile, ...others]))
          .sort((left, right) => curveLength(left) - curveLength(right))[0] ?? direct);
      lines.push({
        key: `${a.key}::${b.key}`,
        from: a.key,
        to: b.key,
        mode: coordination.mode,
        path: svgPath(curve),
        start: curve.start,
        end: curve.end,
        label: curvePoint(curve, 0.5),
      });
    }
  }
  return lines;
}
