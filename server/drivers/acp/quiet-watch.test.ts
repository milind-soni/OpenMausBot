import { afterEach, expect, it, vi } from "vitest";
import * as status from "./quiet-status.ts";
import { startAcpQuietWatch } from "./quiet-watch.ts";
import type { AcpSession, AcpTurn } from "./turn-state.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(["unknown", "model"] as const)("reports socket changes only for model connections (%s)", async (quietConnection) => {
  vi.useFakeTimers();
  vi.stubEnv("OMB_ACP_QUIET_NOTICE_MS", "60000");
  vi.stubEnv("OMB_ACP_QUIET_TICK_MS", "15000");
  const sample = vi.spyOn(status, "sampleProcessTree");
  for (const connections of [1, 0, 1, 0, 0, 0]) {
    sample.mockResolvedValueOnce({ connections, cpuMs: 0 });
  }
  const current = { state: { settled: false }, asks: new Map(), runningTools: new Set() } as unknown as AcpTurn;
  const session = { current, child: { pid: 123 }, acp: { lastInboundAt: Date.now() } } as unknown as AcpSession;
  const notice = vi.fn();
  const watch = startAcpQuietWatch({
    support: { displayName: "Agent", quietConnection }, session, current, notice, stuckAfterMs: 30_000,
  });
  try {
    await vi.advanceTimersByTimeAsync(59_999);
    expect(notice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(notice).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(watch.lastState()?.kind).toBe("between-requests");
    expect(notice).toHaveBeenCalledTimes(quietConnection === "unknown" ? 1 : 4);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(notice.mock.calls.at(-1)?.[0]).toContain("It may be stuck");
  } finally {
    current.stopQuietWatch?.();
  }
});
