import { afterEach, expect, it, vi } from "vitest";
import { applyMeetingAccess } from "../included-services.ts";
import { createDecider, meetingReady } from "./index.ts";
import { meetingPick } from "./meeting-routing.ts";

const config = {} as Parameters<typeof meetingReady>[0];
const input = { person: "Alex", room: "Studio", line: "Check the layout and fix the code", history: [{ speaker: "Alex", text: "I am Alex" }],
  members: [{ id: "a", name: "Maya" }, { id: "b", name: "Theo" }] };
const access = (value: unknown) => applyMeetingAccess({ type: "openmausbot:included-meeting", access: value });
afterEach(() => { access(null); });

it("uses the desktop relay only for meetings, honors opt-out and drops the grant on sign-out", async () => {
  access({ url: "https://relay.example.test/api/cloud/services/decider", token: "omb_md_" + "x".repeat(43) });
  expect(meetingReady(config)).toBe(true);
  expect(meetingReady({ ...config, decider: { enabled: false } })).toBe(false);
  expect(meetingReady({ ...config, decider: { jobs: { roomRouting: false } } })).toBe(false);
  const pick = (choice: string) => ({ type: "choice", choice, probabilities: { [choice]: 0.98, __nobody__: 0.02 } });
  const request = vi.fn<typeof fetch>(async () => Response.json({ answers: { answer: pick("a"), several: { type: "noul", noul: 0.2 }, first: pick("a"), last: pick("b") } }));
  const decider = createDecider({ config: () => config, fetch: request });
  expect(await meetingPick(decider, input, new AbortController().signal)).toEqual(["a", "b"]);
  expect(request).toHaveBeenCalledTimes(1);
  const [url, init] = request.mock.calls[0]!;
  expect(String(url)).toBe("https://relay.example.test/api/cloud/services/decider/v1/systemone");
  expect(new Headers(init?.headers).get("x-omb-seam")).toBe("meetingRouting");
  expect(String(init?.body)).not.toContain("Alex");
  expect(String(init?.body)).not.toContain("__everyone__");
  access(null);
  expect(meetingReady(config)).toBe(false);
});

it("falls back without waiting for an unresponsive provider beyond the meeting deadline", async () => {
  vi.useFakeTimers();
  try {
    const decider = createDecider({ config: () => ({ ...config, decider: { key: "synthetic", enabled: true } }), fetch: () => new Promise(() => {}) });
    const pending = meetingPick(decider, input, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it("includes a fourth speaker when Jev picks the whole team", async () => {
  const members = [...input.members, { id: "c", name: "Ravi" }, { id: "d", name: "Drew" }];
  const request = vi.fn<typeof fetch>(async () => Response.json({ answers: {
    answer: { type: "choice", choice: "a", probabilities: { a: 0.28, b: 0.26, c: 0.24, d: 0.22 } },
    several: { type: "noul", noul: 0.99 },
  } }));
  const decider = createDecider({ config: () => ({ ...config, decider: { key: "synthetic", enabled: true } }), fetch: request });
  expect(await meetingPick(decider, { ...input, line: "Thoughts from the whole team?", members }, new AbortController().signal)).toEqual(["a", "b", "c", "d"]);
});
