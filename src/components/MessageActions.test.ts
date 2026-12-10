import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ELEVATED_FLOAT } from "./elevated";
import { MessageActions, menuOpensAbove, type MessageMenuItem } from "./MessageActions";

type Props = Parameters<typeof MessageActions>[0];

const pin: MessageMenuItem = { key: "pin", icon: null, label: "Pin message", onSelect: () => {} };

const render = (props: Partial<Omit<Props, "children">> = {}) =>
  renderToStaticMarkup(
    createElement(MessageActions, {
      side: "bot",
      ...props,
      children: [
        createElement("button", { type: "button", key: "reply" }, "reply"),
        createElement("button", { type: "button", key: "copy" }, "copy"),
      ],
    }),
  );

describe("MessageActions", () => {
  it("keeps reply and copy out until the message is hovered or focused, holding their room", () => {
    const html = render({ menu: [pin] });
    expect(html).not.toContain(">reply<");
    expect(html).not.toContain(">copy<");
    expect(html.match(/<span aria-hidden="true" class="size-7 shrink-0"><\/span>/g)).toHaveLength(2);
    expect(html).toContain("opacity-0");
    expect(html).toContain("pointer-events-none");
    expect(html).not.toContain('data-shown="true"');
  });

  it("draws reply and copy at once with no more menu to reach them through", () => {
    const html = render();
    expect(html).toContain(">reply<");
    expect(html).toContain(">copy<");
  });

  it("moves the rest behind a closed more menu", () => {
    const html = render({ menu: [pin] });
    expect(html).toContain('aria-label="Message actions"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Pin message");
  });

  it("drops the more button when nothing is in the menu", () => {
    expect(render()).not.toContain('aria-haspopup="menu"');
  });

  it("stays out while a control must remain reachable", () => {
    const html = render({ forceOpen: true, menu: [pin] });
    expect(html).toContain('data-shown="true"');
    expect(html).toContain('data-force-open="true"');
    expect(html).toContain(">reply<");
    expect(html).not.toContain("opacity-0");
  });

  it("mirrors the row on the user side so it starts at the bubble", () => {
    expect(render({ side: "user" })).toContain("flex-row-reverse");
    expect(render({ side: "bot" })).not.toContain("flex-row-reverse");
  });

  it("preserves the floating tray on touch and narrow screens by default", () => {
    const html = render({ menu: [pin] });
    expect(html).toContain("max-md:absolute");
    expect(html).toContain("touch:absolute");
  });

  it("keeps the elevated tray styling on touch screens and phone widths", () => {
    const classes = render({ menu: [pin], time: "12:34" }).match(/class="([^"]*)"[^>]*data-testid="message-actions"/)![1]!.split(" ");
    const floatTokens = ELEVATED_FLOAT.split(" ").flatMap((token) => [`max-md:${token}`, `touch:${token}`]);
    expect(classes).toEqual(expect.arrayContaining(["motion-reduce:transition-none", ...floatTokens]));
    expect(classes).not.toContain("max-md:absolute");
    expect(classes).not.toContain("touch:absolute");
  });

  it("reserves the below-bubble row without changing the default floating tray", () => {
    const below = render({ menu: [pin], time: "12:34" });
    expect(below).toMatch(/^<div class="[^"]*\bh-9\b[^"]*\bshrink-0\b[^"]*">/);
    expect(render({ menu: [pin] })).not.toMatch(/^<div class="[^"]*\bh-9\b/);
  });

  it("reveals the below-bubble timestamp on hover or keyboard focus", () => {
    const classes = render({ time: "12:34" }).match(/<span class="([^"]+)">12:34<\/span>/)![1]!.split(" ");
    expect(classes).toEqual(expect.arrayContaining(["opacity-0", "group-hover:opacity-100", "group-focus-within:opacity-100", "touch:hidden"]));
  });
});

describe("menuOpensAbove", () => {
  it("opens downward when the menu fits above the floor", () => {
    expect(menuOpensAbove(500, 472, 200, 792)).toBe(false);
  });

  it("flips up when the menu would cross the composer dock and there is room above", () => {
    expect(menuOpensAbove(620, 592, 200, 632)).toBe(true);
  });

  it("stays downward when it would cross the floor but there is no room above", () => {
    expect(menuOpensAbove(200, 172, 200, 250)).toBe(false);
  });
});
