// A freehand stroke as a smoothed path. Follows pingdotgg/t3code@8d876264 apps/web/src/lib/annotationStroke.ts,
// MIT License, Copyright (c) 2026 T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified: points only, the
// path is drawn on a canvas through Path2D instead of an SVG element.

export interface AnnotationPoint {
  x: number;
  y: number;
}

export interface StrokeGeometry {
  readonly points: AnnotationPoint[];
  path: string;
}

export function startStroke(point: AnnotationPoint): StrokeGeometry {
  return { points: [point], path: `M ${point.x} ${point.y}` };
}

/** Each new point closes a quadratic curve through the previous one, ending midway, so the line stays smooth. */
export function addStrokePoint(geometry: StrokeGeometry, point: AnnotationPoint): void {
  const previous = geometry.points[geometry.points.length - 1]!;
  if (geometry.points.length > 1) {
    geometry.path += ` Q ${previous.x} ${previous.y} ${(previous.x + point.x) / 2} ${(previous.y + point.y) / 2}`;
  }
  geometry.points.push(point);
}

export function strokePath(geometry: StrokeGeometry): string {
  const last = geometry.points[geometry.points.length - 1]!;
  return `${geometry.path} L ${last.x} ${last.y}`;
}
