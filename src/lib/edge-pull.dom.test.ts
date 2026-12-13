// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ARM_MS, armEdge, closeEdges, disarmEdge, EDGE_PINS_KEY, edgeShown, LEAVE_MS, leaveEdge, readEdgePull, readPins, stayOnEdge, toggleEdgePin,
} from "./edge-pull";

beforeEach(() => { vi.useFakeTimers(); closeEdges(); });
afterEach(() => { closeEdges(); vi.useRealTimers(); });

describe("pulling a panel in from the window's edge", () => {
  it("is a push, not a pass: the panel comes in only once the cursor has rested on the edge", () => {
    armEdge("left");
    expect(readEdgePull().arming, "the faint line shows while it arms").toBe("left");
    vi.advanceTimersByTime(ARM_MS - 1);
    disarmEdge("left");
    vi.advanceTimersByTime(ARM_MS);
    expect(edgeShown(readEdgePull(), "left"), "passing over the edge opens nothing").toBe(false);
    armEdge("left");
    vi.advanceTimersByTime(ARM_MS);
    expect(readEdgePull().open.left).toBe(true);
    expect(readEdgePull().arming).toBeNull();
  });

  it("goes a moment after the cursor leaves it, and stays while the cursor comes back in time", () => {
    armEdge("right");
    vi.advanceTimersByTime(ARM_MS);
    leaveEdge("right");
    vi.advanceTimersByTime(LEAVE_MS - 1);
    stayOnEdge("right");
    vi.advanceTimersByTime(LEAVE_MS);
    expect(readEdgePull().open.right, "back on the panel in time").toBe(true);
    leaveEdge("right");
    vi.advanceTimersByTime(LEAVE_MS / 2);
    leaveEdge("right");
    vi.advanceTimersByTime(LEAVE_MS / 2);
    expect(readEdgePull().open.right, "the cursor moving on outside doesn't put its going off").toBe(false);
  });

  it("Keep open docks it across leaving and restarts; Esc lets every panel go and keeps none", () => {
    toggleEdgePin("top");
    leaveEdge("top");
    vi.advanceTimersByTime(LEAVE_MS * 2);
    expect(edgeShown(readEdgePull(), "top")).toBe(true);
    expect(readPins(localStorage.getItem(EDGE_PINS_KEY))).toEqual({ top: true, left: false, right: false });
    armEdge("left");
    vi.advanceTimersByTime(ARM_MS);
    closeEdges();
    expect(readEdgePull()).toEqual({ open: { top: false, left: false, right: false }, pinned: { top: false, left: false, right: false }, arming: null });
    expect(readPins(localStorage.getItem(EDGE_PINS_KEY)).top).toBe(false);
  });

  it("reads only plain yes-or-no pins from storage", () => {
    expect(readPins('{"top":true,"left":"yes","right":1}')).toEqual({ top: true, left: false, right: false });
    expect(readPins("not json")).toEqual({ top: false, left: false, right: false });
    expect(readPins(null)).toEqual({ top: false, left: false, right: false });
  });
});
