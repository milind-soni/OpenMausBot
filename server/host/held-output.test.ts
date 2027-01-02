import { expect, it } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { createHeldOutput, HELD_OUTPUT_SIGNAL_MS } from "./held-output.ts";

const HELD = "HELD_WORDS";
const written = (threadId = "t"): RuntimeEvent => ({ eventId: "e1", provider: "fake", threadId, turnId: "turn-1", itemId: "turn-1:m1", createdAt: "2027-01-01T00:00:00.000Z",
  raw: { source: "fake", payload: HELD }, type: "content.delta", streamKind: "assistant_text", delta: HELD });

function setup() {
  let at = 1_000;
  const sent: RuntimeEvent[] = [];
  const held = createHeldOutput((event) => { sent.push(event); }, () => at);
  return { held, sent, pass: (ms: number) => { at += ms; } };
}

it("says that a held turn is alive with nothing of what it wrote", () => {
  const { held, sent } = setup();
  held.arrived(written());
  expect(sent).toEqual([{ eventId: expect.any(String), provider: "fake", providerInstanceId: undefined, threadId: "t", turnId: "turn-1",
    createdAt: "2027-01-01T00:00:00.000Z", type: "item.updated", itemType: "reasoning" }]);
  expect(sent[0]!.eventId).not.toBe("e1");
});

it("sends at most one signal per thread in its interval, and none while nothing arrives", () => {
  const { held, sent, pass } = setup();
  for (let ms = 0; ms < 2 * HELD_OUTPUT_SIGNAL_MS; ms += 50) {
    held.arrived(written());
    pass(50);
  }
  expect(sent).toHaveLength(2);
  held.arrived(written("other"));
  expect(sent).toHaveLength(3);
  pass(10 * HELD_OUTPUT_SIGNAL_MS);
  expect(sent).toHaveLength(3);
  held.arrived(written());
  expect(sent).toHaveLength(4);
});
