import { describe, expect, it } from "vitest";

import { markdown } from "./markdown.ts";
import { lineText, lineWidth, type Line } from "./style.ts";
import { BASE_THEME, themeOn } from "./theme.ts";

const REPLY = `## Pricing, compared

**Acme** is *cheapest*, but its [terms](https://acme.example/legal/terms) end in June.
A second line stays a line.

1. Read the \`pricing.md\` file
2. Compare the tiers:
   - Free
   - Pro, with a long note about what is and is not part of it

- [x] Checked
- [ ] Not yet

| Plan | Price | Notes |
|:--|--:|---|
| Free | $0 | One bot |
| Pro | $20 | Everything in Free, and routines that run every hour |

\`\`\`ts
const price = 20; // dollars
\`\`\`

> Prices may change.

See https://acme.example or <b>ask</b>.`;

const drawn = (source: string, columns: number) => markdown(source, columns, BASE_THEME).map(lineText).join("\n");
const spanWith = (lines: Line[], text: string) => lines.flat().find((part) => part.text.includes(text));

describe("a reply in the terminal", () => {
  it("reads like the page the app draws", () => {
    expect(drawn(REPLY, 60)).toMatchInlineSnapshot(`
      "Pricing, compared

      Acme is cheapest, but its terms (acme.example/legal/terms)
      end in June.
      A second line stays a line.

      1. Read the pricing.md file
      2. Compare the tiers:
         • Free
         • Pro, with a long note about what is and is not part of
           it

      ☑ Checked
      ☐ Not yet

      Plan  Price  Notes
      ────  ─────  ───────────────────────────────────────────────
      Free     $0  One bot
      Pro     $20  Everything in Free, and routines that run every
                   hour

       ts
       const price = 20; // dollars

      ▎ Prices may change.

      See https://acme.example or <b>ask</b>."
    `);
  });

  it("never draws wider than it was given", () => {
    for (const theme of [BASE_THEME, themeOn(0x101418, 0xf0f0f0)]) {
      for (const columns of [8, 13, 24, 40, 61, 120]) {
        for (const line of markdown(REPLY, columns, theme)) expect(lineWidth(line)).toBeLessThanOrEqual(columns);
      }
    }
  });

  it("shows where a link goes, whatever its words say", () => {
    expect(drawn("[https://good.example](https://evil.example/login)", 80)).toBe("https://good.example (evil.example/login)");
    expect(drawn("<https://good.example>", 80)).toBe("https://good.example");
    expect(drawn("[](https://bare.example)", 80)).toBe("https://bare.example");
    expect(spanWith(markdown("[docs](https://a.example/x)", 80, BASE_THEME), "docs")!.style!.link).toBe("https://a.example/x");
  });

  it("keeps what a reply says when it is not Markdown at all", () => {
    expect(drawn("a < b && c > d\n  two   spaces\n#hashtag 5 * 3 * 2 snake_case_name ~/file~", 80)).toBe("a < b && c > d\ntwo   spaces\n#hashtag 5 * 3 * 2 snake_case_name ~/file~");
    expect(drawn("", 80)).toBe("");
    expect(drawn("\u001b[31mred\u001b[0m \u202etxt", 80)).toBe("red txt");
  });

  it("keeps code as it was written, indentation and all", () => {
    expect(drawn("```py\ndef f(x):\n    return x\n```", 40)).toBe(" py\n def f(x):\n     return x");
    expect(drawn("```diff\n-old\n+new\n```", 40)).toBe(" diff\n -old\n +new");
  });

  it("stacks a table that cannot fit as columns", () => {
    expect(drawn("| Plan | Price | Notes |\n|--|--|--|\n| Free | $0 | One bot |\n| Pro | $20 | More |", 14)).toBe("Plan: Free\nPrice: $0\nNotes: One bot\n\nPlan: Pro\nPrice: $20\nNotes: More");
  });
});
