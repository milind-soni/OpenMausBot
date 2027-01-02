import { expect, it } from "vitest";
import { redactBotAuthored } from "./message-redaction.ts";
import { mask } from "./redact.ts";

it("scrubs every tool preview even with an empty name, without changing the caller's tool", () => {
  const secret = "sk-" + "x".repeat(24);
  const tool = {
    name: "", itemId: "call", label: secret, spoken: secret, problem: secret,
    input: secret, output: secret, summary: secret, displaySummary: secret,
    whose: { person: secret, app: secret },
    step: { activity: "command" as const, target: secret, detail: secret },
  };
  const before = structuredClone(tool);
  const result = redactBotAuthored({ role: "bot", kind: "activity", tool });
  const safe = mask(secret);
  expect(result.tool).toEqual({
    name: "", itemId: "call", label: safe, spoken: safe, problem: safe,
    input: safe, output: safe, summary: safe, displaySummary: safe,
    whose: { person: safe, app: safe },
    step: { activity: "command", target: safe, detail: safe },
  });
  expect(tool).toEqual(before);
});
