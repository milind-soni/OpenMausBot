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

  it("never cuts away the place a link leads to", () => {
    const beside = (url: string) => /\((.*)\)$/s.exec(lineText(markdown(`[here](${url})`, 400, BASE_THEME)[0]!))?.[1];
    const sub = `accounts.google.com.${"a".repeat(60)}.evil.example`;
    expect(beside(`https://${sub}/login`)).toBe(`${sub}…`);
    expect(beside("https://accounts.google.com:password-for-your-own-account@evil.example/login")).toBe("evil.example/login");
    expect(beside("https://accounts.google.com%2f@evil.example")).toBe("evil.example");
    expect(beside("https://good.example\\\\@evil.example")).toBe("good.example\\@evil.example");
    expect(beside("https://g\u043e\u043egle.com/login")).toBe("xn--ggle-55da.com/login");
    expect(beside(`mailto:${sub.replace(".", "@")}?subject=Hi`)).toBe(`${sub.replace(".", "@")}…`);
    expect(beside(`https://www.a.example:8443/${"p".repeat(60)}/end`)).toBe(`a.example:8443/${"p".repeat(32)}…`);
    expect(beside("https://ja.wikipedia.org/wiki/\u65e5\u672c/")).toBe("ja.wikipedia.org/wiki/\u65e5\u672c");
    expect(beside("docs/readme.md")).toBe("docs/readme.md");
  });

  it("names the place beside an address that begins with another", () => {
    const url = "https://accounts.google.com:password@evil.example/login";
    for (const written of [`<${url}>`, `[](${url})`]) expect(drawn(written, 200)).toBe(`${url} (evil.example/login)`);
    expect(drawn("<https://ja.wikipedia.org/wiki/\u65e5\u672c> www.a.example <ana@a.example>", 200)).toBe("https://ja.wikipedia.org/wiki/\u65e5\u672c www.a.example ana@a.example");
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
