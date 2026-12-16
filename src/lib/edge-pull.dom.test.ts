// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ARM_MS, armEdge, closeEdges, DEFAULT_PINS, disarmEdge, dismissEdges, EDGE_PINS_KEY, edgeShown, LEAVE_MS, leaveEdge, moveOnEdge, readEdgePull, readPins, REST_SLOP_PX, stayOnEdge, toggleEdgePin,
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

  it("only a cursor that stops on the edge pulls the panel in: sliding along it waits again, a held button never does", () => {
    armEdge("right", { x: 990, y: 300 });
    vi.advanceTimersByTime(ARM_MS - 10);
    moveOnEdge("right", { x: 992, y: 300 + REST_SLOP_PX / 2 });
    vi.advanceTimersByTime(10);
    expect(readEdgePull().open.right, "a small drift still rests").toBe(true);
    closeEdges();

    armEdge("right", { x: 990, y: 300 });
    vi.advanceTimersByTime(ARM_MS - 10);
    moveOnEdge("right", { x: 990, y: 300 + REST_SLOP_PX * 4 });
    vi.advanceTimersByTime(ARM_MS - 10);
    expect(readEdgePull().open.right, "sliding down the edge to the scrollbar is a pass").toBe(false);
    expect(readEdgePull().arming, "the line still shows while it waits").toBe("right");
    vi.advanceTimersByTime(10);
    expect(readEdgePull().open.right, "stopped there, it comes in").toBe(true);
    closeEdges();

    armEdge("left", { x: 2, y: 300 });
    moveOnEdge("left", { x: 2, y: 301 }, 1);
    vi.advanceTimersByTime(ARM_MS * 2);
    expect(edgeShown(readEdgePull(), "left"), "dragging with a button held opens nothing").toBe(false);
    expect(readEdgePull().arming).toBeNull();
    moveOnEdge("left", { x: 2, y: 301 });
    vi.advanceTimersByTime(ARM_MS);
    expect(readEdgePull().open.left, "the button let go and the cursor resting, it comes in").toBe(true);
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

  it("reads only plain yes-or-no pins from storage; an edge never chosen keeps its default, the sidebar docked", () => {
    expect(DEFAULT_PINS).toEqual({ top: false, left: true, right: false });
    expect(readPins('{"top":true,"left":"yes","right":1}')).toEqual({ top: true, left: true, right: false });
    expect(readPins('{"top":false,"left":false,"right":false}'), "a person who undocked the sidebar keeps it undocked").toEqual({ top: false, left: false, right: false });
    expect(readPins("not json")).toEqual(DEFAULT_PINS);
    expect(readPins(null)).toEqual(DEFAULT_PINS);
  });

  it("Esc lets a pulled panel go but keeps a docked one docked", () => {
    toggleEdgePin("left");
    armEdge("right");
    vi.advanceTimersByTime(ARM_MS);
    expect(readEdgePull().open.right).toBe(true);
    dismissEdges();
    expect(readEdgePull().open.right).toBe(false);
    expect(readEdgePull().pinned.left, "the docked sidebar stays").toBe(true);
    expect(readPins(localStorage.getItem(EDGE_PINS_KEY)).left).toBe(true);
  });
});
