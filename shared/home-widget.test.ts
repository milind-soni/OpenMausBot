import { describe, expect, it } from "vitest";

import { HOME_WIDGET_LIMITS, parseHomeWidgetInput } from "./home-widget.ts";

const meeting = {
  type: "Card",
  children: [
    { type: "Caption", value: "in 24 min" },
    { type: "Title", value: "Budget review" },
    { type: "Button", label: "Join", onClickAction: { type: "open_url", payload: { url: "https://meet.example.com/abc" } } },
  ],
};

describe("parseHomeWidgetInput", () => {
  it("takes a glanceable card whose button opens a link", () => {
    const parsed = parseHomeWidgetInput(meeting);
    expect(parsed.ok).toBe(true);
  });

  it.each([
    ["an input", { type: "Card", children: [{ type: "Input", name: "q" }] }, /Input .* cannot be drawn/],
    ["an image", { type: "Card", children: [{ type: "Image", src: "https://example.com/a.png" }] }, /Image .* cannot be drawn/],
    ["a press sent back", { type: "Card", children: [{ type: "Button", label: "Go", onClickAction: { type: "go" } }] }, /must open something/],
    ["a button with no action", { type: "Card", children: [{ type: "Button", label: "Go" }] }, /needs an open_url/],
    ["a choice list", { type: "ListView", name: "pick", children: [{ type: "ListViewItem", value: "a", children: [{ type: "Text", value: "A" }] }] }, /is a choice|confirm/],
  ])("refuses %s", (_name, input, error) => {
    const parsed = parseHomeWidgetInput(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toMatch(error);
  });

  it("refuses a tree past the node cap", () => {
    const parsed = parseHomeWidgetInput({ type: "Card", children: Array.from({ length: HOME_WIDGET_LIMITS.nodes }, () => ({ type: "Text", value: "x" })) });
    expect(parsed.ok).toBe(false);
  });
});
