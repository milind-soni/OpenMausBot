/** How long after a `result` the CLI may announce, with `init`, the native turn for a steer sent
 * after the last model call (about 60 ms on 2.1.282). */
export const STEERED_CONTINUATION_GRACE_MS = 2_000;

/** How long a steered continuation may stay silent after its `init` (2.1.282 sends `status` within
 * milliseconds) before the turn closes on the held result. */
export const STEERED_CONTINUATION_SILENCE_MS = 30_000;

export const fakeTimerScale = (name: string) => Number(process.env[name] ?? "1") || 1;
export const steerGraceScale = () => fakeTimerScale("FAKE_CLAUDE_STEER_GRACE_SCALE");
export const steerSilenceScale = () => fakeTimerScale("FAKE_CLAUDE_STEER_SILENCE_SCALE");
