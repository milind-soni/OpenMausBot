// @vitest-environment happy-dom
import { StreamingReplyContext } from "@/state/live-reply";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import {
  ChatMarkdown,
  CodeBlock,
  HIGHLIGHT_CACHE_MAX,
  HIGHLIGHT_CACHE_MAX_CHARS,
  HIGHLIGHT_MAX_CHARS,
  MERMAID_CACHE_MAX_CHARS,
  samePeers,
  chatUrlTransform,
  diagramIsSaveable,
  localFilePath,
  normalizeMathDelimiters,
  textDirection,
  ensureChatKatex,
  messageNeedsKatex,
} from "./ChatMarkdown";

describe("diagram save eligibility", () => {
  it("saves only the SVG that was rendered from the source on screen", () => {
    expect(diagramIsSaveable("<svg/>", "graph TD", "graph TD")).toBe(true);
    expect(diagramIsSaveable("<svg/>", "graph TD", "graph LR")).toBe(false);
    expect(diagramIsSaveable(null, "graph TD", "graph TD")).toBe(false);
    expect(diagramIsSaveable("<svg/>", null, "graph TD")).toBe(false);
  });
});
import { getSnippetFileName, parseFenceInfo } from "@/lib/code-block";
import { markdownImageName, markdownImageOpenUrl } from "@/lib/markdown-image";
import { BotEditorStore, initialState, StoreProvider } from "@/state/store";
import { setLocale } from "@/lib/i18n";
import { ThreadRefsContext } from "./ThreadRefs";
import * as AttachmentPreview from "./AttachmentPreview";
import * as OutsideWorkspaceProbe from "./outside-workspace-probe";
import { messageReferencesFile } from "../../server/message-file";

// Most of this file pins Advanced mode's chrome; the Simple code block has its own tests below.
const mode = vi.hoisted(() => ({ advanced: true }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => mode.advanced,
  readAdvancedMode: () => mode.advanced,
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof React>();
  return { ...react, useEffect: vi.fn(react.useEffect) };
});

// The highlighter is created once per page, so tests replace what that instance calls rather than swapping the module.
const shiki = vi.hoisted(() => ({
  codeToHtml: vi.fn(async (_code: string, _options: unknown) => "<pre></pre>"),
  loadLanguage: vi.fn(async (_grammar: unknown) => undefined),
}));
vi.mock("shiki/core", () => ({
  createHighlighterCore: async () => ({
    codeToHtml: (code: string, options: unknown) => shiki.codeToHtml(code, options),
    loadLanguage: (grammar: unknown) => shiki.loadLanguage(grammar),
  }),
}));
vi.mock("shiki/engine/javascript", () => ({
  createJavaScriptRegexEngine: () => ({}),
}));
// These tests pin how a block is coloured, not when: without an observer a block counts as near the screen at once.
// Tests below undo every stubbed global, so the observer is deleted instead.
delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;

describe("soft line breaks", () => {
  it("keeps a reply's single line breaks as line breaks, outside code", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "1\n2\n3\n\n`a`\nb\n\n```\nx\ny\n```" }));
    expect(html).toContain('<p dir="ltr">1<br/>\n2<br/>\n3</p>');
    expect(html).toMatch(/>a<\/code><br\/>\nb<\/p>/);
    expect(html).toContain(">x\ny</pre>");
  });
});

describe("ordered list start", () => {
  const starts = (html: string) => (html.match(/<ol\b[^>]*>/g) ?? []).map((tag) => /start="(-?\d+)"/.exec(tag)?.[1] ?? "1");

  it("keeps each list's start when a paragraph separates the items", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: [
        "1. First principle",
        "",
        "Explanation for the first principle.",
        "",
        "2. Second principle",
        "",
        "Explanation for the second principle.",
        "",
        "3. Third principle",
      ].join("\n"),
    }));
    expect(html).toMatch(/<ol\b[^>]*\bstart="2"/);
    expect(html).toMatch(/<ol\b[^>]*\bstart="3"/);
    expect(starts(html)).toEqual(["1", "2", "3"]);
    expect(html).toContain("Explanation for the first principle.");
    expect(html).toContain("Explanation for the second principle.");
  });

  it("keeps the start of one list that begins above 1", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "7. seven\n8. eight\n9. nine" }));
    expect(starts(html)).toEqual(["7"]);
  });
});

describe("spoilers", () => {
  it("hides only double-tilde spans, not text between ranges written with a single tilde", () => {
    const ranges = renderToStaticMarkup(createElement(ChatMarkdown, { text: "Episodes 77~82 first, then 77~80." }));
    expect(ranges).not.toContain("Reveal spoiler");
    expect(ranges).toContain("Episodes 77~82 first, then 77~80.");
    const spoiler = renderToStaticMarkup(createElement(ChatMarkdown, { text: "The answer is ~~42~~." }));
    expect(spoiler).toContain("Reveal spoiler");
  });
});

describe("mention highlighting", () => {
  const mentionPeers = [{ name: "Atlas" }, { name: "調査担当" }];
  it("carries bot colors into Markdown without coloring everyone as a bot", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "@Atlas @Juniper @everyone", everyone: true,
      mentionPeers: [{ name: "Atlas", color: "blue" }, { name: "Juniper", color: "red" }],
    }));
    expect(html).toContain('style="--mention-color:#377FE6">@Atlas');
    expect(html).toContain('style="--mention-color:#D94B52">@Juniper');
    expect(html).toContain('<span class="mention-highlight">@everyone</span>');
  });
  it("highlights known mentions in prose, lists and tables", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "Ask @Atlas.\n\n- @調査担当 確認\n\n| Who |\n| --- |\n| @everyone |", mentionPeers, everyone: true,
    }));
    expect(html.match(/class="mention-highlight"/g)).toHaveLength(3);
    expect(html).toContain('<span class="mention-highlight">@Atlas</span>');
    expect(html).toContain("<table");
  });
  it("leaves code, links, emails and unknown names untouched", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "`@Atlas`\n\n```text\n@Atlas\n```\n\n[@Atlas](https://example.test) me@Atlas.test @Ghost", mentionPeers,
    }));
    expect(html).not.toContain('class="mention-highlight"');
    expect(html).toContain('href="https://example.test"');
  });
  it("keeps model HTML inert even when it contains a matching name", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: '<img src=x onerror="bad()"> @Atlas', mentionPeers,
    }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain('<script');
  });
});

describe("math before katex loads", () => {
  it("keeps the formula as source until katex is loaded, then typesets it", async () => {
    expect(messageNeedsKatex("Inline $x$.")).toBe(true);
    expect(messageNeedsKatex("Jan −$3,000 · Feb −$2,000")).toBe(false);
    expect(messageNeedsKatex("`const price = '$5'`\n\nUnclosed \\(x")).toBe(false);
    expect(messageNeedsKatex("```tex\n\\(not rendered\\)\n```")).toBe(false);
    expect(messageNeedsKatex("\\(x^2\\)")).toBe(true);
    expect(messageNeedsKatex("Plans: US$5, or $x$ per seat.")).toBe(true);
    const before = renderToStaticMarkup(createElement(ChatMarkdown, { text: "Inline $x$." }));
    expect(before).not.toContain('class="katex"');
    expect(before).toContain("x");
    await ensureChatKatex();
    const after = renderToStaticMarkup(createElement(ChatMarkdown, { text: "Inline $x$." }));
    expect(after).toContain('class="katex"');
    expect(after).toContain("<mi>x</mi>");
  });
});

describe("math rendering", () => {
  beforeAll(async () => {
    await ensureChatKatex();
  });

  it.each([
    "\\(x% comment\r\n+y\\)\n\nAfter",
    "> Before \\(x% comment\n> +y\\)\n\nAfter",
    "> > Before \\(x% comment\n> > +y\\)\n\nAfter",
    "> - Before \\(x% comment\n>   +y\\)\n\nAfter",
    "\\(x\n+y\\)\n\nAfter",
    "\\(\nx\n+y\\)\n\nAfter",
    "\\(\r\nx+y\\)\n\nAfter",
    "\\( \t\n \r\nx\n+y\\)\n\nAfter",
  ])("retains multiline inline TeX and following prose: %s", (text) => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html.match(/class="katex"/g)).toHaveLength(1);
    expect(html).not.toContain("katex-display");
    expect(html).not.toContain("katex-error");
    expect(html).toContain("<mi>x</mi><mo>+</mo><mi>y</mi>");
    expect(html).toContain('<p dir="ltr">After</p>');
  });

  it("keeps the earlier currency fix's exact prices plain and multiline image offsets scoped", () => {
    const prices = "Jan −$3,000 · Feb −$2,000 · Avg ≈ $2,200 and $5 vs $10";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: prices }));
    expect(html).not.toContain('class="katex"');
    expect(html).toContain(prices);
    const text = "$5 before \\(\r\nx+y\\)\n\n![diagram](/workspace/diagram.png)";
    const preview = vi.spyOn(AttachmentPreview, "MarkdownImagePreview");
    try {
      renderToStaticMarkup(createElement(ChatMarkdown, { text, message: { threadId: "thread-1", messageId: "message-1" } }));
      expect(preview.mock.calls[0][0].sourceOffset).toBe(text.indexOf("!["));
    } finally {
      preview.mockRestore();
    }
  });

  it("renders inline, display, and TeX-style delimiters with KaTeX", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "Inline $s'(t)=2t$.\n\n$$\\int_0^3 2t\\,dt=9$$\n\n\\(x^2\\)\n\n\\[y^2\\]",
    }));
    expect(html.match(/class="katex"/g)?.length).toBeGreaterThanOrEqual(4);
    expect(html).toContain("katex-display");
  });

  it("keeps code dollar signs and malformed TeX delimiters literal", () => {
    const text = "`const price = '$5'`\n\n```tex\n\\(not rendered\\)\n```\n\nUnclosed \\(x";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).not.toContain('class="katex"');
    expect(normalizeMathDelimiters(text)).toBe(text);
  });

  it("protects consecutive inline code spans without swallowing the math between them", () => {
    const text = "`\\(a\\)` text \\(x\\) `\\[b\\]` then \\(y\\) `$$c$$`";
    expect(normalizeMathDelimiters(text)).toBe(
      "`\\(a\\)` text $x$ `\\[b\\]` then $y$ `$$c$$`",
    );
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html.match(/<code\b/g)).toHaveLength(3);
    expect(html.match(/class="katex"/g)).toHaveLength(2);
    expect(html).toContain("\\(a\\)");
    expect(html).toContain("\\[b\\]");
    expect(html).toContain("$$c$$");
  });

  it("renders display math with absolute value fences without false table breaking", () => {
    const text = "$$\n|x| + |y|\n$$";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).toContain("katex-display");
    expect(html).not.toContain("katex-error");
  });

  it("renders escaped percent signs in inline math without stripping as comments", () => {
    const text = "\\(50\\% + x\\)";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).toContain("katex");
    expect(html).not.toContain("katex-error");
  });

  it("renders a standalone formula as a block even at the start of the reply", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "$$a + b$$\n\n## Next" }));
    expect(html).toContain("katex-display");
    expect(html).not.toContain("katex-error");
    expect(html).toMatch(/class="md-heading[^"]*">Next</);
  });

  it("preserves list indentation for display math delimiter fences", () => {
    const bracketText = "- Step 1:\n  \\[\n  x = 1\n  \\]\n- Step 2";
    const bracketNorm = normalizeMathDelimiters(bracketText);
    expect(bracketNorm).toBe("- Step 1:\n  $$\n  x = 1\n  $$\n- Step 2");
    const bracketHtml = renderToStaticMarkup(createElement(ChatMarkdown, { text: bracketText }));
    expect(bracketHtml).toContain("katex-display");
    expect(bracketHtml).not.toContain("katex-error");
    expect(bracketHtml).toContain("<ul");

    const dollarText = "- Step 1:\n  $$x = 1$$\n- Step 2";
    const dollarNorm = normalizeMathDelimiters(dollarText);
    expect(dollarNorm).toBe("- Step 1:\n  $$\n  x = 1\n  $$\n- Step 2");
    const dollarHtml = renderToStaticMarkup(createElement(ChatMarkdown, { text: dollarText }));
    expect(dollarHtml).toContain("katex-display");
    expect(dollarHtml).not.toContain("katex-error");
  });

  it("protects fenced code when the closer has different indentation or is longer", () => {
    const text = "  ~~~tex\n\\(not rendered\\)\n ~~~~\n\nAfter \\(rendered\\).";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(normalizeMathDelimiters(text)).toBe(
      "  ~~~tex\n\\(not rendered\\)\n ~~~~\n\nAfter $rendered$.",
    );
    expect(html.match(/class="katex"/g)).toHaveLength(1);
    expect(html).toContain("not rendered");
  });

  it("rejects backticks in a backtick-fence info string", () => {
    const text = "```js `invalid`\n\\(rendered\\)\n```";
    expect(normalizeMathDelimiters(text)).toBe("```js `invalid`\n$rendered$\n```");
  });

  it("protects block-quoted and CRLF fenced code", () => {
    const quoted = "> ```tex\n> \\(not rendered\\)\n> ```\n\nAfter \\(rendered\\).";
    expect(normalizeMathDelimiters(quoted)).toBe(
      "> ```tex\n> \\(not rendered\\)\n> ```\n\nAfter $rendered$.",
    );

    const crlf = "```tex\r\n\\(not rendered\\)\r\n```\r\n\r\nAfter \\(rendered\\).";
    expect(normalizeMathDelimiters(crlf)).toBe(
      "```tex\r\n\\(not rendered\\)\r\n```\r\n\r\nAfter $rendered$.",
    );
  });

  it("escapes an unclosed display fence instead of swallowing the rest of the message as math", () => {
    const text = "Let me compute:\n$$\n1 + 2\n\n# Step two\n- item\n\nAnd more text after.";
    const normalized = normalizeMathDelimiters(text);
    expect(normalized).toContain("\\$\\$");
    expect(normalized).toContain("# Step two");
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).not.toContain("katex-error");
    expect(html).toContain("Step two");
  });

  it.each([
    ["before inline display math", "Let me compute:\n$$\n1 + 2\n\n# Step two\n- **item**\n\nThen $$x^2$$ done.", "Step two", 1],
    ["before a display block", "Total:\n$$ a = b\n\n## Results\n- [link](https://example.com)\n\n$$\ny = mx + c\n$$\n\nEnd.", "Results", 1],
    ["before two inline pairs", "Let me compute:\n$$\n1 + 2\n\n# Step two\n- item\n\nSo $$E=mc^2$$ holds and $$a^2$$ too.", "Step two", 2],
  ])("escapes an unclosed display fence %s instead of pairing it with the later math", (_name, text, heading, katex) => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).not.toContain("katex-error");
    expect(html).toMatch(new RegExp(`class="md-heading[^"]*">${heading}<`));
    expect(html.match(/class="katex"/g)?.length ?? 0).toBe(katex);
  });

  it.each(["-", "+", ">"])("keeps %s after a blank line inside a closed display formula", (operator) => {
    const text = "$$\nx\n\n" + operator + " y\n$$\n\n$$z$$\n\n## Next";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html.match(/class="katex-display"/g)).toHaveLength(2);
    expect(html).not.toContain("katex-error");
    expect(html).toMatch(/class="md-heading[^"]*">Next</);
  });

  it.each([
    ["next to the final term", "$$x\n\n- y$$\n\n$$z$$", 2],
    ["after a multiline expression", "$$\nx\n\n- y$$\n\n$$z$$", 2],
    ["before a paragraph", "$$\nx\n\n- y\n\n$$\nNext paragraph.\n\n$$z$$", 2],
    ["before an unfinished formula", "$$\nx\n\n- y\n$$\n\nLater:\n$$\nz", 1],
  ])("keeps a subtraction when the formula closes %s", (_name, text, count) => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: text + "\n\n## Next" }));
    expect(html.match(/class="katex-display"/g)).toHaveLength(count);
    expect(html).not.toMatch(/<li\b/);
    expect(html).not.toContain("katex-error");
    expect(html).toMatch(/class="md-heading[^"]*">Next</);
  });

  it.each([
    ["## Middle\n", "$$\nz\n$$", ["x - y", "z"]],
    ["First paragraph.\n", "$$\nz\n$$", ["x - y", "z"]],
    ["", "$$\nz\n$$", ["x - y", "z"]],
    ["Later:\n", "$$\nz", ["x - y"]],
    ["", "$$\nz", ["x - y"]],
  ] as const)("keeps the first subtraction before %s%s", (middle, next, formulas) => {
    const text = "$$\nx\n\n- y\n\n$$\n" + middle + next;
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    const math = host.querySelectorAll(".katex-display annotation");
    expect(Array.from(math, (node) => node.textContent?.trim().replace(/\s+/g, " "))).toEqual(formulas);
    expect(host.querySelector(".katex-error, li")).toBeNull();
    if (middle) expect(host.querySelector(middle.startsWith("#") ? ".md-heading" : "p")?.textContent).toContain(middle.trim().replace(/^## /, ""));
  });

  it.each([["- item", "li"], ["1. item", "li"], ["> note", "blockquote"]])("keeps %s between an unclosed formula and the next display block", (line, tag) => {
    const text = "$$\nx\n\n" + line + "\n\n$$\nz\n$$\n\n## Next";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).toMatch(new RegExp("<" + tag + "\\b"));
    expect(html).toContain('encoding="application/x-tex">z</annotation>');
    expect(html).not.toContain("katex-error");
    expect(html).toMatch(/class="md-heading[^"]*">Next</);
  });

  it.each([
    ["$$\nx\n\n- total\n$$\nThen solve a = b.\n$$\n\nz\n$$", ["x - total", "z"], "Then solve a = b."],
    ["$$\nx\n\n- 清单。\n\n$$\nspeed = 3\n$$", ["speed = 3"], "清单。"],
    ["$$\nx\n\n\\[y\\]\n\n$$\nz\n$$", ["y", "z"], "x"],
  ] as const)("keeps prose and separate display blocks in %s", (text, formulas, prose) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    const math = host.querySelectorAll(".katex-display annotation");
    expect(Array.from(math, (node) => node.textContent?.trim().replace(/\s+/g, " "))).toEqual(formulas);
    expect(host.querySelector(".katex-error")).toBeNull();
    expect(host.textContent).toContain(prose);
  });

  it.each(["n!", "xy!"])("keeps %s after a list and before a heading", (formula) => {
    const text = "$$\nx\n\n- item\n\n$$\n" + formula + "\n$$\n## Next";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).toContain("<li>item</li>");
    expect(html).toContain('encoding="application/x-tex">' + formula + '</annotation>');
    expect(html).toMatch(/class="md-heading[^"]*">Next</);
  });

  it("keeps a list after a power and the following factorial", () => {
    const text = "$$\na^2\n\n- first item\n- second item\n\n$$\nxy!\n$$\n\nEnd.";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).toContain("<li>first item</li>");
    expect(html).toContain("<li>second item</li>");
    expect(html).toContain('encoding="application/x-tex">xy!</annotation>');
  });

  it("keeps the labelled list before a display when a paragraph follows", () => {
    const text = "$$\nx\n\nOptions:\n\n- Plan A\n- Plan B\n\n$$\nz\n$$\n\nEnd.";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).toContain("<li>Plan A</li>");
    expect(html).toContain("<li>Plan B</li>");
    expect(html).toContain('encoding="application/x-tex">z</annotation>');
    expect(html).toContain("End.");
  });

  it("keeps a subtraction inside the first list item's display formula", () => {
    const text = "- Step 1:\n  $$\n  x\n\n  - y\n  $$\n- Step 2";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html.match(/<li\b/g)).toHaveLength(2);
    expect(html).toMatch(/<li\b(?:(?!<\/li>)[\s\S])*class="katex-display"/);
    expect(html).not.toContain("katex-error");
  });

  it("keeps a display block whose aligned rows hold a blank line paired", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "$$\n\\begin{aligned}\na &= 1 \\\\\n\nb &= 2\n\\end{aligned}\n$$\n\n# After",
    }));
    expect(html).not.toContain("katex-error");
    expect(html).toContain("katex-display");
    expect(html).toMatch(/class="md-heading[^"]*">After</);
  });

  it.each([
    ["display math inside a sentence", "Energy is $$E = mc^2$$ here.\n\n## Next\n- **item**", 1],
    ["display math ending a sentence", "$$E = mc^2$$ is famous.\n\n## Next", 1],
    ["display math after a label", "Area: $$\\pi r^2$$\n\n## Next", 1],
    ["display math in ordered list items", "1. Compute $$a+b$$\n2. Then $$c$$\n\n## Next", 2],
    ["display math leading a bullet", "- $$x^2 + 1$$\n- next\n\n## Next", 1],
    ["price tiers on two bullets", "Hotels:\n- Hotel A ($$) - near the station\n- Hotel B ($$) - quiet\n\n## Next\nBook early.", 0],
  ])("keeps %s inline instead of swallowing the following heading", (_name, text, katex) => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).not.toContain("katex-error");
    expect(html).not.toContain("katex-display");
    expect(html.match(/class="katex"/g)?.length ?? 0).toBe(katex);
    expect(html).toMatch(/class="md-heading[^"]*">Next</);
  });

  it("keeps price-tier table cells on their rows and own-line display math as a block", () => {
    const table = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "| Place | Price |\n|---|---|\n| A | $$ |\n| B | $$$ |\n\n## Notes",
    }));
    expect(table.match(/<tr\b/g)).toHaveLength(3);
    expect(table).not.toContain("katex-error");
    const block = renderToStaticMarkup(createElement(ChatMarkdown, { text: "Area:\n\n  $$\\pi r^2$$  \n\nAfter" }));
    expect(block).toContain("katex-display");
    expect(block).not.toContain("katex-error");
  });

  it("keeps prices literal instead of rendering the text between them as math", () => {
    for (const [text, expected] of [
      ["**1. R$ 120:** o plano custa R$ 120 por mês.", 0],
      ["**2. Os R$1.500,00: à vista ou parcelado?** O total fica em R$ 1.500,00.", 0],
      ["It costs $5 and the upgrade costs $10.", 0],
      ["Plans: US$5, $20 per month, or $x$ per seat.", 1],
    ] as const) {
      const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
      expect(html.match(/class="katex"/g)?.length ?? 0).toBe(expected);
      expect(html).toContain("$");
    }
    const prose = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "**1. R$ 120:** o plano custa R$ 120 por mês.",
    }));
    expect(prose).not.toContain('class="katex"');
    expect(prose).toContain("<strong>1. R$ 120:</strong>");
    expect(prose).toContain("custa R$ 120 por");
  });

  it("still renders inline dollar math next to prices", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "Pay $5 now; the rate is $r = 0.1$ and \\( x^2 \\) grows.",
    }));
    expect(html.match(/class="katex"/g)).toHaveLength(2);
    expect(html).toContain("Pay $5 now");
  });

  it("does not treat a math closer as a currency sign", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "$R$ 120 and US$5." }));
    expect(html.match(/class="katex"/g)).toHaveLength(1);
    expect(html).toContain("120 and US$5.");
  });

  it.each([
    ["https://shop.test/item/$5", "https://shop.test/item/$5"],
    ["www.shop.test/item/$5", "http://www.shop.test/item/$5"],
    ["<https://shop.test/item/$5>", "https://shop.test/item/$5"],
    ["[Store](https://shop.test/item/$5)", "https://shop.test/item/$5"],
  ])("keeps dollar signs in link destinations: %s", (text, href) => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).toContain(`href="${href}"`);
    expect(html).not.toContain("%5C");
  });

  it("normalizes math in explicit link labels without changing destinations", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[\\(x^2\\)](https://shop.test/item/$5)",
    }));
    expect(html).toContain('href="https://shop.test/item/$5"');
    expect(html.match(/class="katex"/g)).toHaveLength(1);
  });

  it("contains long inline formulas in a horizontal scroll container", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `Inline $${"abcdefghijklmnopqrstuvwxyz".repeat(3)}$.`,
    }));
    expect(html.match(/class="katex"/g)).toHaveLength(1);
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../styles.css"), "utf8");
    const rule = css.match(/\.chat-md :not\(\.katex-display\) > \.katex \{([^}]*)\}/)?.[1];
    expect(rule).toContain("max-width: 100%");
    expect(rule).toContain("overflow-x: auto");
  });

  it("does not pair dollars across paragraphs", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "Costs $5.\n\nThen pay later$" }));
    expect(html).not.toContain('class="katex"');
  });

  it.each([
    "R$ 120.\n\n![receipt](/workspace/receipt.png)",
    "Pay $5.\n\n![receipt][image]\n\n[image]: /workspace/receipt.png",
    "` lone ![receipt](/workspace/receipt.png) ``code``",
    "![receipt][R$5]\n\n[R$5]: /workspace/receipt.png",
    "![R$5]\n\n[R$5]: /workspace/receipt.png",
    "[R$5]: /workspace/receipt.png\n\nPay $10.\n\n![receipt][R$5]",
    "Price R$ 120.\n\n[![receipt](/workspace/receipt.png)][R$5]\n\n[R$5]: https://example.test",
    "Price R$ 120.\n\n[![receipt](/workspace/receipt.png)](https://shop.test/item/$5)",
  ])("keeps local image authorization offsets after prices: %s", (text) => {
    const preview = vi.spyOn(AttachmentPreview, "MarkdownImagePreview");
    try {
      renderToStaticMarkup(createElement(ChatMarkdown, {
        text, message: { threadId: "thread-1", messageId: "message-1" },
      }));
      expect(preview).toHaveBeenCalledOnce();
      expect(preview.mock.calls[0][0].sourceOffset).toBe(text.indexOf("!["));
      expect(preview.mock.calls[0][0].filePath).toBe("/workspace/receipt.png");
    } finally {
      preview.mockRestore();
    }
  });

  it("keeps separate authorization offsets for repeated images after normalized math and code", () => {
    const image = "![receipt $5](/workspace/receipt.png)";
    const text = `Price R$ 120; \\( x^2 \\) and \`$5\`.\n\n${image}\n\nPay $10.\n\n${image}`;
    const preview = vi.spyOn(AttachmentPreview, "MarkdownImagePreview");
    try {
      for (const _render of ["first", "cached"]) {
        preview.mockClear();
        const html = renderToStaticMarkup(createElement(ChatMarkdown, {
          text, message: { threadId: "thread-1", messageId: "message-1" },
        }));
        expect(html).toContain('class="katex"');
        expect(preview.mock.calls.map(([props]) => props.sourceOffset)).toEqual([
          text.indexOf(image), text.lastIndexOf(image),
        ]);
      }
    } finally {
      preview.mockRestore();
    }
  });

  it("normalizes math in messages that also contain an image", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "![diagram](https://example.test/diagram.png)\n\n\\(x^2\\)",
    }));
    expect(html).toContain('class="katex"');
    expect(html).toContain("diagram.png");
  });
});

describe("repaired tables", () => {
  it("keeps valid escaped-pipe cells and setext headings intact", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "Pros | Cons\n---\n\n| a \\| b | c |\n| --- | --- |\n| 1 | 2 |",
    }));
    expect(html).toContain('tracking-[-0.005em]">Pros | Cons</div>');
    expect(html.match(/<table\b/g)).toHaveLength(1);
    expect(html).toContain(">a | b</span>");
    expect(html.match(/<th\b/g)).toHaveLength(2);
  });

  it.each([
    "![shot][asset]\n\n[asset]: /workspace/preview.png",
    "![asset]\n\n[asset]: /workspace/preview.png",
    "![outer [inner]](/workspace/preview.png)",
  ])("keeps attachment offsets intact for all image syntax: %s", (image) => {
    const text = `| A | B | C |\n|---|---|\n| 1 | 2 | 3 |\n\n${image}`;
    const preview = vi.spyOn(AttachmentPreview, "MarkdownImagePreview");
    try {
      const html = renderToStaticMarkup(createElement(ChatMarkdown, {
        text, message: { threadId: "thread-1", messageId: "message-1" },
      }));
      expect(html).not.toContain("<table");
      expect(html).toContain("Loading ");
      expect(preview.mock.calls[0][0].sourceOffset).toBe(text.indexOf("!["));
    } finally {
      preview.mockRestore();
    }
  });

  it("renders a table whose delimiter row is a cell short of its header", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "| A | B | C |\n|---|---|\n| 1 | 2 | 3 |",
    }));
    expect(html).toContain("<table");
    expect(html).toContain("<th");
  });
  it("renders a table that arrived welded onto one line", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "Lead-in prose\n| A | B | |---|---| | 1 | 2 |",
    }));
    expect(html).toContain("<table");
    expect(html).toContain("Lead-in prose");
  });
  it("keeps a message holding an image byte-for-byte, offsets intact", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "![shot](https://example.test/a.png)\n\n| A | B | C |\n|---|---|\n| 1 | 2 | 3 |",
    }));
    expect(html).not.toContain("<table");
  });
});

it("requests both code palettes for skin-aware highlighting", async () => {
  const originalUseEffect = (await vi.importActual<typeof React>("react")).useEffect;
  const effects: React.EffectCallback[] = [];
  const effect = vi.mocked(React.useEffect).mockImplementation((callback) => { effects.push(callback); });
  shiki.codeToHtml.mockResolvedValue("<pre>dual palette</pre>");
  const cleanup: ReturnType<React.EffectCallback>[] = [];
  const fence = createElement(ChatMarkdown, { text: "```text\nPalette regression sample\n```" });
  try {
    expect(renderToStaticMarkup(fence)).not.toContain("dual palette");
    for (const callback of effects.splice(0)) cleanup.push(callback());
    await vi.waitFor(() => expect(shiki.codeToHtml).toHaveBeenCalledWith("Palette regression sample", {
      lang: "text",
      themes: { light: "github-light-default", dark: "github-dark-default" },
      defaultColor: "light-dark()",
    }));
    await vi.waitFor(() => expect(renderToStaticMarkup(fence)).toContain("dual palette"));
  } finally {
    for (const close of cleanup) if (typeof close === "function") close();
    effect.mockImplementation(originalUseEffect);
    shiki.codeToHtml.mockReset();
  }
});

it("keeps the newest highlighted code within both the count and the size bound", async () => {
  const originalUseEffect = (await vi.importActual<typeof React>("react")).useEffect;
  const effects: React.EffectCallback[] = [];
  const effect = vi.mocked(React.useEffect).mockImplementation((callback) => { effects.push(callback); });
  let htmlChars = 0;
  shiki.codeToHtml.mockImplementation(async (code: string) => `<pre class="cache-probe">${code}</pre>`.padEnd(htmlChars, " "));
  const cleanup: ReturnType<React.EffectCallback>[] = [];
  const block = (code: string) => createElement(CodeBlock, { code, lang: "text" });
  const painted = (code: string) => {
    const html = renderToStaticMarkup(block(code));
    effects.length = 0;
    return html.includes('class="cache-probe"');
  };
  const highlight = async (code: string) => {
    const calls = shiki.codeToHtml.mock.results.length;
    renderToStaticMarkup(block(code));
    for (const callback of effects.splice(0)) cleanup.push(callback());
    await vi.waitFor(() => expect(shiki.codeToHtml.mock.results.length).toBe(calls + 1), { interval: 1 });
    await shiki.codeToHtml.mock.results[calls]!.value;
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  try {
    const small = Array.from({ length: HIGHLIGHT_CACHE_MAX + 1 }, (_, i) => `small block ${i}`);
    for (const code of small) await highlight(code);
    expect(painted(small[0]!)).toBe(false);
    expect(small.slice(1).every(painted)).toBe(true);

    htmlChars = Math.floor(HIGHLIGHT_CACHE_MAX_CHARS / 4);
    const big = Array.from({ length: 5 }, (_, i) => `big block ${i}`);
    for (const code of big.slice(0, 4)) await highlight(code);
    expect(small.some(painted)).toBe(false);
    expect(big.slice(0, 4).every(painted)).toBe(true);
    await highlight(big[4]!);
    expect(painted(big[0]!)).toBe(false);
    expect(big.slice(1).every(painted)).toBe(true);

    htmlChars = HIGHLIGHT_CACHE_MAX_CHARS + 1;
    await highlight("huge block");
    expect(painted("huge block")).toBe(false);
    expect(big.slice(1).every(painted)).toBe(true);
  } finally {
    for (const close of cleanup) if (typeof close === "function") close();
    effect.mockImplementation(originalUseEffect);
    shiki.codeToHtml.mockReset();
  }
});

it("leaves a block past the highlight bound as plain text and never tokenizes it", async () => {
  const originalUseEffect = (await vi.importActual<typeof React>("react")).useEffect;
  const effects: React.EffectCallback[] = [];
  const effect = vi.mocked(React.useEffect).mockImplementation((callback) => { effects.push(callback); });
  shiki.codeToHtml.mockReset();
  shiki.codeToHtml.mockImplementation(async (code: string) => `<pre class="highlighted">${code.length}</pre>`);
  const cleanup: ReturnType<React.EffectCallback>[] = [];
  const paint = (code: string) => {
    const html = renderToStaticMarkup(createElement(CodeBlock, { code, lang: "json" }));
    for (const callback of effects.splice(0)) cleanup.push(callback());
    return html;
  };
  try {
    const atBound = "1".repeat(HIGHLIGHT_MAX_CHARS);
    paint(atBound);
    await vi.waitFor(() => expect(shiki.codeToHtml).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(paint(atBound)).toContain('class="highlighted"'));

    shiki.codeToHtml.mockClear();
    const past = `${"2".repeat(HIGHLIGHT_MAX_CHARS)}x`;
    const html = paint(past);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shiki.codeToHtml).not.toHaveBeenCalled();
    expect(html).not.toContain('class="highlighted"');
    expect(html).toContain(past);
    expect(paint(past)).not.toContain('class="highlighted"');
    expect(shiki.codeToHtml).not.toHaveBeenCalled();
  } finally {
    for (const close of cleanup) if (typeof close === "function") close();
    effect.mockImplementation(originalUseEffect);
    shiki.codeToHtml.mockReset();
  }
});

it("loads a curated grammar once and leaves an unbundled language plain", async () => {
  const originalUseEffect = (await vi.importActual<typeof React>("react")).useEffect;
  const effects: React.EffectCallback[] = [];
  const effect = vi.mocked(React.useEffect).mockImplementation((callback) => { effects.push(callback); });
  shiki.codeToHtml.mockResolvedValue("<pre>typed</pre>");
  shiki.loadLanguage.mockClear();
  const cleanup: ReturnType<React.EffectCallback>[] = [];
  const paint = (text: string) => {
    renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    for (const callback of effects.splice(0)) cleanup.push(callback());
  };
  try {
    paint("```ts\nconst a = 1\n```");
    await vi.waitFor(() => expect(shiki.loadLanguage).toHaveBeenCalledTimes(1));
    const grammar = shiki.loadLanguage.mock.calls[0]?.[0] as unknown as { name?: string }[];
    expect(grammar[0]?.name).toBe("typescript");
    expect(shiki.codeToHtml).toHaveBeenCalledWith("const a = 1", expect.objectContaining({ lang: "typescript" }));
    paint("```ts\nconst b = 2\n```");
    await vi.waitFor(() => expect(shiki.codeToHtml).toHaveBeenCalledWith("const b = 2", expect.objectContaining({ lang: "typescript" })));
    expect(shiki.loadLanguage).toHaveBeenCalledTimes(1);
    const before = shiki.codeToHtml.mock.calls.length;
    paint("```zig\nfn main() void {}\n```");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(shiki.codeToHtml.mock.calls.length).toBe(before);
  } finally {
    for (const close of cleanup) if (typeof close === "function") close();
    effect.mockImplementation(originalUseEffect);
    shiki.codeToHtml.mockReset();
    shiki.loadLanguage.mockReset();
  }
});

describe("#Title thread links in markdown", () => {
  const threads = [
    { botId: "scout", botName: "Scout", threadId: "qa-245", title: "QA PR 245", activeAt: 2 },
    { botId: "scout", botName: "Scout", threadId: "short", title: "QA", activeAt: 1 },
    { botId: "ada", botName: "Ada", threadId: "review-42", title: "Release review" },
  ];
  const render = (text: string) => renderToStaticMarkup(createElement(StoreProvider, null,
    createElement(ThreadRefsContext.Provider, { value: { threads, currentBotId: "scout" } }, createElement(ChatMarkdown, { text }))));

  it("links a known title in prose as a button that opens the thread", () => {
    const markup = render("I opened #QA PR 245 for the review.");
    expect(markup).toContain('<button type="button" data-thread-link="qa-245"');
    expect(markup).toContain('title="Open #QA PR 245"');
    expect(markup).toContain(">#QA PR 245</button>");
    expect(markup).not.toContain('data-thread-link="short"');
  });

  it("leaves code, links, headings and issue numbers alone", () => {
    const markup = render("`#QA PR 245` in code, [#QA PR 245](https://example.test) as a link, #123 an issue\n\n# QA PR 245\n\nplain");
    expect(markup).not.toContain("data-thread-link");
    expect(markup).toContain("<code");
    expect(markup).toContain('tracking-[-0.01em]">QA PR 245</div>');
  });

  it("does nothing without any visible threads", () => {
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(ChatMarkdown, { text: "#QA PR 245" })));
    expect(markup).not.toContain("data-thread-link");
    expect(markup).toContain("#QA PR 245");
  });

  it.each(["/chat/review-42", "\\/chat\\/review-42"])("opens a relative chat link %s using the original label", (href) => {
    const markup = render("[Open the chat](" + href + ")");
    expect(markup).toContain('data-thread-link="review-42"');
    expect(markup).toContain('title="Open #Release review"');
    expect(markup).toContain(">Open the chat</button>");
  });

  it.each(["cloud", "s1234abcd"])("resolves chat links within %s even when a local ID matches", (key) => {
    const placed = { botId: key + ":ada", botName: "Ada", threadId: key + ":review-42", title: "Remote review" };
    const message = key === "cloud" ? { threadId: "cloud:source", messageId: "msg" } : undefined;
    const currentBotId = message ? "ada" : placed.botId;
    const markup = renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(ThreadRefsContext.Provider, { value: { threads: [...threads, placed], currentBotId } },
        createElement(ChatMarkdown, { text: "[Review](/chat/review-42)", message }))));
    expect(markup).toContain('data-thread-link="' + placed.threadId + '"');
  });

  it.each([true, false])("keeps local links local with My Cloud selected (streaming: %s)", (streaming) => {
    const placed = { botId: "cloud:ada", botName: "Ada", threadId: "cloud:review-42", title: "Remote review" };
    const message = { threadId: "source", messageId: "msg" };
    const currentBotId = placed.botId;
    const markup = renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(ThreadRefsContext.Provider, { value: { threads: [...threads, placed], currentBotId } },
        createElement(StreamingReplyContext.Provider, { value: streaming },
          createElement(ChatMarkdown, { text: "[Review](/chat/review-42)", message })))));
    expect(markup).toContain('data-thread-link="review-42"');
  });

  it("keeps local links local when originThreadId is provided without message", () => {
    const placed = { botId: "cloud:ada", botName: "Ada", threadId: "cloud:review-42", title: "Remote review" };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(ThreadRefsContext.Provider, { value: { threads: [...threads, placed], currentBotId: placed.botId } },
        createElement(ChatMarkdown, { text: "[Review](/chat/review-42)", originThreadId: "source" }))));
    expect(markup).toContain('data-thread-link="review-42"');
  });

  it("does not guess the owner when two bots share a thread ID", () => {
    const shared = [...threads, { botId: "scout", botName: "Scout", threadId: "review-42", title: "Other review" }];
    const markup = renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(ThreadRefsContext.Provider, { value: { threads: shared, currentBotId: "scout" } },
        createElement(ChatMarkdown, { text: "[Review](/chat/review-42)" }))));
    expect(markup).not.toContain("data-thread-link");
  });

  it("does not infer a thread from an unknown ID, a nested path or an external URL", () => {
    const markup = render("[Gone](/chat/gone) [File](/chat/review-42/report.txt) [Web](https://example.org/chat/review-42)");
    expect(markup).not.toContain("data-thread-link");
    expect(markup).toContain('href="https://example.org/chat/review-42"');
  });

  it("renders a sent canonical link as a chip that opens the thread", () => {
    const markup = render("done in [QA PR 245](openmausbot://thread/qa-245?bot=scout) today");
    expect(markup).toContain('<button type="button" data-thread-link="qa-245"');
    expect(markup).toContain(">QA PR 245</button>");
    expect(markup).not.toContain('href="openmausbot://');
  });

  it("keeps a dead thread link as plain text, never an external anchor", () => {
    const markup = render("see [Gone](openmausbot://thread/dead?bot=scout)");
    expect(markup).toContain(">Gone<");
    expect(markup).not.toContain("data-thread-link");
    expect(markup).not.toContain('href="openmausbot://');
    expect(markup).not.toContain('target="_blank"');
  });
});

describe("a Use my Mac link in an older bot message", () => {
  const text = "To let me use your apps, press [Use my Mac](openmausbot://use-my-computer).";

  it("is plain text everywhere, even in this app with an older Cloud's bridge: this computer is lent by itself", () => {
    const offer = vi.fn(async () => {});
    window.ogb = { platform: "darwin", cloudLending: { open: async () => {}, offer } } as unknown as typeof window.ogb;
    try {
      const markup = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
      expect(markup).toContain(">Use my Mac<");
      expect(markup).not.toContain("<button");
      expect(markup).not.toContain('href="openmausbot://');
      expect(offer).not.toHaveBeenCalled();
    } finally {
      delete window.ogb;
    }
    expect(chatUrlTransform("openmausbot://use-my-computer")).toBe("openmausbot://use-my-computer");
  });
});

describe("application and rejected Markdown links", () => {
  it.each([
    ["[Open Chief](obsidian://open?vault=botbrain&file=agents%2Fchief)", "obsidian://open?vault=botbrain&file=agents%2Fchief"],
    ["[Open Chief](OBSIDIAN://open?vault=botbrain&file=agents%2fchief)", "OBSIDIAN://open?vault=botbrain&file=agents%2fchief"],
    ["[Open Chief](ObSiDiAn://open?vault=Bot%20Brain&file=agents%2FChief%20Notes%23Inbox)", "ObSiDiAn://open?vault=Bot%20Brain&file=agents%2FChief%20Notes%23Inbox"],
    ["[Open Chief](obsidian&#58;//open?vault=botbrain&amp;file=agents%2Fchief)", "obsidian://open?vault=botbrain&file=agents%2Fchief"],
    ["[Open Chief][chief]\n\n[chief]: obsidian://open?vault=botbrain&file=agents%2Fchief", "obsidian://open?vault=botbrain&file=agents%2Fchief"],
    ["<obsidian://open?vault=botbrain&file=agents%2Fchief>", "obsidian://open?vault=botbrain&file=agents%2Fchief"],
  ])("preserves an Obsidian destination through the real Markdown renderer: %s", (text, destination) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    const link = host.querySelector("a");
    expect(link?.getAttribute("href")).toBe(destination);
    expect(link?.target).toBe("_blank");
    expect(link?.rel).toBe("noreferrer");
    expect(host.querySelectorAll("a")).toHaveLength(1);
  });

  it.each([
    "",
    "   ",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "javascript&#58;alert(1)",
    "java&#x09;script:alert(1)",
    "java&#x0a;script:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "vbscript:msgbox(1)",
    "blob:https://example.test/123",
    "shell:calc.exe",
    "powershell:command",
    "unlisted-app://open",
    "obsidianx://open",
  ])("keeps rejected or empty destinations as formatted text without a clickable link: %s", (destination) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text: `[**Blocked**](${destination})` }));
    expect(host.querySelector("strong")?.textContent).toBe("Blocked");
    expect(host.querySelector("a, button, [role='link']")).toBeNull();
  });

  it("does not allow application URIs as image sources", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "![Note](obsidian://open?vault=botbrain&file=agents%2Fchief)",
    }));
    expect(host.querySelector("img, a, button")).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Image unavailable");
  });
});

describe("a bot's link to a page it published", () => {
  const PAGE = "https://abcdefghijklmnopqrstuvwxyz.mausbot.page/";
  const text = `Here is your dashboard: [Sales dashboard](${PAGE})`;
  async function clickPage(store?: Parameters<typeof BotEditorStore>[0]["value"]) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      const markdown = createElement(ChatMarkdown, { text });
      await act(async () => root.render(store ? createElement(BotEditorStore, { value: store, children: markdown }) : markdown));
      const link = host.querySelector<HTMLAnchorElement>(`a[href="${PAGE}"]`)!;
      expect(link.textContent).toBe("Sales dashboard");
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      await act(async () => { link.dispatchEvent(click); });
      return click;
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }

  it("in the desktop app, opens like the card's Open: in the bot's browser panel, never as a message", async () => {
    const openExternal = vi.fn(async () => {});
    window.ogb = { platform: "darwin", openExternal } as unknown as typeof window.ogb;
    const dispatch = vi.fn();
    try {
      const state = { ...initialState, selectedId: "pepper", bots: [{ id: "pepper" }], config: { features: { browser: true }, browserEngine: { kind: "engine" } } };
      const click = await clickPage({ state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} } as never);
      expect(click.defaultPrevented).toBe(true);
      expect(dispatch.mock.calls).toEqual([[{ type: "toggleComputer", open: true }]]);
      expect(openExternal).not.toHaveBeenCalled();
    } finally {
      delete window.ogb;
    }
  });

  it("elsewhere, opens it outside the chat, as any web link", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      const click = await clickPage();
      expect(click.defaultPrevented).toBe(true);
      expect(opened).toHaveBeenCalledWith(PAGE, "_blank", "noopener,noreferrer");
    } finally {
      opened.mockRestore();
    }
  });
});

describe("Markdown image metadata", () => {
  it("prefers alt text and otherwise derives a readable filename", () => {
    expect(markdownImageName("https://example.test/random.png", "Final render")).toBe("Final render");
    expect(markdownImageName("https://example.test/output/Launch%20art.webp")).toBe("Launch art.webp");
    expect(markdownImageName("")).toBe("Image");
    expect(markdownImageName("C:\\Users\\Maus\\chart.png")).toBe("chart.png");
  });

  it("only offers an external action for HTTP sources", () => {
    expect(markdownImageOpenUrl("https://example.test/image.png?token=abc"))
      .toBe("https://example.test/image.png?token=abc");
    expect(markdownImageOpenUrl("http://127.0.0.1/image.png"))
      .toBe("http://127.0.0.1/image.png");
    expect(markdownImageOpenUrl("file:///tmp/image.png")).toBeUndefined();
    expect(markdownImageOpenUrl("data:image/png;base64,abc")).toBeUndefined();
    expect(markdownImageOpenUrl("/api/attachments/image.png")).toBeUndefined();
    expect(markdownImageOpenUrl("//cdn.example.test/image.png"))
      .toBe("https://cdn.example.test/image.png");
  });
});

describe("message-scoped file targets", () => {
  it("recognizes relative and Windows UNC paths without treating web URLs as files", () => {
    expect(localFilePath("report.md#latest")).toBe("report.md#latest");
    expect(localFilePath("output.png")).toBe("output.png");
    expect(localFilePath("\\\\server\\share\\report.pdf")).toBe("\\\\server\\share\\report.pdf");
    expect(localFilePath("file://server/share/report.pdf")).toBe("//server/share/report.pdf");
    expect(localFilePath("//cdn.example.test/report.pdf")).toBeNull();
    expect(localFilePath("/C:/posix/report.pdf")).toBe("/C:/posix/report.pdf");
    expect(localFilePath("file:///C:/Users/Maus/report.pdf")).toBe("C:/Users/Maus/report.pdf");
    expect(localFilePath("https://example.test/report.pdf")).toBeNull();
    expect(localFilePath("#section")).toBeNull();
    expect(localFilePath("javascript:alert(1)")).toBeNull();
  });

  it("preserves supported local file spellings without widening unsafe protocols", () => {
    expect(chatUrlTransform("file:///Users/milind/report.md")).toBe("file:///Users/milind/report.md");
    expect(chatUrlTransform("C:/Users/Maus/report.md")).toBe("C:/Users/Maus/report.md");
    expect(chatUrlTransform("\\\\server\\share\\report.md")).toBe("\\\\server\\share\\report.md");
    expect(chatUrlTransform("C:%5CUsers%5CMaus%5Crelease%20notes.md")).toBe("C:\\Users\\Maus\\release%20notes.md");
    expect(chatUrlTransform("javascript:alert(1)")).toBe("");
    expect(chatUrlTransform("https://example.test/report.md")).toBe("https://example.test/report.md");
  });
});

describe("ChatMarkdown attachments", () => {
  it("requires consent before loading a remote image", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "![Launch art](https://assets.example/hero.png)",
    }));

    expect(html).toContain("External image hidden for privacy");
    expect(html).toContain("Load image");
    expect(html).not.toContain("src=\"https://assets.example/hero.png\"");
  });

  it("requires consent for a protocol-relative image even inside a local link", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[![Launch art](//assets.example/hero.png)](/workspace/original.png)",
      message: { threadId: "thread-1", messageId: "message-1" },
    }));

    expect(html).toContain("External image hidden for privacy");
    expect(html).not.toContain("src=\"//assets.example/hero.png\"");
  });

  it("keeps host paths private while routing them through the scoped file handler", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[macOS](file:///Users/milind/report.md) [Windows](C:/Users/Maus/report.md)",
      message: { threadId: "thread-1", messageId: "message-1" },
    }));
    expect(html).toContain('title="Preview: report.md"');
    expect(html).not.toContain("/Users/milind/report.md");
    expect(html).not.toContain("C:/Users/Maus/report.md");
  });

  it("says an image with no source is unavailable in the person's language", () => {
    setLocale("de");
    try {
      expect(renderToStaticMarkup(createElement(ChatMarkdown, { text: "![Sideboard]()" }))).toContain("Bild nicht verfügbar");
    } finally {
      setLocale("en");
    }
  });

  it("keeps delivered-file downloads scoped alongside GitHub reference pills", () => {
    const save = vi.spyOn(AttachmentPreview, "useLocalFileSave");
    const message = { threadId: "thread-1", messageId: "message-1" };
    try {
      const html = renderToStaticMarkup(createElement(ChatMarkdown, {
        text: "See https://github.com/a/app/pull/7 and [report.zip](/work/report.zip).",
        message,
        delivered: { "report.zip": "/store/delivered-report.zip" },
      }));
      expect(html).toContain('data-github-ref="pull"');
      expect(html).toContain("<span>#7</span>");
      expect(html).toContain('title="Save a copy"');
      expect(save).toHaveBeenCalledWith("/store/delivered-report.zip", "report.zip", message);
      expect(html).not.toContain("/store/delivered-report.zip");
      expect(html).not.toContain("/work/report.zip");
    } finally {
      save.mockRestore();
    }
  });

  it("routes a backslash Windows path through the scoped file handlers, every backslash intact", () => {
    const save = vi.spyOn(AttachmentPreview, "useLocalFileSave");
    const preview = vi.spyOn(AttachmentPreview, "MarkdownImagePreview");
    try {
      const html = renderToStaticMarkup(createElement(ChatMarkdown, {
        text: "[Report](C:\\Users\\Maus\\.openmausbot\\report.md)\n\n![Chart](C:\\Users\\Maus\\.openmausbot\\chart.png)",
        message: { threadId: "thread-1", messageId: "message-1" },
      }));
      expect(html).toContain('title="Preview: report.md"');
      expect(html).not.toContain('href=""');
      expect(html).not.toContain("Image unavailable");
      expect(save.mock.calls[0]?.[0]).toBe("C:\\Users\\Maus\\.openmausbot\\report.md");
      expect(preview.mock.calls[0]?.[0].filePath).toBe("C:\\Users\\Maus\\.openmausbot\\chart.png");
    } finally {
      save.mockRestore();
      preview.mockRestore();
    }
  });

  it("names a linked page by its real file name, not its percent-encoded spelling", () => {
    const filePath = String.raw`C:\Users\Maus\Downloads\2026 AI视频分析报告.html`;
    for (const text of [`[报告](<${filePath}>)`, "已保存到 `" + filePath + "`", "[报告](file:///C:/Users/Maus/Downloads/2026%20AI%E8%A7%86%E9%A2%91%E5%88%86%E6%9E%90%E6%8A%A5%E5%91%8A.html)"]) {
      const html = renderToStaticMarkup(createElement(ChatMarkdown, { text, message: { threadId: "thread-1", messageId: "message-1" } }));
      expect(html).toContain('title="Preview page: 2026 AI视频分析报告.html"');
      expect(html).toContain('aria-label="Save a copy of 2026 AI视频分析报告.html"');
      expect(html).not.toContain("%E8");
    }
  });

  it("decodes a linked name once: a literal %25 in a file:// link stays as written", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[Report](file:///Users/maus/100%2541%20report.html)", message: { threadId: "thread-1", messageId: "message-1" },
    }));
    expect(html).toContain('title="Preview page: 100%41 report.html"');
  });

  it("constrains long file paths to max-w-full and applies break-all to prevent bubble overflow", () => {
    const longPath = "C:\\Users\\frank\\Documents\\Playground\\ObsidianVault\\Projects\\autofabric\\research\\paper\\formal_verification_receipt.json";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "已保存到 `" + longPath + "`",
      message: { threadId: "thread-1", messageId: "message-1" },
    }));
    expect(html).toContain("max-w-full");
    expect(html).toContain("min-w-0");
    expect(html).toContain("break-all");
    expect(html).toContain("shrink-0");
  });

  it("names a delivered copy by its literal file name, without decoding it", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[Report](/old/100%41.html)", message: { threadId: "thread-1", messageId: "message-1" },
      delivered: { "100%41.html": "/store/delivered-100.html" },
    }));
    expect(html).toContain('title="Preview page: 100%41.html"');
    expect(html).not.toContain("100A.html");
  });

  it("preserves dollar signs in Windows file destinations", () => {
    const save = vi.spyOn(AttachmentPreview, "useLocalFileSave");
    const filePath = "C:\\Users\\Maus\\R$5\\receipt.pdf";
    try {
      renderToStaticMarkup(createElement(ChatMarkdown, {
        text: `[Receipt](${filePath})`, message: { threadId: "thread-1", messageId: "message-1" },
      }));
      expect(save.mock.calls[0]?.[0]).toBe(filePath);
    } finally {
      save.mockRestore();
    }
  });

  it("links a path written as plain text, and the server authorizes the very path the link asks for", () => {
    const cases: Array<[string, string]> = [
      ["I saved the report to /Users/maus/reports/q3.md, have a look.", "/Users/maus/reports/q3.md"],
      ["It's in `/Users/maus/My Reports/q3 final.md`.", "/Users/maus/My Reports/q3 final.md"],
      [String.raw`Written to C:\Users\Maus\.openmausbot\report.md.`, String.raw`C:\Users\Maus\.openmausbot\report.md`],
      [String.raw`It's on \\fileserver\team\plans\roadmap.docx now.`, String.raw`\\fileserver\team\plans\roadmap.docx`],
      [String.raw`Saved /tmp/out/my\_notes.md`, "/tmp/out/my_notes.md"],
    ];
    for (const [text, expected] of cases) {
      const save = vi.spyOn(AttachmentPreview, "useLocalFileSave");
      try {
        renderToStaticMarkup(createElement(ChatMarkdown, { text, message: { threadId: "thread-1", messageId: "message-1" } }));
        const requested = save.mock.calls[0]?.[0];
        // Spaces travel percent-encoded, as in any Markdown link, and the server decodes them once.
        expect(requested!.replace(/%20/g, " ")).toBe(expected);
        expect(messageReferencesFile(text, requested!)).toBe(true);
      } finally {
        save.mockRestore();
      }
    }
  });

  it("does not authorize a path the message never rendered as a link", () => {
    expect(messageReferencesFile("Use and/or here, or /etc alone.", "/etc")).toBe(false);
    expect(messageReferencesFile("```\ncat /Users/maus/notes.md\n```", "/Users/maus/notes.md")).toBe(false);
    expect(messageReferencesFile(String.raw`On \\fileserver\team\a.md`, String.raw`\fileserver\team\a.md`.slice(1))).toBe(false);
  });

  it("keeps an unscoped legacy file link inert", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[Download the report](/workspace/final-report.pdf)",
    }));

    expect(html).toContain("Download the report");
    expect(html).toContain("Unavailable legacy file reference");
    expect(html).not.toContain("href=\"/workspace/final-report.pdf\"");
    expect(html).not.toContain("type=\"button\"");
  });

  it("lists the files of a linked folder under the link", () => {
    const save = vi.spyOn(AttachmentPreview, "useLocalFileSave").mockReturnValue({
      state: "idle",
      reason: "",
      savedTo: "",
      outsideWorkspace: false,
      canOpenOutside: false,
      retryable: false,
      folder: {
        name: "04_post",
        entries: [{ name: "cover.png", bytes: 2048, mime: "image/png" }],
        truncated: false,
      },
      save: vi.fn(async () => undefined),
    });
    try {
      const html = renderToStaticMarkup(createElement(ChatMarkdown, {
        text: "[post](Instagram/04_post/)", message: { threadId: "thread-1", messageId: "message-1" },
      }));
      expect(html).toContain("aria-label=\"Files in 04_post\"");
      expect(html).toContain("cover.png");
      expect(html).toContain("2 KB");
    } finally {
      save.mockRestore();
    }
  });

  describe("a file link outside the conversation's workspace", () => {
    const filePath = "C:\\Users\\Maus\\_draft\\ollama-gen.js";
    const render = (
      outsideWorkspace: boolean,
      href = filePath,
      probedOutside: boolean | null = outsideWorkspace ? true : false,
      saveFailed = outsideWorkspace,
    ) => {
      const probe = vi.spyOn(OutsideWorkspaceProbe, "useMessageFileOutsideWorkspace").mockReturnValue({ outside: probedOutside, canOpenOutside: false });
      const save = vi.spyOn(AttachmentPreview, "useLocalFileSave").mockReturnValue({
        state: saveFailed ? "failed" : "idle",
        reason: outsideWorkspace ? "the linked file is outside this conversation's workspace" : "",
        savedTo: "",
        outsideWorkspace,
        canOpenOutside: false,
        retryable: !outsideWorkspace,
        folder: null,
        save: vi.fn(async () => undefined),
      });
      try {
        return renderToStaticMarkup(createElement(ChatMarkdown, {
          text: `[ollama-gen.js](${href})`, message: { threadId: "thread-1", messageId: "message-1" },
        }));
      } finally {
        save.mockRestore();
        probe.mockRestore();
      }
    };
    const revealInFolder = vi.fn(async () => "shown" as const);

    it("reveals the host path on the first click in the local desktop app when the probe already refused it", () => {
      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: false } } });
      try {
        const html = render(false, filePath, true);
        expect(html).not.toContain("This file is outside this chat&#x27;s working folder, so it can&#x27;t be saved from here");
        expect(html).not.toContain("the linked file is outside");
        expect(html).toContain('title="Show in folder"');
        expect(html).toContain("lucide-folder-open");
        expect(html).not.toContain("<code");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("shows the full path as selectable text to a remote client instead", () => {
      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: true } } });
      try {
        const html = render(true, filePath, null);
        expect(html).not.toContain('title="Show in folder"');
        expect(html).toMatch(/<code[^>]*select-all[^>]*>C:\\Users\\Maus\\_draft\\ollama-gen\.js<\/code>/);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("does not offer a retry for a refusal that happens on every try", () => {
      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: false } } });
      try {
        expect(render(false, filePath, true)).not.toContain("lucide-rotate-ccw");
        expect(render(false, "file:///Users/maus/Desktop/designs/Posts/2026-10-08_News", true)).not.toContain("lucide-rotate-ccw");
        expect(render(false, filePath, false, true)).toContain("lucide-rotate-ccw");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("shows the path in a browser, which has no desktop bridge", () => {
      expect(render(true, filePath, null)).toContain(`>${filePath}</code>`);
    });

    it("keeps the link usable in a browser, where nothing probes it", () => {
      const html = render(false, filePath, null);
      expect(html).not.toContain("animate-spin");
      expect(html).not.toContain('disabled=""');
    });

    describe("a backticked folder path with a space", () => {
      const folder = "D:\\Claude Works\\v3\\";
      const text = `The videos are in \`${folder}\``;
      const outsideSave = () => {
        vi.spyOn(OutsideWorkspaceProbe, "useMessageFileOutsideWorkspace").mockReturnValue({ outside: null, canOpenOutside: false });
        return vi.spyOn(AttachmentPreview, "useLocalFileSave").mockReturnValue({
          state: "failed", reason: "", savedTo: "", outsideWorkspace: true, canOpenOutside: false, retryable: false, folder: null,
          save: vi.fn(async () => undefined),
        });
      };

      it("shows the real path in a browser, not the link's %20 spelling", () => {
        const save = outsideSave();
        try {
          const html = renderToStaticMarkup(createElement(ChatMarkdown, { text, message: { threadId: "thread-1", messageId: "message-1" } }));
          expect(html).toContain(`>${folder}</code>`);
          expect(html).not.toContain("%20");
        } finally {
          save.mockRestore();
        }
      });

      it("keeps a # or an escape in a file:// link's already-decoded path", () => {
        const save = outsideSave();
        try {
          const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "[report](file:///tmp/Reports%23Final/100%2520x/)", message: { threadId: "thread-1", messageId: "message-1" } }));
          expect(html).toContain(">/tmp/Reports#Final/100%20x/</code>");
        } finally {
          save.mockRestore();
        }
      });

      it("asks the desktop app to show the real folder", async () => {
        const save = outsideSave();
        const probe = vi.spyOn(OutsideWorkspaceProbe, "useMessageFileOutsideWorkspace").mockReturnValue({ outside: true, canOpenOutside: false });
        const ogb = (window as { ogb?: unknown }).ogb;
        const reveal = vi.fn(async () => "shown" as const);
        (window as { ogb?: unknown }).ogb = { revealInFolder: reveal, remoteClient: { active: false } };
        vi.spyOn(AttachmentPreview, "useLocalFileSave").mockReturnValue({
          state: "idle", reason: "", savedTo: "", outsideWorkspace: false, canOpenOutside: false, retryable: false, folder: null,
          save: vi.fn(async () => undefined),
        });
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        try {
          await act(async () => root.render(createElement(ChatMarkdown, { text, message: { threadId: "thread-1", messageId: "message-1" } })));
          const show = host.querySelector('button[title="Show in folder"]') as HTMLButtonElement;
          await act(async () => show.click());
          expect(reveal).toHaveBeenCalledWith(folder);
        } finally {
          await act(async () => root.unmount());
          host.remove();
          (window as { ogb?: unknown }).ogb = ogb;
          save.mockRestore();
          probe.mockRestore();
        }
      });
    });

    it("leaves other failures alone", () => {
      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: false } } });
      const probe = vi.spyOn(OutsideWorkspaceProbe, "useMessageFileOutsideWorkspace").mockReturnValue({ outside: false, canOpenOutside: false });
      const save = vi.spyOn(AttachmentPreview, "useLocalFileSave").mockReturnValue({
        state: "failed",
        reason: "the linked file is outside this conversation's workspace",
        savedTo: "",
        outsideWorkspace: false,
        canOpenOutside: false,
        retryable: true,
        folder: null,
        save: vi.fn(async () => undefined),
      });
      try {
        const html = renderToStaticMarkup(createElement(ChatMarkdown, {
          text: `[ollama-gen.js](${filePath})`, message: { threadId: "thread-1", messageId: "message-1" },
        }));
        expect(html).toContain("the linked file is outside this conversation&#x27;s workspace");
        expect(html).not.toContain('title="Show in folder"');
        expect(html).not.toContain(filePath);
      } finally {
        vi.unstubAllGlobals();
        save.mockRestore();
        probe.mockRestore();
      }
    });

    describe("a Windows file with no preview on another drive", () => {
      const board = "H:\\01_Project\\boards\\board-01.png";
      const mount = async (canOpenOutside: boolean) => {
        const probe = vi.spyOn(OutsideWorkspaceProbe, "useMessageFileOutsideWorkspace").mockReturnValue({ outside: true, canOpenOutside });
        const saveFile = vi.fn(async () => undefined);
        const save = vi.spyOn(AttachmentPreview, "useLocalFileSave").mockReturnValue({
          state: "idle", reason: "", savedTo: "", outsideWorkspace: false, canOpenOutside: false, retryable: false, folder: null, save: saveFile,
        });
        const ogb = (window as { ogb?: unknown }).ogb;
        (window as { ogb?: unknown }).ogb = { revealInFolder, remoteClient: { active: false } };
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        await act(async () => root.render(createElement(ChatMarkdown, { text: `[board-01.png](${board})`, message: { threadId: "thread-1", messageId: "message-1" } })));
        const saveButton = [...host.querySelectorAll("button")].find((button) => button.textContent === "Save this file");
        return { host, saveButton, saveFile, done: async () => { await act(async () => root.unmount()); host.remove(); (window as { ogb?: unknown }).ogb = ogb; save.mockRestore(); probe.mockRestore(); } };
      };

      it("offers Save this file next to Show in folder when the server allows that one file", async () => {
        const view = await mount(true);
        try {
          expect(view.host.querySelector('button[title="Show in folder"]')).not.toBeNull();
          expect(view.saveButton).toBeDefined();
          await act(async () => view.saveButton!.click());
          expect(view.saveFile).toHaveBeenCalledWith({ allowOutsideWorkspace: true });
        } finally {
          await view.done();
        }
      });

      it("offers nothing extra when the server would refuse it", async () => {
        const view = await mount(false);
        try {
          expect(view.host.querySelector('button[title="Show in folder"]')).not.toBeNull();
          expect(view.saveButton).toBeUndefined();
        } finally {
          await view.done();
        }
      });
    });

    it("keeps Save this file available when revealOnClick is true and the server sets canOpenOutside", () => {
      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: false } } });
      const probe = vi.spyOn(OutsideWorkspaceProbe, "useMessageFileOutsideWorkspace").mockReturnValue({ outside: true, canOpenOutside: false });
      const save = vi.spyOn(AttachmentPreview, "useLocalFileSave").mockReturnValue({
        state: "failed",
        reason: "the linked file is outside this conversation's workspace",
        savedTo: "",
        outsideWorkspace: true,
        canOpenOutside: true,
        retryable: false,
        folder: null,
        save: vi.fn(async () => undefined),
      });
      try {
        const html = renderToStaticMarkup(createElement(ChatMarkdown, {
          text: "[report.html](C:\\Users\\Maus\\_draft\\report.html)", message: { threadId: "thread-1", messageId: "message-1" },
        }));
        expect(html).toContain("Save this file");
        expect(html).toContain("This file is outside this chat&#x27;s working folder, so it can&#x27;t be saved from here");
      } finally {
        vi.unstubAllGlobals();
        save.mockRestore();
        probe.mockRestore();
      }
    });
  });

  it("makes a message-authorized file link downloadable", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[Download the report](/workspace/final-report.zip)",
      message: { threadId: "thread-1", messageId: "message-1" },
    }));
    expect(html).toContain('title="Save a copy"');
    expect(html).not.toContain("/workspace/final-report.zip");
    expect(html).toContain("type=\"button\"");
  });

  it("opens a linked PDF in the preview, keeping its path private", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[final-report.pdf](/workspace/final-report.pdf)",
      message: { threadId: "thread-1", messageId: "message-1" },
    }));
    expect(html).toContain('title="Preview: final-report.pdf"');
    expect(html).not.toContain("/workspace/final-report.pdf");
  });

  it("does not nest a preview button in an anchor or block in a paragraph", () => {
    const standalone = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "![Launch art](https://assets.example/hero.png)",
    }));
    const linked = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "[![Launch art](https://assets.example/hero.png)](https://assets.example/original.png)",
    }));
    expect(standalone).not.toMatch(/<p[^>]*>\s*<div/);
    expect(linked).not.toMatch(/<a[^>]*>[\s\S]*role="button"/);
    expect(linked).toContain("href=\"https://assets.example/original.png\"");
  });

  it("does not expose a message-scoped host image path to the img element", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "![Generated preview](/workspace/output.png)",
      message: { threadId: "thread-1", messageId: "message-1" },
    }));
    expect(html).toContain("Loading Generated preview");
    expect(html).not.toContain("src=\"/workspace/output.png\"");
  });
});

describe("ChatMarkdown code blocks", () => {
  it.each([
    ["tsx", "TypeScript (TSX)"],
    ["averylongunknownlanguageidentifier", "Averylongunknownlanguageidentifier"],
  ])("lets the %s badge shrink without wrapping the count or controls", (lang, label) => {
    const html = renderToStaticMarkup(createElement(CodeBlock, {
      code: "first\nsecond", lang,
    }));
    const badge = html.match(/<span[^>]*title="[^"]*"[^>]*>/)?.[0];
    expect(badge).toContain(`title="${label}"`);
    expect(badge).toContain("min-w-0 truncate");
    expect(html).toContain("flex min-w-0 flex-1 items-center gap-2");
    expect(html).toMatch(/<span class="[^"]*shrink-0 whitespace-nowrap[^"]*">2 lines<\/span>/);
    expect(html).toContain("flex shrink-0 items-center gap-1 whitespace-nowrap");
    expect(html).toContain('aria-label="Copy code to clipboard"');
    expect(html).toContain('aria-label="Wrap long lines"');
  });

  it.each([["c++", "C++"], ["c#", "C#"]])("preserves punctuation in the %s fence label", (lang, label) => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `\`\`\`${lang}\nint value = 1;\n\`\`\``,
    }));
    expect(html).toContain(`>${label}</span>`);
  });

  it("counts deliberate blank lines before the closing fence", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```ts\nconst x = 1;\n\n```",
    }));
    expect(html).toContain("2 lines");
    expect(html).toContain("const x = 1;\n</pre>");
  });

  it("renders normalized language badge, line count, and accessible buttons for fenced code", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```ts\nconst x: number = 42;\nconsole.log(x);\n```",
    }));

    expect(html).toContain("TypeScript");
    expect(html).toContain("2 lines");
    expect(html).toContain('aria-label="Copy code to clipboard"');
    expect(html).toContain('aria-label="Wrap long lines"');
    expect(html).toContain('aria-label="Download snippet as file"');
    expect(html).toContain('title="Copy code"');
    expect(html).toContain('title="Download snippet as file"');
    expect(html).toContain('type="button"');
  });

  it("renders singular line count and handles unknown or omitted language identifiers", () => {
    const htmlUnknown = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```zig\nconst std = @import(\"std\");\n```",
    }));
    expect(htmlUnknown).toContain("Zig");
    expect(htmlUnknown).toContain("1 line");

    const htmlOmitted = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```\necho plain\n```",
    }));
    expect(htmlOmitted).toContain("Code");
    expect(htmlOmitted).toContain("1 line");
  });

  it("renders CodeBlock component directly with proper structure and accessibility", () => {
    const html = renderToStaticMarkup(createElement(CodeBlock, {
      code: "line1\nline2\nline3\n",
      lang: "py",
    }));

    expect(html).toContain("Python");
    expect(html).toContain("4 lines");
    expect(html).toContain('aria-label="Copy code to clipboard"');
    expect(html).toContain('aria-label="Wrap long lines"');
    expect(html).toContain('aria-label="Download snippet as file"');
    expect(html).toContain("line1\nline2\nline3");
  });
});

describe("a fence's wrap directive", () => {
  it("a fence with a trailing wrap token opens wrapped on first render", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```text wrap\nalpha beta gamma\n```",
    }));

    expect(html).toContain("whitespace-pre-wrap break-words overflow-x-hidden");
    expect(html).toContain('aria-pressed="true"');
    expect(html).not.toContain("overflow-x-auto");
  });

  it("a fence with a leading wrap token opens wrapped and keeps the real language", async () => {
    const originalUseEffect = (await vi.importActual<typeof React>("react")).useEffect;
    const effects: React.EffectCallback[] = [];
    const effect = vi.mocked(React.useEffect).mockImplementation((callback) => { effects.push(callback); });
    shiki.codeToHtml.mockResolvedValue("<pre></pre>");
    const cleanup: ReturnType<React.EffectCallback>[] = [];
    try {
      const html = renderToStaticMarkup(createElement(ChatMarkdown, {
        text: "```wrap text\nalpha beta\n```",
      }));

      expect(html).toContain("whitespace-pre-wrap break-words overflow-x-hidden");
      expect(html).toContain('aria-pressed="true"');
      expect(html).toContain('title="Text"');
      expect(html).not.toContain('title="Wrap"');
      for (const callback of effects.splice(0)) cleanup.push(callback());
      await vi.waitFor(() => expect(shiki.codeToHtml).toHaveBeenCalledWith(
        "alpha beta",
        expect.objectContaining({ lang: "text" }),
      ));
    } finally {
      for (const close of cleanup) if (typeof close === "function") close();
      effect.mockImplementation(originalUseEffect);
      shiki.codeToHtml.mockReset();
    }
  });

  it("the fence info parser is order independent and case insensitive", () => {
    expect(parseFenceInfo("wrap", "text")).toEqual({ lang: "text", wrap: true });
    expect(parseFenceInfo("text", "wrap")).toEqual({ lang: "text", wrap: true });
    expect(parseFenceInfo("text", "WRAP")).toEqual({ lang: "text", wrap: true });
    expect(parseFenceInfo("wrap", undefined)).toEqual({ lang: "", wrap: true });
    expect(parseFenceInfo("text", undefined)).toEqual({ lang: "text", wrap: false });
  });

  it("a fence without a token opens unwrapped", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```ts\nconst x = 1;\n```",
    }));

    expect(html).toContain("overflow-x-auto");
    expect(html).not.toContain("whitespace-pre-wrap");
    expect(html).toContain('aria-pressed="false"');
  });

  it("a mermaid fence carrying a wrap token still renders the diagram", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```mermaid wrap\nflowchart LR\n  Ship-->Sea\n```",
    }));

    expect(html).toContain('title="Mermaid diagram"');
    expect(html).toContain("flowchart LR");
    expect(html).not.toContain('aria-label="Wrap long lines"');
    expect(html).not.toContain('aria-label="Download snippet as file"');
    expect(html).not.toContain('aria-label="Copy code to clipboard"');
  });

  it("the Save filename derives from the resolved language", () => {
    expect(getSnippetFileName(parseFenceInfo("wrap", "text").lang)).toBe("snippet.text");
    expect(getSnippetFileName(parseFenceInfo("text", "wrap").lang)).toBe("snippet.text");
  });

  const wrapButton = (host: HTMLElement) =>
    host.querySelector<HTMLButtonElement>('button[aria-pressed]')!;

  it("a block already on screen opens wrapped when the fence gains a wrap token", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "```text\nalpha beta\n```" })));
      expect(wrapButton(host).getAttribute("aria-pressed")).toBe("false");
      expect(host.innerHTML).toContain("overflow-x-auto");

      await act(async () => root.render(createElement(ChatMarkdown, { text: "```text wrap\nalpha beta\n```" })));
      expect(wrapButton(host).getAttribute("aria-pressed")).toBe("true");
      expect(host.innerHTML).toContain("whitespace-pre-wrap break-words overflow-x-hidden");
      expect(host.innerHTML).not.toContain("overflow-x-auto");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("a block already on screen unwraps when the fence loses its wrap token", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "```text wrap\nalpha beta\n```" })));
      expect(wrapButton(host).getAttribute("aria-pressed")).toBe("true");

      await act(async () => root.render(createElement(ChatMarkdown, { text: "```text\nalpha beta\n```" })));
      expect(wrapButton(host).getAttribute("aria-pressed")).toBe("false");
      expect(host.innerHTML).toContain("overflow-x-auto");
      expect(host.innerHTML).not.toContain("whitespace-pre-wrap break-words overflow-x-hidden");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("a code-only update keeps the Wrap toggle the person chose", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "```text wrap\nalpha\n```" })));
      await act(async () => wrapButton(host).click());
      expect(wrapButton(host).getAttribute("aria-pressed")).toBe("false");

      await act(async () => root.render(createElement(ChatMarkdown, { text: "```text wrap\nalpha beta gamma\n```" })));
      expect(wrapButton(host).getAttribute("aria-pressed")).toBe("false");
      expect(host.innerHTML).toContain("overflow-x-auto");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("bidi: message content carries its own direction", () => {
  const ARABIC = "مرحبا بالعالم";

  it("goes with the script that has more words, so an Arabic answer opening on a Latin name stays right-to-left", () => {
    expect(textDirection("Chrome 158 هو الإصدار الأحدث من المتصفح")).toBe("rtl");
    expect(textDirection("Node.js بيئة تشغيل لجافاسكريبت على الخادم")).toBe("rtl");
    expect(textDirection("OpenMausBot v0.1.169 صدر في 2026-11-18 مع إصلاحات كثيرة")).toBe("rtl");
    expect(textDirection("The Arabic word مرحبا means hello")).toBe("ltr");
    expect(textDirection("שלום is how you say hello in Hebrew, among other things")).toBe("ltr");
  });

  it("does not count a bare address, which is Latin in any language", () => {
    expect(textDirection("راجع https://github.com/milind-soni/OpenMausBot/issues/6541 للتفاصيل")).toBe("rtl");
    expect(textDirection("https://openmausbot.com/download هو رابط التحميل الرسمي")).toBe("rtl");
    expect(textDirection("انظر www.example.com/a/very/long/path/to/the/release/notes هنا")).toBe("rtl");
    expect(textDirection("https://example.com/page")).toBe("ltr");
  });

  it("keeps an Arabic sentence right-to-left when it holds long technical Latin tokens", () => {
    expect(textDirection("شغّل pnpm install --frozen-lockfile بعدين")).toBe("rtl");
    expect(textDirection("استخدم TypeScriptLanguageServer")).toBe("rtl");
    expect(textDirection("راجع pnpm.io/installation/and/more/details/here للتفاصيل")).toBe("rtl");
  });

  it("keeps an English sentence left-to-right when it holds an Arabic name", () => {
    expect(textDirection("Meeting with محمد عبد الرحمن at 5")).toBe("ltr");
    expect(textDirection("Set process.env.NODE_ENV in config.ts for مرحبا")).toBe("ltr");
  });

  it("counts a word that ends a sentence, and still skips a dotted technical token", () => {
    expect(textDirection("Hello. Welcome. مرحبا")).toBe("ltr");
    expect(textDirection("Done! Thanks, really? مرحبا بك")).toBe("ltr");
    expect(textDirection("افتح config.ts. ثم احفظ")).toBe("rtl");
  });

  it("does not count digits as words, Arabic-Indic ones included", () => {
    expect(textDirection("١٢٣ hello")).toBe("ltr");
    expect(textDirection("١٢٣ مرحبا")).toBe("rtl");
    expect(textDirection("٤٥٦ ٧٨٩ hello world")).toBe("ltr");
  });

  it("does not let an address swallow the RTL text glued to it", () => {
    expect(textDirection("API https://x.io/aوالتفاصيل هنا")).toBe("rtl");
    expect(textDirection("التوثيق (https://pnpm.io/installation) فيه كل التفاصيل")).toBe("rtl");
    expect(textDirection("مرحبا welcome https://example.com،والتفاصيل")).toBe("rtl");
  });

  it("keeps a link label and the Arabic prose right after it apart when judging the block", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "مرحبا welcome [https://example.com](https://example.com)،والتفاصيل",
    }));
    expect(html).toMatch(/<p dir="rtl"/);
  });

  it("gives a list whose items open on Latin names the direction of its text", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: [
        "- **Chrome**: متصفح من جوجل يعمل على كل الأنظمة",
        "- **Firefox**: متصفح مفتوح المصدر من موزيلا",
      ].join("\n"),
    }));
    expect(html).toMatch(/<ul dir="rtl"/);
  });

  it("breaks a tie with the first strong letter, ignoring weak characters", () => {
    expect(textDirection("مرحبا")).toBe("rtl");
    expect(textDirection("hello")).toBe("ltr");
    expect(textDirection("")).toBe("ltr");
    expect(textDirection("  «2024» — مرحبا hello")).toBe("rtl");
    expect(textDirection("🎉 42. hello مرحبا")).toBe("ltr");
    expect(textDirection("שלום")).toBe("rtl");
    expect(textDirection("\u0780")).toBe("rtl");
    expect(textDirection("\u07CA")).toBe("rtl");
    expect(textDirection("\uFB2E")).toBe("rtl");
    expect(textDirection("\u{10D00}")).toBe("rtl");
    expect(textDirection("\u{10E80}")).toBe("rtl");
    expect(textDirection("\u{10D50}")).toBe("rtl");
    expect(textDirection("\u{10F70}")).toBe("rtl");
    expect(textDirection("\u{1E900}")).toBe("rtl");
    expect(textDirection("\u{11000}\u{11005}")).toBe("ltr");
    expect(textDirection("\u0915")).toBe("ltr");
    expect(textDirection("\u4E2D")).toBe("ltr");
  });

  it("gives every block its own direction instead of the UI's", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: [
        `# ${ARABIC}`,
        "",
        `${ARABIC} paragraph`,
        "",
        "An English paragraph stays left-to-right.",
        "",
        `> ${ARABIC}`,
        "",
        `- ${ARABIC}`,
        "",
        `| ${ARABIC} | b |`,
        "| --- | --- |",
        `| ${ARABIC} | 2 |`,
      ].join("\n"),
    }));

    expect(html).toContain('<div dir="rtl" class="md-heading mt-3 text-[20px] font-semibold leading-[26px] tracking-[-0.01em]">');
    expect(html).toContain('<p dir="rtl">');
    expect(html).toContain('<p dir="ltr">An English paragraph');
    expect(html).toContain('<blockquote dir="rtl"');
    expect(html).toContain('<ul dir="rtl"');
    expect(html).toContain('<table dir="rtl"');
  });

  it("keeps a table on one direction so columns and cells stay aligned", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `| ${ARABIC} | ms |\n| --- | --- |\n| buildIndex | 340 |`,
    }));
    expect(html).toContain('<table dir="rtl"');
    expect(html).not.toContain("<th dir=");
    expect(html).not.toContain("<td dir=");
  });

  it("judges a block by its prose, not by the code inside it", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `\`fs.readFileSync\` ${ARABIC} داخل الحلقة`,
    }));
    expect(html).toContain('<p dir="rtl">');
  });

  it("uses logical box properties so indents and rules follow the text", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `- ${ARABIC}\n\n1. ${ARABIC}\n\n> ${ARABIC}\n\n| a |\n| --- |\n| b |`,
    }));

    expect(html).toContain("list-disc space-y-1 ps-5");
    expect(html).toContain("list-decimal space-y-1 ps-5");
    expect(html).toContain("border-s-2 border-hairline ps-3");
    expect(html).toContain('scope="col"');
    expect(html).not.toMatch(/class="[^"]*\bpl-5\b/);
    expect(html).not.toMatch(/class="[^"]*\bborder-l-2\b/);
    expect(html).not.toMatch(/class="[^"]*\btext-left\b/);
  });

  it("pins code left-to-right and isolates it from the surrounding RTL text", () => {
    const inline = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `${ARABIC} \`items[0].name\` ${ARABIC}`,
    }));
    expect(inline).toContain('<code dir="ltr"');
    expect(inline).toContain("[unicode-bidi:isolate]");

    const fenced = renderToStaticMarkup(createElement(CodeBlock, {
      code: "const total = items[0].count + 1;",
      lang: "ts",
    }));
    expect(fenced).toContain('<div dir="ltr"');
  });

  it("starts a single long line wrapped, but not a short line or several lines", () => {
    const fence = (code: string, lang: string) => renderToStaticMarkup(createElement(ChatMarkdown, { text: `\`\`\`${lang}\n${code}\n\`\`\`` }));
    const long = fence(`echo ${"a".repeat(40)} > ~/example/some-long-file-name.sha && cat ~/example/file`, "sh");
    expect(long).toContain('aria-pressed="true"');
    expect(long).toContain("whitespace-pre-wrap");
    const short = fence("pnpm test", "sh");
    expect(short).toContain('aria-pressed="false"');
    const several = fence(`${"x".repeat(100)}\ny`, "ts");
    expect(several).toContain('aria-pressed="false"');
  });

  it("lets an inline span break, so a long path cannot leave the bubble", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `${ARABIC} \`dist/{download,privacy,terms,license,support,presskit,changelogs,docs,about,feedback}\` ${ARABIC}`,
    }));
    const inline = /<code [^>]*class="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(inline).toContain("break-words");
  });

  it("gives links a base direction, not isolation alone", () => {
    const url = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `${ARABIC} <https://example.test/a/b?x=1> ${ARABIC}`,
    }));
    expect(url).toContain('dir="auto"');

    const labelled = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `[${ARABIC}](https://example.test/a)`,
    }));
    expect(labelled).toContain('dir="auto"');

    const path = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: `${ARABIC} [report](/Users/maus/out/report.md) ${ARABIC}`,
      message: { threadId: "thread-1", messageId: "message-1" },
    }));
    expect(path).toContain('<span dir="ltr"');
  });
});

describe("mention roster comparison", () => {
  const roster = [{ name: "Eve" }, { name: "Scout", color: "teal" as const }];

  it("treats a rebuilt array with the same roster as unchanged", () => {
    expect(samePeers(roster, roster.map((peer) => ({ ...peer })))).toBe(true);
  });

  it("notices a renamed, newly hidden, or recoloured peer", () => {
    expect(samePeers(roster, [{ name: "Eve" }, { name: "Scout-2", color: "teal" as const }])).toBe(false);
    expect(samePeers(roster, [{ name: "Eve", hidden: true }, roster[1]!])).toBe(false);
    expect(samePeers(roster, [{ name: "Eve" }, { name: "Scout", color: "coral" as const }])).toBe(false);
  });

  it("notices a peer joining or leaving", () => {
    expect(samePeers(roster, [...roster, { name: "Kim" }])).toBe(false);
    expect(samePeers(roster, [roster[0]!])).toBe(false);
  });
});
describe("mermaid diagrams", () => {
  it("routes mermaid fences to the diagram frame instead of the code chrome", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```mermaid\nflowchart LR\n  Ship-->Sea\n```",
    }));
    expect(html).toContain('title="Mermaid diagram"');
    expect(html).toContain("flowchart LR");
    expect(html).not.toContain('aria-label="Wrap long lines"');
  });

  it("matches the fence tag case-insensitively", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```Mermaid\nflowchart LR\n  Ship-->Sea\n```",
    }));
    expect(html).toContain('title="Mermaid diagram"');
  });

  it("offers the diagram as a file the person can save", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```mermaid\nflowchart LR\n  Ship-->Sea\n```",
    }));
    expect(html).toContain("Save as file");
  });

  it("keeps ordinary fenced code on the highlighter path", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, {
      text: "```ts\nconst sea = true;\n```",
    }));
    expect(html).not.toContain("Mermaid diagram");
    expect(html).toContain('aria-label="Copy code to clipboard"');
  });
});

it("renders mermaid strictly and serves repeat views from cache", async () => {
  const originalUseEffect = (await vi.importActual<typeof React>("react")).useEffect;
  const effects: React.EffectCallback[] = [];
  const effect = vi.mocked(React.useEffect).mockImplementation((callback) => { effects.push(callback); });
  const initialize = vi.fn();
  const render = vi.fn().mockResolvedValue({ svg: "<svg>sea lanes</svg>" });
  vi.doMock("mermaid", () => ({ default: { initialize, render } }));
  const cleanup: ReturnType<React.EffectCallback>[] = [];
  const fence = "```mermaid\nflowchart LR\n  Ship-->Sea\n```";
  try {
    renderToStaticMarkup(createElement(ChatMarkdown, { text: fence }));
    for (const callback of effects.splice(0)) cleanup.push(callback());
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    expect(initialize).toHaveBeenCalledWith(expect.objectContaining({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
    }));
    expect(render).toHaveBeenCalledWith(expect.any(String), "flowchart LR\n  Ship-->Sea");

    expect(renderToStaticMarkup(createElement(ChatMarkdown, { text: fence }))).toContain("<svg>sea lanes</svg>");
    for (const callback of effects.splice(0)) cleanup.push(callback());
    await Promise.resolve();
    expect(render).toHaveBeenCalledTimes(1);
  } finally {
    for (const close of cleanup) if (typeof close === "function") close();
    effect.mockImplementation(originalUseEffect);
    vi.doUnmock("mermaid");
  }
});

it("bounds the mermaid diagram cache by bytes as well as by count", async () => {
  // A diagram's SVG can be far larger than the code that made it, the way Shiki's HTML is. The cache was bounded by
  // count alone, so fifty large diagrams could hold far more memory than the fifty small ones the bound was written
  // for. The same bound the code-highlight cache has keeps the renderer's heap in one place.
  const originalUseEffect = (await vi.importActual<typeof React>("react")).useEffect;
  const effects: React.EffectCallback[] = [];
  const effect = vi.mocked(React.useEffect).mockImplementation((callback) => { effects.push(callback); });
  const initialize = vi.fn();
  let svgChars = 1000;
  const render = vi.fn().mockImplementation(async () => ({ svg: "<svg>" + "x".repeat(svgChars) + "</svg>" }));
  vi.doMock("mermaid", () => ({ default: { initialize, render } }));
  const cleanup: ReturnType<React.EffectCallback>[] = [];
  const draw = async (code: string) => {
    const calls = render.mock.calls.length;
    renderToStaticMarkup(createElement(ChatMarkdown, { text: "```mermaid\n" + code + "\n```" }));
    for (const callback of effects.splice(0)) cleanup.push(callback());
    await vi.waitFor(() => expect(render.mock.calls.length).toBe(calls + 1), { interval: 1 });
    await render.mock.results[calls]!.value;
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  // Whether a diagram is still cached: drawing it again must not call mermaid again.
  const cached = async (code: string) => {
    const calls = render.mock.calls.length;
    renderToStaticMarkup(createElement(ChatMarkdown, { text: "```mermaid\n" + code + "\n```" }));
    for (const callback of effects.splice(0)) cleanup.push(callback());
    // A cache miss goes through the dynamic import before render() is called; let that turn settle before deciding.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return render.mock.calls.length === calls;
  };
  try {
    // A single diagram bigger than the whole bound is not kept: storing it would push every other entry out.
    svgChars = MERMAID_CACHE_MAX_CHARS + 1;
    await draw("huge diagram");
    expect(await cached("huge diagram")).toBe(false);

    // Diagrams that together pass the bound are kept.
    svgChars = Math.floor(MERMAID_CACHE_MAX_CHARS / 4);
    await draw("first diagram");
    await draw("second diagram");
    expect(await cached("first diagram")).toBe(true);

    // Each of these is a quarter of the bound again, so before either is stored the two small ones are evicted:
    // the cache keeps to the bound exactly as the highlight cache does.
    svgChars = Math.floor(MERMAID_CACHE_MAX_CHARS / 2);
    await draw("third diagram");
    expect(await cached("third diagram")).toBe(true);
    expect(await cached("first diagram")).toBe(false);
  } finally {
    for (const close of cleanup) if (typeof close === "function") close();
    effect.mockImplementation(originalUseEffect);
    vi.doUnmock("mermaid");
  }
});

describe("Simple mode's code block", () => {
  const simple = (render: () => string) => {
    mode.advanced = false;
    try { return render(); } finally { mode.advanced = true; }
  };

  it("drops the header bar for a quiet surface, with Copy and a ⋯ menu on a hover plate", () => {
    const html = simple(() => renderToStaticMarkup(createElement(CodeBlock, { code: "const a = 1;", lang: "js" })));
    expect(html).toMatch(/class="chat-code-block group\/code relative my-2 overflow-hidden rounded-xl bg-ink\/\[0\.04\]"/);
    expect(html).not.toContain("border-hairline");
    expect(html).not.toContain('aria-label="Wrap long lines"');
    const plate = html.match(/<div data-code-plate="[^"]*" class="([^"]*)"/)?.[1] ?? "";
    expect(plate.split(" ")).toEqual(expect.arrayContaining(["opacity-0", "group-hover/code:opacity-100", "focus-within:opacity-100", "touch:opacity-100"]));
    expect(html).toContain('aria-label="Copy code"');
    expect(html).toContain('aria-label="More"');
    // A finger-sized target on touch screens, and a ring on the menu's button for the keyboard.
    expect(html.match(/<button[^>]*aria-label="Copy code"[^>]*>/)?.[0]).toContain("touch:size-11");
    expect(html.match(/<button[^>]*aria-label="More"[^>]*>/)?.[0]).toContain("focus-visible:ring-2");
    expect(html).toMatch(/<pre class="[^"]*leading-5 px-3 py-2 text-ink-secondary/);
  });

  it("gives a diagram the same plate instead of its header", () => {
    const html = simple(() => renderToStaticMarkup(createElement(ChatMarkdown, { text: "```mermaid\ngraph TD; A-->B\n```" })));
    expect(html).toContain("data-code-plate");
    expect(html).toContain('aria-label="Copy diagram source"');
    expect(html).not.toContain('title="Mermaid diagram"');
  });
});

describe("a code block far from the screen", () => {
  it("stays plain until it comes near the screen, then is coloured", async () => {
    let report: IntersectionObserverCallback | undefined;
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
      constructor(callback: IntersectionObserverCallback) { report = callback; }
      observe() {}
      unobserve() {}
    };
    shiki.codeToHtml.mockReset();
    shiki.codeToHtml.mockImplementation(async (code: string) => `<pre class="near-probe">${code}</pre>`);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "```ts\nconst farAway = 1;\n```" })));
      expect(shiki.codeToHtml).not.toHaveBeenCalled();
      expect(host.textContent).toContain("const farAway = 1;");
      await act(async () => report!([{ target: host.querySelector(".chat-code-block")!, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));
      await vi.waitFor(() => expect(host.querySelector(".near-probe")?.textContent).toBe("const farAway = 1;"));
    } finally {
      await act(async () => root.unmount());
      host.remove();
      delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
      shiki.codeToHtml.mockReset();
    }
  });
});

describe("an inline local image in one part of a message", () => {
  beforeAll(async () => { await ensureChatKatex(); });

  const options = "$$\nx^2\n\n- total\n\n$$\nOptions\n\n+ Plan 1\n+ Plan 2\n$$\nz\n$$\n\n";
  it.each([
    ["", "", ""],
    ["See $$x^2$$ now.\n\n", "", "x^2"],
    ["See $$x^2$$ now.\r\n\r\n", "", "x^2"],
    [options, "\n\n$$", "x^2 - total"],
    [options.replaceAll("\n", "\r\n"), "\r\n\r\n$$", "x^2 - total"],
  ])("uses the image offset in the whole message after %j", async (intro, tail, formula) => {
    const image = "![Chart](file:///work/chart.png)";
    const part = intro + image + tail;
    const message = `Numbers:\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n${part}`;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, {
        text: part,
        sourceStart: message.indexOf(part),
        message: { threadId: "thread-1", messageId: "message-1" },
      })));
      await vi.waitFor(() => expect(host.querySelector("img")?.getAttribute("src")).toBe(
        `/api/threads/thread-1/messages/message-1/file?preview=1&ref=${message.indexOf(image)}`,
      ));
      if (formula) expect(host.querySelector("annotation")?.textContent?.trim().replace(/\s+/g, " ")).toBe(formula);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("coordinate_bots mention prefix before block Markdown", () => {
  const mentionPeers = [{ id: "eng", name: "Engineer", color: "blue" as const }];

  it.each([
    ["heading", "@Engineer\n\n### Summary\n- Check the migration", ">Summary</div>", "### Summary"],
    ["blockquote", "@Engineer\n\n> Important note", "<blockquote", "&gt; Important note"],
    ["fenced code", "@Engineer\n\n```ts\nconst x = 1;\n```", 'data-look="code-block"', "```ts"],
    ["table", "@Engineer\n\n| Key | Value |\n| --- | --- |\n| A | 1 |", "<table", "| Key | Value |"],
    ["thematic break", "@Engineer\n\n---\nNext section", "<hr", "<h2"],
    ["ordered list starting past 1", "@Engineer\n\n2. Second item", "<ol", "2. Second item"],
  ])("renders a leading %s cleanly after the mention paragraph", (_label, text, expectedTag, brokenOutput) => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text, mentionPeers }));
    expect(html).toContain("@Engineer");
    expect(html).toContain(expectedTag);
    expect(html).not.toContain(brokenOutput);
  });
});
