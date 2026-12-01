import { useEffect, useRef, useState } from "react";
import { reducedMotion } from "@/components/MenuMotion";

/** Time constant for draining a bursty stream delta smoothly across animation frames. */
const CATCHUP_MS = 110;
const MIN_CHARS_PER_SEC = 140;
/**
 * Small token-by-token deltas (<= 36 chars) already arrive at a smooth cadence; pass them through
 * synchronously so steady streaming adds zero latency or extra renders, and engage multi-frame
 * pacing only when a provider flushes a large burst at once.
 */
export const PACE_BURST_THRESHOLD = 36;

/**
 * Advances `shown` toward `target.length` for one frame (`dtMs`), snapping forward to the next
 * whitespace boundary when one sits close by so partial words do not flicker mid-stream.
 */
export function nextPacedLength(shown: number, target: string, dtMs: number): number {
  const goal = target.length;
  if (shown >= goal) return goal;
  const gap = goal - shown;
  const dt = Math.min(Math.max(dtMs, 4), 64);
  const step = Math.max(Math.ceil((gap * dt) / CATCHUP_MS), Math.ceil((MIN_CHARS_PER_SEC * dt) / 1000));
  let next = Math.min(goal, shown + step);
  if (next < goal) {
    const lookahead = Math.min(goal, next + 12);
    for (let i = next; i < lookahead; i++) {
      const ch = target.charCodeAt(i);
      if (ch === 32 || ch === 10 || ch === 9) {
        next = i + 1;
        break;
      }
    }
  }
  return next;
}

/**
 * Smooths bursty streaming text deltas across requestAnimationFrame ticks while keeping small
 * steady deltas, initial mount, stream completion, hidden tabs, and reduced motion instantaneous.
 */
export function usePacedText(target: string, active: boolean): string {
  const [, setTick] = useState(0);
  const shownRef = useRef(target.length);
  const targetRef = useRef(target);
  const rafRef = useRef(0);
  const lastAtRef = useRef(0);

  targetRef.current = target;

  const canPace =
    active &&
    typeof requestAnimationFrame === "function" &&
    !reducedMotion() &&
    (typeof document === "undefined" || !document.hidden);

  const backlog = target.length - shownRef.current;
  const pacingNow = canPace && (rafRef.current !== 0 ? backlog > 0 : backlog > PACE_BURST_THRESHOLD);
  if (!pacingNow) {
    shownRef.current = target.length;
  } else if (shownRef.current > target.length) {
    shownRef.current = target.length;
  }

  useEffect(() => {
    if (!pacingNow) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      return;
    }

    if (rafRef.current) return;
    lastAtRef.current = performance.now();

    const tick = (now: number) => {
      rafRef.current = 0;
      const latest = targetRef.current;
      const dt = now - lastAtRef.current;
      lastAtRef.current = now;
      const next = nextPacedLength(shownRef.current, latest, dt);
      shownRef.current = next;
      setTick((value) => value + 1);
      if (next < latest.length) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [pacingNow, target.length]);

  useEffect(
    () => () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    },
    [],
  );

  return shownRef.current >= target.length ? target : target.slice(0, shownRef.current);
}
