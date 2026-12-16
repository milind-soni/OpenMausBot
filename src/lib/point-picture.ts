import type { ScreenPick, ScreenRect } from "../../shared/screen-pick";
import type { PointCapture } from "./point-chat";

export function pictureRegion(pick: ScreenPick): ScreenRect {
  if (pick.area) return pick.area;
  const points = pick.path?.map(([x, y]) => ({ x, y })) ?? [pick.point];
  const box = pick.element?.rect;
  const xs = [...points.map(point => point.x), ...(box ? [box.x, box.x + box.width] : [])];
  const ys = [...points.map(point => point.y), ...(box ? [box.y, box.y + box.height] : [])];
  const x = Math.max(0, Math.min(pick.display.width - 1, Math.min(...xs) - 100));
  const y = Math.max(0, Math.min(pick.display.height - 1, Math.min(...ys) - 100));
  return { x, y, width: Math.max(1, Math.min(pick.display.width, Math.max(...xs) + 100) - x), height: Math.max(1, Math.min(pick.display.height, Math.max(...ys) + 100) - y) };
}

export async function pictureForUpload(capture: PointCapture): Promise<{ bytes: Uint8Array; region?: ScreenRect } | null> {
  if (!capture.picture) return null;
  // An area's picture is already the area alone.
  if (capture.wholeScreen !== false || capture.pick.what === "area") return { bytes: capture.picture.bytes };
  const region = pictureRegion(capture.pick);
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(capture.picture.bytes)], { type: "image/jpeg" }));
  try {
    const xScale = bitmap.width / capture.pick.display.width, yScale = bitmap.height / capture.pick.display.height;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(region.width * xScale));
    canvas.height = Math.max(1, Math.round(region.height * yScale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("picture unavailable");
    context.drawImage(bitmap, region.x * xScale, region.y * yScale, region.width * xScale, region.height * yScale, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error("picture unavailable")), "image/jpeg", 0.8));
    return { bytes: new Uint8Array(await blob.arrayBuffer()), region };
  } finally { bitmap.close(); }
}
