import { describe, expect, it } from "vitest";

import { fitHeightFor } from "./FitPage";

const MEASURED: Array<[number, number]> = [[320, 420], [430, 330], [728, 256], [860, 240]];

describe("the height a page in the reply opens at", () => {
  it("is the measured height at a measured width", () => {
    expect(fitHeightFor(MEASURED, 728)).toBe(256);
    expect(fitHeightFor(MEASURED, 320)).toBe(420);
  });

  it("follows a straight line between two measured widths, rounded up so the page never needs to grow", () => {
    expect(fitHeightFor(MEASURED, 375)).toBe(375);
    expect(fitHeightFor(MEASURED, 600)).toBe(Math.ceil(330 + ((256 - 330) * (600 - 430)) / (728 - 430)));
  });

  it("takes the nearest end outside the measured widths, and nothing without measurements or a width", () => {
    expect(fitHeightFor(MEASURED, 280)).toBe(420);
    expect(fitHeightFor(MEASURED, 1200)).toBe(240);
    expect(fitHeightFor(undefined, 728)).toBeUndefined();
    expect(fitHeightFor([], 728)).toBeUndefined();
    expect(fitHeightFor(MEASURED, 0)).toBeUndefined();
  });
});
