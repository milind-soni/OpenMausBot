import { describe, expect, it } from "vitest";
import { joinStanding, splitStanding, STANDING_HEADING } from "./standing-rules.ts";

describe("a routine's lasting rules", () => {
  it("reads the bullets under the heading at the end as rules and the rest as the body", () => {
    expect(splitStanding(`Check the orders page.\n\n${STANDING_HEADING}\n- Always attach the sheet\n- Never post before 9`))
      .toEqual({ body: "Check the orders page.", rules: ["Always attach the sheet", "Never post before 9"] });
    expect(splitStanding("Check the orders page.\n## rules for every run\n* Use the browser\n\n• Reply in Hindi\n"))
      .toEqual({ body: "Check the orders page.", rules: ["Use the browser", "Reply in Hindi"] });
  });

  it("leaves the text whole when there is no such ending, so nothing is hidden from the person", () => {
    for (const text of ["Check the orders page.", `Task.\n\n${STANDING_HEADING}\n`, `${STANDING_HEADING}\n- One\nThen send the report.`, "- a list\n- of steps"]) {
      expect(splitStanding(text)).toEqual({ body: text, rules: [] });
    }
  });

  it("puts back exactly what it took apart, as the person types", () => {
    for (const [body, rules] of [["Check it.\n", ["Always "]], ["", ["One", ""]], ["A\n\nB  ", ["x  y"]]] as const) {
      expect(splitStanding(joinStanding(body, rules))).toEqual({ body, rules });
    }
    expect(joinStanding("Check it.", [])).toBe("Check it.");
    expect(joinStanding("Check it.", ["two\nlines"])).toBe(`Check it.\n\n${STANDING_HEADING}\n- two lines`);
  });
});
