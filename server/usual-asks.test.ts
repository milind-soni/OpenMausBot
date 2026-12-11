import { describe, expect, it } from "vitest";

import { mergeUsualAsks, offered, otherUsualLines, parseUsualAsks, renderUsualAsks, type UsualAsk } from "./usual-asks.ts";

const ask = (text: string, seen: number, last: string): UsualAsk => ({ text, seen, last });

describe("usual asks", () => {
  it("reads back what it writes", () => {
    const asks = [ask("MRR and ARR", 4, "2026-12-10"), ask("Check the deploy · status", 1, "2026-12-01")];
    const file = renderUsualAsks(asks);
    expect(file).toContain("title: Usual asks");
    expect(file).toContain("description: What the person keeps asking this bot for; offered when they come back.");
    expect(file).toContain("- MRR and ARR · seen 4 · last 2026-12-10");
    expect(parseUsualAsks(file)).toEqual(asks);
  });

  it("keeps lines that are not asks when the file is rewritten", () => {
    const file = `${renderUsualAsks([ask("MRR and ARR", 1, "2026-12-10")])}Ask about churn on Mondays\n- not an ask · seen x\n`;
    const other = otherUsualLines(file);
    expect(other).toEqual(["Ask about churn on Mondays", "- not an ask · seen x"]);
    const again = renderUsualAsks(mergeUsualAsks(parseUsualAsks(file), [{ text: "MRR and ARR", count: 1 }], [], "2026-12-11"), other);
    expect(again).toContain("- MRR and ARR · seen 2 · last 2026-12-11");
    expect(otherUsualLines(again)).toEqual(other);
  });

  it("merges a repeat into one ask", () => {
    const merged = mergeUsualAsks([ask("MRR and ARR", 2, "2026-12-01")], [{ text: "mrr and arr.", count: 2 }, { text: "The deploy check", count: 1 }], [], "2026-12-11");
    expect(merged).toEqual([ask("MRR and ARR", 4, "2026-12-11"), ask("The deploy check", 1, "2026-12-11")]);
  });

  it("drops a declined ask", () => {
    expect(mergeUsualAsks([ask("MRR and ARR", 5, "2026-12-01"), ask("Inbox summary", 3, "2026-12-01")], [], ["MRR and ARR"], "2026-12-11"))
      .toEqual([ask("Inbox summary", 3, "2026-12-01")]);
  });

  it("drops an ask unseen for 30 days", () => {
    expect(mergeUsualAsks([ask("Old ask", 9, "2026-11-10"), ask("Kept ask", 3, "2026-11-11")], [], [], "2026-12-11"))
      .toEqual([ask("Kept ask", 3, "2026-11-11")]);
  });

  it("offers only asks seen three times, at most three", () => {
    const asks = [ask("a", 2, "2026-12-10"), ask("b", 3, "2026-12-01"), ask("c", 5, "2026-12-01"), ask("d", 3, "2026-12-09"), ask("e", 4, "2026-12-02")];
    expect(offered(asks).map((item) => item.text)).toEqual(["c", "e", "d"]);
  });
});
