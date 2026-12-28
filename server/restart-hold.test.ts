import { describe, expect, it, vi } from "vitest";

import { createRestartHold, RESTART_HOLD_MS, RESTARTING_REFUSAL, type RestartDecided } from "./restart-hold.ts";

it("rechecks idle threads on release and expiry, including a renewed hold", () => {
  vi.useFakeTimers();
  try {
    const onReleased = vi.fn();
    const hold = createRestartHold({ busy: () => 0, holdMs: 100, onReleased, log: () => {} });
    hold.take("update-all");
    vi.advanceTimersByTime(90);
    hold.take("update-all");
    vi.advanceTimersByTime(99);
    expect(onReleased).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onReleased).toHaveBeenCalledTimes(1);
    expect(hold.held()).toBe(false);
    hold.take("update-all");
    expect(hold.release("update-all")).toBe(true);
    expect(onReleased).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(200);
    expect(onReleased).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

function fixture(busy = 0) {
  const clock = { at: 1_000, busy };
  const lines: string[] = [];
  const hold = createRestartHold({ busy: () => clock.busy, now: () => clock.at, log: (line) => lines.push(line) });
  return { clock, hold, lines };
}

describe("restart hold", () => {
  it("is taken only while nothing runs, and from then refuses every new turn in plain words", () => {
    const { clock, hold } = fixture(2);
    expect(hold.take("update-all")).toEqual({ held: false, busy: 2 });
    expect(hold.refusal()).toBeNull();
    expect(() => hold.assertTurns()).not.toThrow();
    clock.busy = 0;
    expect(hold.take("update-all")).toEqual({ held: true, until: 1_000 + RESTART_HOLD_MS });
    expect(hold.refusal()).toBe(RESTARTING_REFUSAL);
    expect(() => hold.assertTurns()).toThrow(expect.objectContaining({ message: RESTARTING_REFUSAL, status: 409, code: "restarting" }));
  });

  it("closes the gap between the last count and the restart: a turn that starts after the hold is refused, one before it holds the hold back", () => {
    const { clock, hold } = fixture(0);
    clock.busy = 1;
    expect(hold.take("update-all")).toEqual({ held: false, busy: 1 });
    clock.busy = 0;
    expect(hold.take("update-all").held).toBe(true);
    expect(() => hold.assertTurns()).toThrow(RESTARTING_REFUSAL);
  });

  it("renews for the updater that holds it, even once its own work started, and refuses another updater", () => {
    const { clock, hold } = fixture();
    hold.take("update-all");
    clock.at += 60_000;
    clock.busy = 1;
    expect(hold.take("update-all")).toEqual({ held: true, until: clock.at + RESTART_HOLD_MS });
    expect(hold.take("quiet-install")).toEqual({ held: false, heldBy: "update-all" });
    expect(hold.release("quiet-install")).toBe(false);
    expect(hold.held()).toBe(true);
  });

  it("lets turns start again once released, or once the updater stops renewing it", () => {
    const { clock, hold, lines } = fixture();
    hold.take("update-all");
    expect(hold.release("update-all")).toBe(true);
    expect(hold.held()).toBe(false);
    hold.take("quiet-install");
    clock.at += RESTART_HOLD_MS;
    expect(hold.held()).toBe(false);
    expect(() => hold.assertTurns()).not.toThrow();
    expect(lines).toEqual(["Restart hold: quiet-install did not restart this server in time; new turns start again."]);
  });

  it("announces a decided restart once per hold, before the first refusal", () => {
    const { hold } = fixture();
    const heard: RestartDecided[] = [];
    const stop = hold.onRestart((restart) => {
      heard.push(restart);
      expect(hold.held()).toBe(true);
    });
    hold.onRestart(() => { throw new Error("a listener that fails"); });
    hold.take("update-all");
    hold.take("update-all");
    expect(heard).toEqual([{ by: "update-all", until: 1_000 + RESTART_HOLD_MS }]);
    hold.release("update-all");
    stop();
    hold.take("update-all");
    expect(heard).toHaveLength(1);
  });
});
