import { expect, it } from "vitest";
import { pictureRegion } from "./point-picture";
import type { ScreenPick } from "../../shared/screen-pick";
const pick: ScreenPick = { kind: "screen", what: "spot", display: { width: 1440, height: 900 }, point: { x: 360, y: 350 }, element: { rect: { x: 260, y: 250, width: 240, height: 170 } } };
it("includes the selected element and context without crossing the screen", () => {
  expect(pictureRegion(pick)).toEqual({ x: 160, y: 150, width: 440, height: 370 });
  expect(pictureRegion({ ...pick, element: undefined, point: { x: 1430, y: 890 } })).toEqual({ x: 1330, y: 790, width: 110, height: 110 });
});
it("includes both ends of a trail", () => {
  expect(pictureRegion({ ...pick, element: undefined, what: "trail", path: [[10, 20, 0], [500, 600, 100]] })).toEqual({ x: 0, y: 0, width: 600, height: 700 });
});
it("is an area's own box, whose picture is already the area alone", async () => {
  const area: ScreenPick = { ...pick, what: "area", area: { x: 300, y: 200, width: 120, height: 80 } };
  expect(pictureRegion(area)).toEqual({ x: 300, y: 200, width: 120, height: 80 });
  const { pictureForUpload } = await import("./point-picture");
  const bytes = new Uint8Array([1, 2, 3]);
  expect(await pictureForUpload({ id: 1, pick: area, app: null, wholeScreen: false, picture: { bytes, url: "blob:x", width: 240, height: 160 } })).toEqual({ bytes });
});
