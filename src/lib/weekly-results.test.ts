import { expect, it } from "vitest";
import { weeklyResults } from "./weekly-results";

it("counts only distinct reports in the last seven days, without including their content", () => {
  const now = 1000000000;
  const report = { kind: "result", at: now, id: "a", text: "private", unread: true, tab: "info", origin: { botId: "one", threadId: "t", messageId: "m" } };
  expect(weeklyResults([
    report, { ...report, id: "b" }, { ...report, id: "c", origin: undefined, tab: "done" },
    { ...report, kind: "ask", id: "d", origin: undefined }, { ...report, at: now - 8 * 86400000, id: "e", origin: undefined },
  ], now)).toEqual({ reports: 2, unread: 1, bots: 1 });
});
