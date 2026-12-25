import { afterEach, expect, it, vi } from "vitest";
import { applyMeetingAccess } from "../included-services.ts";
import { createDecider, deciderReady, deciderSavePatch, describeMeetingDecisions, meetingReady } from "./index.ts";
import { meetingPick } from "./meeting-routing.ts";

type Config = Parameters<typeof meetingReady>[0];
const set = (decider: Config["decider"]) => ({ decider } as Config);
const PLAN = { url: "https://relay.example.test/api/cloud/services/decider", token: "omb_md_" + "x".repeat(43) };
const config = set({ jobs: { meetingRouting: true } });
const ownKey = set({ key: "synthetic", enabled: true, jobs: { roomRouting: true } });
const input = { person: "Alex", room: "Studio", line: "Check the layout and fix the code", history: [{ speaker: "Alex", text: "I am Alex" }],
  members: [{ id: "a", name: "Maya" }, { id: "b", name: "Theo" }] };
const access = (value: unknown, note = {}) => applyMeetingAccess({ type: "openmausbot:included-meeting", access: value, ...note });
afterEach(() => { access(null); });

it("uses the desktop relay only for meetings, honors opt-out and drops the grant on sign-out", async () => {
  access(PLAN);
  expect(meetingReady(config)).toBe(true);
  expect(meetingReady(set({ jobs: { meetingRouting: false } }))).toBe(false);
  expect(deciderReady(config, "roomRouting")).toBe(false);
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

it.each([[400, "unknown_seam"], [402, "subscription_inactive"], [403, "forbidden"]])("leaves the choice to the meeting's own AI when Cloud answers %i", async (status, code) => {
  access(PLAN);
  const request = vi.fn<typeof fetch>(async () => Response.json({ error: { code } }, { status }));
  const decider = createDecider({ config: () => config, fetch: request });
  expect(await meetingPick(decider, input, new AbortController().signal)).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it("gives no answer, without waiting for an unresponsive provider beyond the meeting deadline", async () => {
  vi.useFakeTimers();
  try {
    const decider = createDecider({ config: () => ownKey, fetch: () => new Promise(() => {}) });
    const pending = meetingPick(decider, input, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("includes a fourth speaker when Jev picks the whole team", async () => {
  const members = [...input.members, { id: "c", name: "Ravi" }, { id: "d", name: "Drew" }];
  const request = vi.fn<typeof fetch>(async () => Response.json({ answers: {
    answer: { type: "choice", choice: "a", probabilities: { a: 0.28, b: 0.26, c: 0.24, d: 0.22 } },
    several: { type: "noul", noul: 0.99 },
  } }));
  const decider = createDecider({ config: () => ownKey, fetch: request });
  expect(await meetingPick(decider, { ...input, line: "Thoughts from the whole team?", members }, new AbortController().signal)).toEqual(["a", "b", "c", "d"]);
});

it("keeps the likeliest teammate when a big room leaves everyone under the cutoff", async () => {
  const members = ["a", "b", "c", "d", "e", "f"].map(id => ({ id, name: id.toUpperCase() }));
  const request = vi.fn<typeof fetch>(async () => Response.json({ answers: {
    answer: { type: "choice", choice: "b", probabilities: { a: 0.16, b: 0.19, c: 0.16, d: 0.16, e: 0.16, f: 0.16 } },
    several: { type: "noul", noul: 0.9 },
  } }));
  const decider = createDecider({ config: () => ownKey, fetch: request });
  expect(await meetingPick(decider, { ...input, line: "Thoughts from a few of you?", members }, new AbortController().signal)).toEqual(["b"]);
});

it("lets a plan turn meetings on with no key saved, and waits for the person to do it", () => {
  expect(describeMeetingDecisions(set(undefined))).toEqual({ enabled: false });
  access(PLAN);
  // Clearing the last key leaves the helper models' own switch off; a plan's meetings don't wait on it.
  expect(describeMeetingDecisions(set({ enabled: false, jobs: { roomRouting: true } }))).toEqual({ by: "plan", enabled: false });
  const saved = deciderSavePatch({ jobs: { meetingRouting: true } }, { enabled: false, jobs: { roomRouting: true } });
  if (!saved.ok) throw new Error("refused");
  expect(saved.patch.jobs).toEqual({ roomRouting: true, meetingRouting: true });
  expect(describeMeetingDecisions(set({ enabled: false, ...saved.patch }))).toEqual({ by: "plan", enabled: true });
});

it("uses the person's own Jev key first, once they turned Jev on, with a switch of its own", () => {
  access(PLAN);
  expect(describeMeetingDecisions(ownKey)).toEqual({ by: "key", enabled: true });
  expect(describeMeetingDecisions(set({ ...ownKey.decider, jobs: { roomRouting: true, meetingRouting: false } }))).toEqual({ by: "key", enabled: false });
  expect(describeMeetingDecisions(set({ ...ownKey.decider, jobs: undefined }))).toEqual({ by: "key", enabled: false });
  expect(describeMeetingDecisions(set({ ...ownKey.decider, enabled: false }))).toEqual({ by: "key", enabled: false });
  // Choosing a custom endpoint for rooms is no word about Jev; the meeting's own switch is.
  expect(describeMeetingDecisions(set({ ...ownKey.decider, provider: "custom" }))).toEqual({ by: "key", enabled: false });
  expect(describeMeetingDecisions(set({ ...ownKey.decider, provider: "custom", jobs: { meetingRouting: true } }))).toEqual({ by: "key", enabled: true });
  expect(describeMeetingDecisions(set({ ...ownKey.decider, provider: "off" }))).toBeUndefined();
  expect(meetingReady(set({ ...ownKey.decider, provider: "off" }))).toBe(false);
});

it("says when Cloud gives this sign-in no meeting decisions, until it does or the sign-in ends", () => {
  access(null, { offered: false });
  expect(describeMeetingDecisions(config)).toEqual({ enabled: false, refused: true });
  access(PLAN);
  expect(describeMeetingDecisions(config)).toEqual({ by: "plan", enabled: true });
  access(null);
  expect(describeMeetingDecisions(config)).toEqual({ enabled: false });
});
