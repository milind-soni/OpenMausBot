import { describe, expect, it } from "vitest";
import { galleryLayout, meetingElapsed } from "./meeting-gallery";

describe("a meeting's gallery", () => {
  it.each([
    [2, 1200, 600, 2], [2, 320, 560, 1], [4, 1380, 690, 2], [4, 810, 636, 2],
    [5, 1360, 680, 3], [6, 1360, 680, 3], [9, 1360, 680, 3], [20, 320, 390, 2],
  ])("keeps %i people legible at %i × %i", (count, width, height, columns) => {
    const layout = galleryLayout(count, width, height);
    expect(layout.columns).toBe(columns);
    expect(layout.avatar).toBeGreaterThanOrEqual(36);
    expect(layout.avatar).toBeLessThanOrEqual(200);
    expect(layout.rows).toBe(Math.ceil(count / columns));
  });

  it("centers an incomplete row and fits a large room into a scrollable small window", () => {
    expect(galleryLayout(5, 1360, 680).lastRowStart).toBe(2);
    expect(galleryLayout(6, 1360, 680).lastRowStart).toBe(1);
    expect(galleryLayout(20, 320, 390).scroll).toBe(true);
    expect(galleryLayout(4, 1360, 680).scroll).toBe(false);
  });

  it("times the call across a change of minute, hour or system clock", () => {
    expect(meetingElapsed(-500)).toBe("00:00");
    expect(meetingElapsed(59_999)).toBe("00:59");
    expect(meetingElapsed(60_000)).toBe("01:00");
    expect(meetingElapsed(3_611_000)).toBe("1:00:11");
  });
});
