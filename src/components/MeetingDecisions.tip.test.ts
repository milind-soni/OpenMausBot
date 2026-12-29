// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { config: { decider: { provider: "jev", enabled: true, meetings: { by: "key", enabled: fixture.enabled } } } }, dispatch: () => {} }),
}));
vi.mock("@/lib/meeting", () => ({ endedMeetingThread: () => "meeting-thread" }));
vi.mock("./ProIntroduction", () => ({ useCloudPlan: () => null }));

const { MeetingJevTip } = await import("./MeetingDecisions");
const { answerMeetingTip } = await import("@/lib/meeting-decisions");

it("stays away once the switch in Settings was turned off while the thread was open", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = () => flushSync(() => root.render(createElement(MeetingJevTip, { threadId: "meeting-thread" })));
  const tip = () => container.querySelector("[data-testid=meeting-jev-tip]");
  show();
  expect(tip()).toBeNull();
  fixture.enabled = false;
  show();
  expect(tip()).not.toBeNull();
  answerMeetingTip();
  show();
  expect(tip()).toBeNull();
  flushSync(() => root.unmount());
});
