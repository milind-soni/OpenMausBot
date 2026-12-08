import { describe, expect, it } from "vitest";
import { reachWords } from "./message-reach";

describe("the line under a person's tagged room line", () => {
  it("names whom it reached, the bots it woke and who can't see the thread", () => {
    expect(reachWords({ people: ["Theo", "Priya"], bots: ["Echo"], unseen: [] })).toBe("Reached Theo and Priya · Woke Echo");
    expect(reachWords({ people: [], bots: [], unseen: ["Design"] })).toBe("Design can't see this thread");
    expect(reachWords({ people: ["Kofi"], bots: [], unseen: ["Finance", "Ana"] })).toBe("Reached Kofi · Finance and Ana can't see this thread");
    expect(reachWords({ people: ["Priya"], bots: [], unseen: ["Priya", "Design"] }), "a tag reaches someone who can't open the thread")
      .toBe("Priya got it but can't open this thread · Design can't see this thread");
  });

  it("says so when it reached nobody", () => {
    expect(reachWords({ people: [], bots: [], unseen: [] })).toBe("Reached nobody");
  });
});
