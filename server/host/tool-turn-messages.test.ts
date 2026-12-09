import { expect, it } from "vitest";
import { createToolTurnMessages } from "./tool-turn-messages.ts";

it("retires only the associations owned by the ended turn or detached engine", () => {
  const pending = createToolTurnMessages();
  pending.start("shared-thread", "interrupted", "tool", "old-message", "first");
  pending.start("shared-thread", "active", "tool", "active-message", "second");
  pending.start("other-thread", "retired", "tool", "retired-message", "first");
  pending.start("other-thread", "detached", "tool", "detached-message", "first");

  pending.end("shared-thread", "interrupted");
  expect(pending.take("shared-thread", "interrupted", "tool")).toBeUndefined();
  pending.retire("retired");
  expect(pending.take("other-thread", "retired", "tool")).toBeUndefined();
  pending.detach("first");
  expect(pending.take("other-thread", "detached", "tool")).toBeUndefined();
  expect(pending.take("shared-thread", "active", "tool")).toBe("active-message");
  expect(pending.take("shared-thread", "active", "tool")).toBeUndefined();
});

it("leaves an activity with no known turn untouched by a late result", () => {
  const pending = createToolTurnMessages();
  pending.start("thread", undefined, "tool", "unowned-row", "engine");
  pending.start("thread", "sibling", "tool", "live-row", "engine");

  pending.end("thread", "interrupted");
  expect(pending.take("thread", undefined, "tool")).toBeUndefined();
  expect(pending.take("thread", "sibling", "tool")).toBe("live-row");
});
