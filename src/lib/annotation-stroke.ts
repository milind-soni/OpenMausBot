// A freehand stroke as a smoothed path of points, drawn on a canvas through Path2D.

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
