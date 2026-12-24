// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applySkinChoice, wearSkin } from "./skins";

const root = document.documentElement;
let frames: FrameRequestCallback[] = [];
const nextFrame = () => { const due = frames; frames = []; for (const run of due) run(performance.now()); };

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  root.dataset.skin = "midnight";
  delete root.dataset.lookChanging;
});
afterEach(() => vi.unstubAllGlobals());

describe("changing the look", () => {
  it("holds transitions still until the new skin's first frame is drawn, then gives them back", () => {
    applySkinChoice("daylight");
    expect(root.dataset.skin).toBe("daylight");
    expect(root.dataset.lookChanging).toBe("");
    nextFrame();
    expect(root.dataset.lookChanging, "still held while the first frame is drawn").toBe("");
    nextFrame();
    expect(root.dataset.lookChanging).toBeUndefined();
  });

  it("leaves transitions alone when the skin does not change", () => {
    wearSkin("midnight");
    expect(root.dataset.lookChanging).toBeUndefined();
    expect(frames).toHaveLength(0);
  });

  it("turns off every transition on the page, pseudo-elements too, while held", () => {
    const css = readFileSync(join(process.cwd(), "src", "styles.css"), "utf8");
    const rule = css.match(/:root\[data-look-changing\][^{]*\{[^}]*\}/)?.[0] ?? "";
    for (const target of [":root[data-look-changing] *", "*::before", "*::after"]) expect(rule).toContain(target);
    expect(rule).toContain("transition: none !important");
  });
});
