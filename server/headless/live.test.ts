import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import english from "../../src/locales/en.json" with { type: "json" };
import { LiveTurns, STEP_WORDS, stepWords } from "./live.ts";

const event = (said: Record<string, unknown>) => ({ eventId: "e", provider: "claude", threadId: "t", createdAt: "", turnId: "turn", ...said }) as unknown as RuntimeEvent;

function turns(...events: Array<Record<string, unknown>>) {
  const live = new LiveTurns();
  for (const said of events) live.note(event(said));
  return live;
}

describe("a step in words", () => {
  it("reads as it does in the app", () => {
    expect(STEP_WORDS).toEqual(Object.fromEntries(Object.keys(STEP_WORDS).map((key) => [key, (english as Record<string, string>)[`chat.activity.${key}`]])));
  });

  it("says how much of a file is written", () => {
    expect(stepWords({ activity: "write", target: "table.md", bytes: 3_000 })).toBe("Writing table.md · 2 KB");
    expect(stepWords({ activity: "write", target: "table.md", bytes: 90 })).toBe("Writing table.md");
  });
});

describe("a running turn", () => {
  it("goes from its tools to its reply, and is gone once it ends", () => {
    const live = turns({ type: "turn.started", engineStart: "cold" });
    expect(live.of("t")!.step).toEqual({ activity: "connecting" });
    for (const said of [{ type: "session.started", sessionId: "s" }, { type: "item.started", itemType: "tool", itemId: "a", title: "WebFetch", step: { activity: "fetch", target: "acme.example" } }]) live.note(event(said));
    expect(stepWords(live.of("t")!.step)).toBe("Reading acme.example");
    expect(live.of("t")!.steps).toBe(1);
    live.note(event({ type: "content.delta", streamKind: "assistant_text", itemId: "r", delta: "Acme " }));
    live.note(event({ type: "content.delta", streamKind: "assistant_text", itemId: "r", delta: "is cheapest" }));
    expect(live.of("t")).toMatchObject({ step: { activity: "reply" }, replies: [{ text: "Acme is cheapest", done: false }] });
    live.note(event({ type: "turn.completed", ok: true }));
    expect(live.of("t")).toBeUndefined();
  });

  it("drops the live words once the conversation has them as a message", () => {
    const live = turns({ type: "content.delta", streamKind: "assistant_text", itemId: "r", delta: "Done." }, { type: "item.completed", itemType: "assistant_text", itemId: "r", text: "Done." });
    live.saved("t", { role: "user", kind: "text" });
    expect(live.of("t")!.replies).toHaveLength(1);
    live.saved("t", { role: "bot", kind: "text", itemId: "r" });
    expect(live.of("t")!.replies).toEqual([]);
  });

  it("shows no reply from its middle after frames were missed, only the next one", () => {
    const live = turns({ type: "content.delta", streamKind: "assistant_text", itemId: "r", delta: "The first half" });
    live.gap();
    live.note(event({ type: "content.delta", streamKind: "assistant_text", itemId: "r", delta: " and the second" }));
    expect(live.of("t")!.replies).toEqual([]);
    live.note(event({ type: "item.completed", itemType: "assistant_text", itemId: "r", text: "The first half and the second" }));
    live.note(event({ type: "content.delta", streamKind: "assistant_text", itemId: "next", delta: "Then" }));
    expect(live.of("t")!.replies).toMatchObject([{ text: "Then" }]);
  });
});
