import { describe, expect, it } from "vitest";
import { startSlots } from "./start-slots.ts";

describe("startSlots", () => {
  it("runs at most the limit at once, the rest in the order they asked, and never more after a slot is handed on", async () => {
    const slot = startSlots(2);
    let running = 0, most = 0;
    const order: number[] = [];
    const releases: Array<() => void> = [];
    const work = (id: number) => slot(async () => {
      running += 1; most = Math.max(most, running); order.push(id);
      await new Promise<void>((resolve) => releases.push(resolve));
      running -= 1;
      return id;
    });
    const all = [0, 1, 2, 3, 4].map(work);
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([0, 1]);
    releases.shift()!();
    const late = work(5);
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([0, 1, 2]);
    while (order.length < 6 || releases.length) {
      releases.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await Promise.all([...all, late])).toEqual([0, 1, 2, 3, 4, 5]);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
    expect(most).toBe(2);
  });

  it("frees the slot when the work fails", async () => {
    const slot = startSlots(1);
    await expect(slot(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(slot(async () => "next")).resolves.toBe("next");
  });
});
