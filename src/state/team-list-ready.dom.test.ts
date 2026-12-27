// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const wire = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("./api", () => ({ api: wire.api }));
vi.mock("@/lib/live-events", () => ({ listenLiveFrames: () => () => {} }));

const { LIST_WAIT_MS, useTeamListReady } = await import("./team-list-ready");
const { setTeamPeople } = await import("./team-people");

let root: Root, seen: boolean[], answer: (value: unknown) => void, fail: (cause: Error) => void;
function Probe({ on, team }: { on: boolean; team: string }) { seen.push(useTeamListReady(on, team)); return null; }
const draw = (team: string, on = true) => act(async () => root.render(createElement(Probe, { on, team })));
const people = () => act(async () => setTeamPeople({ people: [], me: null, admin: false, needsYou: [] }));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  wire.api.mockReset().mockReturnValue(new Promise((resolve, reject) => { answer = resolve; fail = reject; }));
  seen = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => { root.unmount(); setTeamPeople(null); });
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("waits for the people and the talks with them, and is never taken back", async () => {
  await draw("whole");
  await people();
  expect(seen.at(-1)).toBe(false);
  await act(async () => answer({ chats: [] }));
  expect(seen.at(-1)).toBe(true);
  await act(async () => setTeamPeople(null));
  expect(seen.at(-1)).toBe(true);
});

it("goes on without talks that could not be read", async () => {
  await draw("failed");
  await people();
  await act(async () => fail(new Error("offline")));
  expect(seen.at(-1)).toBe(true);
});

it("waits no longer than a moment, and not at all where the list is another one", async () => {
  await draw("slow", false);
  await act(async () => { vi.advanceTimersByTime(LIST_WAIT_MS); });
  expect(wire.api).not.toHaveBeenCalled();
  expect(seen.at(-1)).toBe(false);
  await draw("slow");
  await act(async () => { vi.advanceTimersByTime(LIST_WAIT_MS - 1); });
  expect(seen.at(-1)).toBe(false);
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(seen.at(-1)).toBe(true);
});
