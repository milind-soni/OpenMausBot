import { describe, expect, it } from "vitest";
import { normalizeMathDelimiters } from "./ChatMarkdown";

describe("normalizeMathDelimiters on a very long message", () => {
  // Rebuilding the whole text once per code span or link ran the page out of memory on a long report.
  it("protects thousands of code spans and links without copying the text once per span", () => {
    const unit = "Step: checked the `skills/forge` folder and the [docs](https://example.com/doc), cost $5. "
      + "lorem ipsum dolor sit amet ".repeat(4) + "\n\n";
    const text = unit.repeat(4_000);
    const normalized = normalizeMathDelimiters(text, new Map());
    expect(normalized).toBe(text.replaceAll("$5", "\\$5"));
  });
});
