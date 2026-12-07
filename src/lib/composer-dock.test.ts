import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { messageBoxHeight, TRANSCRIPT_GAP, transcriptEndPad } from "./composer-dock";

describe("transcriptEndPad", () => {
  it("adds fixed gap-5 clearance above the measured composer", () => {
    expect(TRANSCRIPT_GAP).toBe("1.25rem");
    expect(transcriptEndPad(72)).toBe("calc(72px + 1.25rem)");
  });

  it("ceils fractional heights so a subpixel composer cannot eat the gap", () => {
    expect(transcriptEndPad(71.2)).toBe("calc(72px + 1.25rem)");
  });

  it("does not go negative", () => {
    expect(transcriptEndPad(-4)).toBe("calc(0px + 1.25rem)");
  });

  it("uses a one-line empty-composer fallback, not the old two-row slot", () => {
    expect(transcriptEndPad(Number.NaN)).toBe("calc(64px + 1.25rem)");
  });
});

describe("messageBoxHeight", () => {
  it("leaves out what is stacked above the message box, so an open page is not squeezed by attachments", () => {
    expect(messageBoxHeight({ bottom: 900 }, { top: 840 })).toBe(60);
  });

  it("is zero without a message box, and never negative", () => {
    expect(messageBoxHeight({ bottom: 900 }, undefined)).toBe(0);
    expect(messageBoxHeight({ bottom: 900 }, { top: 910 })).toBe(0);
  });
});

describe("Aurora's composer cut", () => {
  const css = readFileSync("src/styles.css", "utf8").replace(/\r\n/g, "\n");
  const cut = css.match(/main\.bg-app \.glass-scroller\[data-composer-cut\] \{[^}]*\}/)?.[0] ?? "";

  it("draws no box behind the composer on the field", () => {
    expect(css).toMatch(/main\.bg-app \[data-composer-backdrop\] \{\s*display: none;\s*\}/);
    expect(css, "no glass on it either").not.toMatch(/\[data-composer-backdrop\][^{}]*\{[^}]*backdrop-filter/);
  });

  it("fades the transcript out over the gap it keeps above the composer, under any fade at the top", () => {
    expect(cut).toContain("--composer-cut: linear-gradient(to top, transparent var(--composer-top, 0px), #000 calc(var(--composer-top, 0px) + 12px))");
    expect(Number.parseFloat(TRANSCRIPT_GAP) * 16, "the fade fits the gap, so the last message at rest is whole").toBeGreaterThanOrEqual(12);
    expect(cut).toContain("\n    mask-image: var(--scroller-top-mask, linear-gradient(#000, #000)), var(--composer-cut);");
    expect(cut).toContain("mask-composite: intersect;");
  });
});
