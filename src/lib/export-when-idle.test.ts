import { describe, expect, it } from "vitest";
import { createExportWhenIdle, EXPORT_WAIT_MS, EXPORT_WAIT_RETRY_MS, type ExportWaitState } from "./export-when-idle";

/** A wait on a clock the test moves, whose export starts are counted and can be held. */
function fixture(began = true) {
  let now = 1_000;
  const states: ExportWaitState[] = [];
  let starts = 0;
  let resolve: ((value: boolean) => void) | null = null;
  const waiter = createExportWhenIdle({ now: () => now, changed: (state) => states.push(state),
    start: () => { starts++; return began ? Promise.resolve(true) : new Promise<boolean>((done) => { resolve = done; }); } });
  return { waiter, states, starts: () => starts, advance: (ms: number) => { now += ms; }, refuse: () => resolve?.(false) };
}
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe("exporting once the workspace is quiet", () => {
  it("waits while busy, then starts exactly once when quiet", async () => {
    const { waiter, starts, states } = fixture();
    waiter.seen(true);
    expect(starts()).toBe(0);
    waiter.arm();
    waiter.seen(false);
    waiter.seen(false);
    expect(starts()).toBe(0);
    waiter.seen(true);
    waiter.seen(true);
    waiter.arm();
    waiter.seen(true);
    await settle();
    expect(starts()).toBe(1);
    expect(waiter.state).toBe("starting");
    waiter.finished("done");
    expect(waiter.state).toBe("off");
    waiter.seen(true);
    expect(starts()).toBe(1);
    expect(states).toEqual(["waiting", "starting", "off"]);
  });

  it("goes back to waiting when the server finds it busy again, and starts again only after a pause", async () => {
    const { waiter, starts, advance } = fixture();
    waiter.arm();
    waiter.seen(true);
    waiter.finished("busy");
    expect(waiter.state).toBe("waiting");
    // A look straight after can say quiet while the gate would not: no new export at once.
    waiter.seen(true);
    advance(EXPORT_WAIT_RETRY_MS - 1);
    waiter.seen(true);
    await settle();
    expect(starts()).toBe(1);
    advance(1);
    waiter.seen(true);
    await settle();
    expect(starts()).toBe(2);
  });

  it("stops on cancel and never starts after", async () => {
    const { waiter, starts } = fixture();
    waiter.arm();
    waiter.cancel();
    waiter.seen(true);
    await settle();
    expect(starts()).toBe(0);
    expect(waiter.state).toBe("off");
  });

  it("gives up after 30 minutes of busy", () => {
    const { waiter, starts, advance } = fixture();
    waiter.arm();
    advance(EXPORT_WAIT_MS - 1);
    waiter.seen(false);
    expect(waiter.state).toBe("waiting");
    advance(1);
    waiter.seen(true);
    expect(waiter.state).toBe("gaveUp");
    expect(starts()).toBe(0);
    // Busy again at the gate past the limit: given up too, not waiting on.
    const late = fixture();
    late.waiter.arm();
    late.waiter.seen(true);
    late.advance(EXPORT_WAIT_MS);
    late.waiter.finished("busy");
    expect(late.waiter.state).toBe("gaveUp");
  });

  it("ends the wait when the export could not be asked for", async () => {
    const { waiter, starts, refuse } = fixture(false);
    waiter.arm();
    waiter.seen(true);
    waiter.seen(true);
    expect(starts()).toBe(1);
    refuse();
    await settle();
    expect(waiter.state).toBe("off");
  });
});
