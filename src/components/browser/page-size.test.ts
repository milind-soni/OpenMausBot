import { describe, expect, it } from "vitest";
import { fitBrowserPage } from "./page-size";

describe("browser page size", () => {
  it.each([
    [400, 1000, 400, 711],
    [560, 900, 560, 560],
    [879, 700, 700, 700],
    [880, 900, 880, 495],
    [1600, 450, 800, 450],
  ])("fits %s by %s as %s by %s", (width, height, expectedWidth, expectedHeight) => {
    expect(fitBrowserPage(width, height)).toEqual({ width: expectedWidth, height: expectedHeight });
  });
  it("ignores collapsed or invalid bounds", () => {
    expect(fitBrowserPage(0, 500)).toBeNull();
    expect(fitBrowserPage(500, Infinity)).toBeNull();
  });
});
