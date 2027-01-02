import { expect, it } from "vitest";
import { afterCompactionContext } from "./compaction-resend.ts";

it("hands back the changing instructions and a running routine's own, word for word, ahead of the digests", () => {
  const context = afterCompactionContext({ volatile: "Memory:\n- Never post without showing a draft.", routinePrompt: "Open the dashboard and report new signups.", digests: ["[What Bot did in an earlier turn]"] });
  expect(context).toContain("It replaces any earlier copy:\n\nMemory:\n- Never post without showing a draft.");
  expect(context).toContain("word for word:\n\nOpen the dashboard and report new signups.");
  expect(context.indexOf("Never post")).toBeLessThan(context.indexOf("Open the dashboard"));
  expect(context.endsWith("[What Bot did in an earlier turn]")).toBe(true);
});

it("adds nothing for a part the turn never had", () => {
  expect(afterCompactionContext({ volatile: "  ", digests: [] })).toBe("");
  expect(afterCompactionContext({ digests: ["only a digest"] })).toBe("only a digest");
});
