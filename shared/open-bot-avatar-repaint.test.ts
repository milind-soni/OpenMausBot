// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { mountAvatar, sameOptions, type AvatarOptions } from "../packages/phone-protocol/src/open-bot-avatar/dom/mount.ts";
import { clearStills, hasStill, keepStill, MAX_STILL_SIZE, MAX_STILLS, stillKey } from "../packages/phone-protocol/src/open-bot-avatar/dom/still-cache.ts";
import type { CanvasSurface } from "../packages/phone-protocol/src/open-bot-avatar/dom/paint.ts";
import { SHAPE_BODIES } from "./object-bodies.ts";

/** Every WebGL render of a lit finish; the renderer itself is a stand-in that hands back a blank image. */
const gl = vi.hoisted(() => ({ renders: 0 }));
vi.mock("../packages/phone-protocol/src/open-bot-avatar/dom/fluffy/renderer.ts", () => ({
  renderFluffy: () => {
    gl.renders++;
    return { canvas: document.createElement("canvas"), x: 0, y: 0, size: 8, cx: 50, cy: 50, radius: 40 };
  },
}));

/** A 2D context that keeps what is set on it and does nothing when called. */
const context = () => new Proxy({} as Record<string | symbol, unknown>, {
  get: (target, name) => (name in target ? target[name] : name === "createLinearGradient" ? () => ({ addColorStop() {} }) : () => {}),
});

let frames: FrameRequestCallback[] = [];
let requested = 0;
let clock = 0;
/** Run animation frames until none is asked for (or a bound, for a live avatar). */
const flush = (limit = 60) => {
  for (let i = 0; i < limit && frames.length; i++) for (const frame of frames.splice(0)) frame((clock += 16));
};

beforeAll(() => {
  // Canvas and Path2D, which happy-dom lacks, so the engine takes its canvas path as in the app.
  vi.stubGlobal("Path2D", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => context() as never);
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    requested++;
    return frames.push(frame);
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

const mounted: { destroy(): void }[] = [];
afterEach(() => {
  for (const avatar of mounted.splice(0)) avatar.destroy();
  clearStills();
  frames = [];
  gl.renders = 0;
});

const MATTE: AvatarOptions = { definition: SHAPE_BODIES.circle, color: "#1f7cf2", eyeColor: "#111111", material: "matte", still: true, label: "" };

function mount(options: AvatarOptions) {
  const host = document.createElement("span");
  // happy-dom lays nothing out: give the host the size a sidebar avatar has.
  Object.defineProperty(host, "clientWidth", { value: 36 });
  document.body.append(host);
  const avatar = mountAvatar(host, options);
  mounted.push(avatar);
  flush();
  return { host, avatar };
}

describe("a still with a lit finish", () => {
  it("renders through WebGL once per look, and a remount copies it back", () => {
    const first = mount(MATTE);
    expect(gl.renders).toBe(1);
    const width = first.host.querySelector("canvas")!.width;
    expect(width).toBeGreaterThan(0);
    first.avatar.destroy();

    const again = mount(MATTE);
    expect(gl.renders, "the same look mounted again").toBe(1);
    expect(again.host.querySelector("canvas")!.width, "laid out as it was painted").toBe(width);

    mount({ ...MATTE, color: "#e5484d" });
    expect(gl.renders, "a new colour").toBe(2);
    mount({ ...MATTE, material: "metallic" });
    expect(gl.renders, "a new finish").toBe(3);
    // Blocked also renders its lit state mark.
    mount({ ...MATTE, state: "blocked" });
    expect(gl.renders, "a new state").toBeGreaterThan(3);
    const blocked = gl.renders;
    mount({ ...MATTE, state: "blocked" });
    expect(gl.renders, "the state mark is kept with the still").toBe(blocked);
  });

  it("renders again when its colours come from the theme", () => {
    mount({ ...MATTE, color: "var(--brand)" });
    mount({ ...MATTE, color: "var(--brand)" });
    expect(gl.renders).toBe(2);
  });

  it("asks for no frame when its options are handed over unchanged", () => {
    const { avatar } = mount(MATTE);
    requested = 0;
    avatar.update({ ...MATTE });
    expect(requested).toBe(0);
    avatar.update({ ...MATTE, color: "#e5484d" });
    expect(requested).toBe(1);
    flush();
    expect(gl.renders).toBe(2);
  });
});

describe("sameOptions", () => {
  it("compares a look direction and a view by value, everything else by identity", () => {
    const opts: AvatarOptions = { ...MATTE, lookAt: { x: 0.2, y: 0 }, view: { yaw: 0.1, pitch: 0 } };
    expect(sameOptions(opts, { lookAt: { x: 0.2, y: 0 }, view: { yaw: 0.1, pitch: 0 }, color: "#1f7cf2" })).toBe(true);
    expect(sameOptions(opts, { lookAt: { x: 0.3, y: 0 } })).toBe(false);
    expect(sameOptions(opts, { lookAt: null })).toBe(false);
    expect(sameOptions(opts, { definition: { ...SHAPE_BODIES.circle } })).toBe(false);
    expect(sameOptions(opts, { still: false })).toBe(false);
  });
});

describe("the still cache", () => {
  const surface = () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 80;
    return { key: "", canvas, ctx: canvas.getContext("2d"), volume: null, cap: { x: 0, y: 0, size: 100 }, fit: null, layout: "", left: 0, top: 0 } as CanvasSurface;
  };

  it("keeps no large stills", () => {
    expect(stillKey(MAX_STILL_SIZE, ["a"])).not.toBeNull();
    expect(stillKey(MAX_STILL_SIZE + 1, ["a"])).toBeNull();
    expect(stillKey(0, ["a"])).toBeNull();
  });

  it("forgets the least recently used still past its limit", () => {
    const keys = Array.from({ length: MAX_STILLS + 1 }, (_, i) => stillKey(36, [i]));
    for (const key of keys) keepStill(key, surface());
    expect(hasStill(keys[0])).toBe(false);
    expect(hasStill(keys[1])).toBe(true);
    expect(hasStill(keys[MAX_STILLS])).toBe(true);
  });
});
