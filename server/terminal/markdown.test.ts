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

  it("shows a text as it was written when the parser would need minutes for it", () => {
    const tangled = {
      lists: "- ".repeat(20_000), quotes: ">".repeat(20_000), numbers: "1. ".repeat(20_000), both: "- > ".repeat(20_000),
      emphasis: `${"*a ".repeat(20_000)}b${"*".repeat(20_000)}`, strong: `${"**a ".repeat(20_000)}b${" a**".repeat(20_000)}`,
      pictures: `${"![".repeat(20_000)}a${"](b)".repeat(20_000)}`, footnotes: "[^a]: ".repeat(20_000), cells: `${"|a".repeat(20_000)}|\n${"|-".repeat(20_000)}|`,
      steps: Array.from({ length: 60 }, (_, at) => `${" ".repeat(80 * at)}${"- ".repeat(40)}x`).join("\n"),
      tables: `|a|b|\n|-|-|\n${"|c|d|\n".repeat(200)}\n`.repeat(160), lines: `${"- ".repeat(99)}x\n`.repeat(1_000),
    };
    for (const [name, text] of Object.entries(tangled)) {
      const lines = markdown(`${text}x`, 80, BASE_THEME);
      expect(lines.map(lineText).join("").replace(/\s/g, ""), name).toBe(`${text}x`.replace(/\s/g, ""));
      expect(Math.max(...lines.map(lineWidth)), name).toBeLessThanOrEqual(80);
    }
  });

  it("shows a text that cannot be drawn as it was written", () => {
    const broken = { ...BASE_THEME, get link(): never { throw new RangeError("Maximum call stack size exceeded"); } };
    expect(markdown("**See** [this](https://a.example)", 80, broken).map(lineText)).toEqual(["**See** [this](https://a.example)"]);
  });

  it("leaves words room in lists and quotes that have none left to stand in", () => {
    const nested = (mark: string) => Array.from({ length: 12 }, (_, at) => `${mark.trim() === ">" ? mark.repeat(at) : " ".repeat(mark.length * at)}${mark}level ${at + 1} has its words`).join("\n");
    for (const mark of ["- ", "> ", "1. "]) {
      for (const columns of [8, 20, 24, 40, 80]) {
        const lines = markdown(nested(mark), columns, BASE_THEME);
        expect(Math.max(...lines.map(lineWidth)), `${mark}${columns}`).toBeLessThanOrEqual(columns);
        const words = lines.map(lineText).join(" ").replace(/[^a-z0-9]+/g, " ");
        for (let level = 1; level <= 12; level++) expect(words, `${mark}${columns}`).toContain(`level ${level} has its words`);
      }
    }
    expect(drawn("- a\n  - b\n    - c", 40)).toBe("\u2022 a\n  \u2022 b\n    \u2022 c");
  });

  it("keeps code as it was written, indentation and all", () => {
    expect(drawn("```py\ndef f(x):\n    return x\n```", 40)).toBe(" py\n def f(x):\n     return x");
    expect(drawn("```diff\n-old\n+new\n```", 40)).toBe(" diff\n -old\n +new");
  });

  it("stacks a table that cannot fit as columns", () => {
    expect(drawn("| Plan | Price | Notes |\n|--|--|--|\n| Free | $0 | One bot |\n| Pro | $20 | More |", 14)).toBe("Plan: Free\nPrice: $0\nNotes: One bot\n\nPlan: Pro\nPrice: $20\nNotes: More");
  });

  it("keeps every line of a cell when a table is stacked", () => {
    expect(drawn("| Plan | Monthly<br>price | Notes |\n|--|--|--|\n| Pro | $20 | One bot<br>Three seats<br/>Mail |\n| Free | | None |", 20))
      .toBe("Plan: Pro\nMonthly price: $20\nNotes: One bot\n  Three seats\n  Mail\n\nPlan: Free\nMonthly price: \nNotes: None");
  });
  it("wraps a stacked table label without clipping its value", () => {
    const source = "| abcdefgh<br>abcdefghi | Price | Notes |\n|--|--|--|\n| x<br>more | $20 | One bot |";
    const lines = markdown(source, 20, BASE_THEME);
    expect(lines.every((line) => lineWidth(line) <= 20)).toBe(true);
    expect(lines.map(lineText)).toEqual(["abcdefgh abcdefghi:", "  x", "  more", "Price: $20", "Notes: One bot"]);
  });
  it("keeps wide styled glyphs intact when a stacked label leaves one column", () => {
    const source = "| abcdefgh<br>abcdefgh | Price | Notes |\n|--|--|--|\n| **界**<br>*👩‍💻* | $20 | One bot |";
    const lines = markdown(source, 20, BASE_THEME);
    expect(lines.every((line) => lineWidth(line) <= 20)).toBe(true);
    expect(lines.map(lineText)).toEqual(["abcdefgh abcdefgh:", "  界", "  👩‍💻", "Price: $20", "Notes: One bot"]);
    expect(spanWith(lines, "界")?.style?.bold).toBe(true);
    expect(spanWith(lines, "👩‍💻")?.style?.italic).toBe(true);
  });

  it("does not add an empty value line beneath a stacked label", () => {
    const source = "| abcdefgh<br>abcdefghi | Price | Notes |\n|--|--|--|\n| | $20 | One bot |";
    expect(drawn(source, 20)).toBe("abcdefgh abcdefghi:\nPrice: $20\nNotes: One bot");
  });

  it.each([[1, "A\n:\nx\ny\nB\n:\nz"], [2, "A:\nx\ny\nB:\nz"]])(
    "keeps stacked values visible at %i columns",
    (columns, expected) => {
      const source = "| A | B |\n|---|---|\n| x<br>y | z |";
      const lines = markdown(source, columns, BASE_THEME);
      expect(lines.every((line) => lineWidth(line) <= columns)).toBe(true);
      expect(lines.map(lineText).join("\n")).toBe(expected);
    },
  );
});
