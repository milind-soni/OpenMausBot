import { describe, expect, it } from "vitest";

import { DESIGN_ANSWER_METHOD, DESIGN_ENDED_METHOD, DESIGN_LIMITS, DESIGN_STATE_METHOD, readDesignAnswer, readDesignEnded, readDesignState } from "./design.ts";

const frame = { name: "the page's window" };
const said = (method: string, params: unknown) => ({ source: frame, data: { jsonrpc: "2.0", method, params } });
const state = { tool: "text", layers: [{ id: 1, depth: 0, name: "Calm", kind: "artboard", selected: true }], count: 1, selection: { kind: "artboard", name: "Calm", color: "#112233", fill: "red", width: 390 }, fonts: ["Inter"], undo: true, redo: false, revision: 3 };

describe("what the page's editor says", () => {
  it("counts only from the frame's own window, as the message it claims to be", () => {
    const event = said(DESIGN_STATE_METHOD, state);
    expect(readDesignState(event, frame)?.revision).toBe(3);
    expect(readDesignState({ ...event, source: {} }, frame)).toBeNull();
    expect(readDesignState({ source: null, data: event.data }, null)).toBeNull();
    expect(readDesignState({ ...event, data: { ...event.data, id: 1 } }, frame)).toBeNull();
    expect(readDesignEnded(said(DESIGN_ENDED_METHOD, {}), frame)).toBe(true);
    expect(readDesignEnded(event, frame)).toBe(false);
  });

  it("clips and types every field a forged state could carry", () => {
    const heard = readDesignState(said(DESIGN_STATE_METHOD, {
      ...state, tool: "rm", fonts: ["x".repeat(500), 4], revision: "9", selection: { kind: "script", width: Number.NaN, fill: "url(x)", contrast: "good", text: "y".repeat(9_000) },
      layers: Array.from({ length: 900 }, () => ({ id: "1", depth: 99, name: "a\n".repeat(300), kind: "?", selected: 1 })),
    }), frame)!;
    expect(heard.tool).toBe("select");
    expect(heard.revision).toBe(0);
    expect(heard.layers).toHaveLength(DESIGN_LIMITS.layers);
    expect(heard.layers[0]).toMatchObject({ id: 0, depth: 12, kind: "box", selected: false });
    expect(heard.layers[0]!.name.length).toBeLessThanOrEqual(DESIGN_LIMITS.layerName);
    expect(heard.fonts).toEqual(["x".repeat(80)]);
    expect(heard.selection).toMatchObject({ kind: "box", width: 0, fill: "", contrast: null });
    expect(heard.selection!.text).toHaveLength(DESIGN_LIMITS.text);
  });

  it("takes a tweak only for a CSS variable, with what it offers clipped", () => {
    const tweak = { name: "--accent", label: "Accent", type: "color", value: "#fff", options: [{ label: "Red", value: "#f00" }, { value: 4 }], min: 0, max: 1, step: 1, unit: "px" };
    const heard = readDesignState(said(DESIGN_STATE_METHOD, { ...state, tweaks: [tweak, { ...tweak, name: "color:red" }, { ...tweak, label: "" }, { ...tweak, type: "script", value: "x".repeat(900) }] }), frame)!;
    expect(heard.tweaks).toHaveLength(2);
    expect(heard.tweaks[0]).toEqual({ ...tweak, options: [{ label: "Red", value: "#f00" }] });
    expect(heard.tweaks[1]).toMatchObject({ type: "choice", value: "x".repeat(120) });
  });

  it("takes an answer only for the read it was asked, and a picture only as a PNG or JPEG", () => {
    const answer = (params: object) => readDesignAnswer(said(DESIGN_ANSWER_METHOD, { id: "r1", ...params }), frame, "r1");
    expect(readDesignAnswer(said(DESIGN_ANSWER_METHOD, { id: "r2", what: "failed" }), frame, "r1")).toBeNull();
    expect(answer({ what: "boards", boards: [{ name: "Calm", from: 0, html: "<b></b>" }, { name: "New", from: -1, html: 4 }], changes: ["a", 2], revision: 5 }))
      .toEqual({ what: "boards", boards: [{ kind: "artboard", in: null, name: "Calm", from: 0, html: "<b></b>" }, { kind: "artboard", in: null, name: "New", from: null, html: "" }], groups: [], tweaks: "", changes: ["a"], revision: 5 });
    expect(answer({ what: "picture", url: "data:image/png;base64,AAAA", width: 10, height: 20, pixels: { width: 20, height: 40 } })).toMatchObject({ what: "picture", width: 10, pixels: { height: 40 } });
    for (const url of ["data:text/html;base64,AAAA", "https://example.com/a.png", "data:image/svg+xml;base64,AAAA"]) expect(answer({ what: "picture", url })).toEqual({ what: "failed" });
  });
});
