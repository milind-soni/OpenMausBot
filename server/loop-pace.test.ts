import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loopPace } from "./loop-pace.ts";

let passes = 0, ticking: NodeJS.Immediate;
beforeEach(() => {
  passes = 0;
  const tick = () => { passes += 1; ticking = setImmediate(tick); };
  ticking = setImmediate(tick);
});
afterEach(() => clearImmediate(ticking));

const nextPass = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Asks for `count` starts at once; each one's order and the pass of the event loop it ran in. */
async function burst(pace: ReturnType<typeof loopPace>, count: number, work: (id: number) => void = () => {}) {
  const ran: Array<{ id: number; pass: number }> = [];
  await Promise.allSettled(Array.from({ length: count }, async (_, id) => {
    const wait = pace();
    if (wait) await wait;
    ran.push({ id, pass: passes });
    work(id);
  }));
  return ran;
}

describe("loopPace", () => {
  it("lets work that starts together through one per pass, in the order it asked", async () => {
    const ran = await burst(loopPace(0), 5);
    expect(ran.map((one) => one.id)).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(ran.map((one) => one.pass)).size).toBe(5);
  });

  it("lets several through in one pass while they fit its budget, counting the work each does after it is let through", async () => {
    let clock = 0;
    const pace = loopPace(50, () => clock), ran: number[] = [];
    await Promise.all(Array.from({ length: 7 }, async () => {
      const wait = pace();
      if (!wait) return;
      await wait;
      await Promise.resolve();
      ran.push(passes);
      clock += 20;
    }));
    const perPass = [...new Set(ran)].map((pass) => ran.filter((one) => one === pass).length);
    expect(perPass).toEqual([3, 3]);
  });

  it("never holds one that starts alone, also after a burst", async () => {
    const pace = loopPace(0);
    expect(pace()).toBeNull();
    await nextPass();
    expect(pace()).toBeNull();
    await nextPass();
    await burst(pace, 3);
    await nextPass();
    await nextPass();
    expect(pace()).toBeNull();
  });

  it("keeps a newcomer behind those already waiting", async () => {
    const pace = loopPace(0), order: string[] = [];
    pace();
    const waiting = [pace()!.then(() => order.push("first")), pace()!.then(() => order.push("second"))];
    await waiting[0];
    await pace()!.then(() => order.push("newcomer"));
    expect(order).toEqual(["first", "second", "newcomer"]);
  });

  it("lets the rest through when one fails", async () => {
    const ran = await burst(loopPace(0), 3, (id) => { if (id === 1) throw new Error("boom"); });
    expect(ran.map((one) => one.id)).toEqual([0, 1, 2]);
  });
});
