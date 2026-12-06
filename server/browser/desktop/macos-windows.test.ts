import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAC_DISPLAY,
  MacWindowPool,
  captureMacFrontmostPid,
  listMacDisplays,
  restoreMacFocus,
  selectMacDisplay,
  slotBoundsForDisplay,
  type MacDisplayInfo,
} from "./macos-windows.ts";

const DISPLAYS: MacDisplayInfo[] = [
  { id: "1", name: "Built-in Retina Display", primary: true, scale: 2, visibleFrame: { left: 0, top: 25, width: 1512, height: 957 } },
  { id: "2", name: "Studio Display", primary: false, scale: 2, visibleFrame: { left: 1512, top: 25, width: 2560, height: 1415 } },
];

describe("macOS display enumeration and slot layout", () => {
  it("parses displays from osascript on darwin and returns empty off darwin", async () => {
    expect(await listMacDisplays({ platform: "linux" })).toEqual([]);
    const parsed = await listMacDisplays({
      platform: "darwin",
      runCommand: async () => JSON.stringify(DISPLAYS),
    });
    expect(parsed).toEqual(DISPLAYS);
  });

  it("selects a requested display by id or name, falling back to primary", () => {
    expect(selectMacDisplay(DISPLAYS, "2").name).toBe("Studio Display");
    expect(selectMacDisplay(DISPLAYS, "Studio Display").id).toBe("2");
    expect(selectMacDisplay(DISPLAYS, "missing").id).toBe("1");
    expect(selectMacDisplay([], "2")).toEqual(DEFAULT_MAC_DISPLAY);
  });

  it("computes two non-overlapping side-by-side window rectangles on the selected display", () => {
    const [left, right] = slotBoundsForDisplay(DISPLAYS[1]!, 2);
    expect(left).toEqual({ left: 1512, top: 25, width: 1276, height: 1415 });
    expect(right).toEqual({ left: 2796, top: 25, width: 1276, height: 1415 });
    expect(left!.left + left!.width).toBeLessThan(right!.left);
  });
});

describe("macOS focus preservation helpers", () => {
  it("captures and restores the frontmost application PID on darwin", async () => {
    const calls: string[] = [];
    const pid = await captureMacFrontmostPid({
      platform: "darwin",
      runCommand: async (_file, args) => {
        calls.push(args[3]!);
        return "4242\n";
      },
    });
    expect(pid).toBe(4242);
    await restoreMacFocus(pid, {
      platform: "darwin",
      runCommand: async (_file, args) => {
        calls.push(args[3]!);
        return "";
      },
    });
    expect(calls[1]).toContain("runningApplicationWithProcessIdentifier(4242)");
  });
});

describe("MacWindowPool", () => {
  it("allocates two isolated side-by-side slots and refuses a third until one is released", async () => {
    const pool = new MacWindowPool({
      maxSlots: 2,
      displayId: () => "2",
      displays: async () => DISPLAYS,
    });
    const a = await pool.acquire("bot:a");
    const b = await pool.acquire("bot:b");
    const c = await pool.acquire("bot:c");
    expect(a?.slotIndex).toBe(0);
    expect(b?.slotIndex).toBe(1);
    expect(a?.bounds.left).toBe(1512);
    expect(b?.bounds.left).toBe(2796);
    expect(c).toBeNull();
    expect(pool.activeKeys()).toEqual(["bot:a", "bot:b"]);

    expect(await a!.release(async () => true)).toBe(true);
    expect(pool.activeKeys()).toEqual(["bot:b"]);

    const cAfter = await pool.acquire("bot:c");
    expect(cAfter?.slotIndex).toBe(0);
    expect(pool.activeKeys()).toEqual(["bot:c", "bot:b"]);
  });

  it("holds a slot dirty and refuses reuse if cleanup verification fails", async () => {
    const pool = new MacWindowPool({ maxSlots: 2, displays: async () => DISPLAYS });
    const a = await pool.acquire("bot:a");
    const b = await pool.acquire("bot:b");
    expect(a?.slotIndex).toBe(0);
    expect(b?.slotIndex).toBe(1);

    expect(await a!.release(async () => false)).toBe(false);
    expect(await pool.acquire("bot:c")).toBeNull();

    expect(await pool.release("bot:a", async () => true)).toBe(true);
    const c = await pool.acquire("bot:c");
    expect(c?.slotIndex).toBe(0);
  });

  it("cancels a pending acquisition when takeover stops the lanes", async () => {
    let finishDisplays: () => void = () => {};
    const pool = new MacWindowPool({
      maxSlots: 2,
      displays: () => new Promise((resolve) => { finishDisplays = () => resolve(DISPLAYS); }),
    });
    const pending = pool.acquire("bot:a");
    await pool.stopAll(async () => {});
    finishDisplays();
    expect(await pending).toBeNull();
    expect(pool.activeKeys()).toEqual([]);
  });

  it("defers a wider layout until open lanes close, so lanes never overlap", async () => {
    const pool = new MacWindowPool({ maxSlots: 2, displays: async () => DISPLAYS });
    const full = await pool.acquire("bot:a", 1);
    expect(full?.bounds).toEqual(DISPLAYS[0]!.visibleFrame);
    expect(await pool.acquire("bot:b", 2)).toBeNull();
    await pool.release("bot:a", () => true);
    const left = await pool.acquire("bot:a", 2);
    const right = await pool.acquire("bot:b", 2);
    expect(left?.bounds).toEqual(slotBoundsForDisplay(DISPLAYS[0]!, 2)[0]);
    expect(right?.bounds).toEqual(slotBoundsForDisplay(DISPLAYS[0]!, 2)[1]);
    expect(left!.bounds.left + left!.bounds.width).toBeLessThan(right!.bounds.left);
  });

  it("stops both active visible lanes on full desktop takeover", async () => {
    const pool = new MacWindowPool({ maxSlots: 2, displays: async () => DISPLAYS });
    await pool.acquire("bot:a");
    await pool.acquire("bot:b");
    const closed: string[] = [];
    await pool.stopAll(async (key) => {
      closed.push(key);
      await pool.release(key, () => true);
    });
    expect(closed).toEqual(["bot:a", "bot:b"]);
    expect(pool.activeKeys()).toEqual([]);
  });
});
