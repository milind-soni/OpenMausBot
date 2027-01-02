// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../lib/i18n";
import { StreamingReplyContext } from "@/state/live-reply";

const parsed = vi.hoisted(() => [] as string[]);
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return {
    ...actual,
    default: (options: Parameters<typeof actual.default>[0]) => {
      parsed.push(String(options.children));
      return actual.default(options);
    },
  };
});
const preParsed = vi.hoisted(() => [] as string[]);
vi.mock("mdast-util-from-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("mdast-util-from-markdown")>();
  return {
    ...actual,
    fromMarkdown: (...args: Parameters<typeof actual.fromMarkdown>) => {
      preParsed.push(String(args[0]));
      return actual.fromMarkdown(...args);
    },
  };
});
vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => true,
  readAdvancedMode: () => true,
}));

const { ChatMarkdown, clearChatMarkdownCache, ensureChatKatex, normalizeMathDelimiters } = await import("./ChatMarkdown");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("a reply's Markdown while it streams", () => {
  let host: HTMLDivElement;
  let root: Root;
  const draw = (text: string, streaming: boolean) =>
    act(() => root.render(createElement(StreamingReplyContext, { value: streaming }, createElement(ChatMarkdown, { text }))));
  // The streaming mark only gates the fade-in; the page under it is what is compared.
  const markup = () => host.innerHTML.replace(' data-streaming=""', "");

  beforeEach(() => {
    setLocale("en");
    clearChatMarkdownCache();
    parsed.length = 0;
    preParsed.length = 0;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("starts a long one-line block wrapped only once its fence closes, so a second line never unwraps it mid-stream", () => {
    const line = `echo ${"a".repeat(80)}`;
    const wrapPressed = () => host.querySelector("button[aria-pressed]")?.getAttribute("aria-pressed");
    for (const [open, closed] of [
      [`Run:\n\n\`\`\`sh\n${line}`, `Run:\n\n\`\`\`sh\n${line}\n\`\`\``],
      // A fence inside a list item is parsed while it is still being written.
      [`- Run:\n\n  \`\`\`sh\n  ${line}`, `- Run:\n\n  \`\`\`sh\n  ${line}\n  \`\`\``],
    ]) {
      draw(open!, true);
      expect(wrapPressed(), open).toBe("false");
      draw(closed!, false);
      expect(wrapPressed(), closed).toBe("true");
      act(() => root.render(null));
    }
  });

  it("parses each finished block once and only the last block again as text arrives", () => {
    const head = "# Plan\n\nFirst paragraph with **bold**.\n\n";
    draw(`${head}Second`, true);
    expect(parsed).toEqual(["# Plan\n\n", "First paragraph with **bold**.\n\n", "Second"]);
    parsed.length = 0;
    draw(`${head}Second paragraph`, true);
    expect(parsed, "the finished blocks were drawn from the cache").toEqual(["Second paragraph"]);
    parsed.length = 0;
    draw(`${head}Second paragraph grows`, true);
    expect(parsed).toEqual(["Second paragraph grows"]);
  });

  it("draws the same page as the finished reply, so the saved message replaces it without a change", () => {
    for (const text of [
      "# Title\n\nA paragraph with `code` and a [link](https://example.com).\n\n- one\n- two\n\n> quoted\n\nThe end.",
      "Prices: $5 and $10.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter the table.",
      "Intro\n\n```js\nconst a = 1;\n```\n\nOutro",
    ]) {
      draw(text, true);
      const streamed = markup();
      draw(text, false);
      expect(streamed, text).toBe(markup());
    }
  });

  it("falls back to one parse of the whole text when its syntax ties blocks together", () => {
    const text = "A claim.[^1]\n\nMore.\n\n[^1]: The source.";
    draw(text, true);
    expect(parsed).toEqual([text]);
    const streamed = markup();
    draw(text, false);
    expect(streamed).toBe(markup());
  });

  it("shows an open code fence as plain code with no actions, and offers them once it closes", () => {
    draw("Here:\n\n```ts\nconst a = 1;\nconst b", true);
    expect(parsed, "an open fence is not parsed").toEqual(["Here:\n\n"]);
    const block = host.querySelector(".chat-code-block")!;
    expect(block.textContent).toContain("const a = 1;\nconst b");
    const actions = block.querySelector(".chat-code-actions")!;
    expect(actions.classList.contains("invisible")).toBe(true);
    expect(actions.hasAttribute("inert")).toBe(true);

    draw("Here:\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\nDone", true);
    const closed = host.querySelector(".chat-code-actions")!;
    expect(closed.classList.contains("invisible")).toBe(false);
    expect(closed.hasAttribute("inert")).toBe(false);
  });

  it("keeps a fence's actions hidden while it is open inside a parsed block", () => {
    draw("Text right above\n```py\nprint(1)", true);
    const actions = host.querySelector(".chat-code-actions")!;
    expect(actions.hasAttribute("inert")).toBe(true);
    draw("Text right above\n```py\nprint(1)\n```", true);
    expect(host.querySelector(".chat-code-actions")!.hasAttribute("inert")).toBe(false);
  });

  /** Streams `text` in deltas of `step` characters and returns the characters handed to each parser along the way. */
  const stream = (text: string, step: number) => {
    for (let end = step; end < text.length + step; end += step) draw(text.slice(0, end), true);
    const chars = (sources: string[]) => sources.reduce((sum, source) => sum + source.length, 0);
    return { parsed: chars(parsed), longest: Math.max(...parsed.map((source) => source.length)), preParsed: chars(preParsed) };
  };
  const whole = (text: string) => {
    const streamed = markup();
    draw(text, false);
    expect(streamed).toBe(markup());
  };

  it("parses only the item being written of a long list", () => {
    const text = Array.from({ length: 150 }, (_, index) => `- item ${index} with **bold** and \`code\`\n`).join("");
    const work = stream(text, 13);
    expect(work.parsed, "each item is parsed a few times, never the list again").toBeLessThan(text.length * 5);
    expect(work.longest).toBeLessThan(80);
    expect(work.preParsed, "nothing is parsed to normalize or repair").toBe(0);
    expect(host.querySelectorAll("ul").length).toBe(1);
    expect(host.querySelectorAll("li").length).toBe(150);
    whole(text);
  });

  it("parses only the item being written of a long loose list under a lead line", () => {
    const text = `Steps:\n${Array.from({ length: 100 }, (_, index) => `${index + 1}. **Step ${index}**\n\n${" ".repeat(`${index + 1}. `.length)}Its body text.\n\n`).join("")}`;
    const work = stream(text, 13);
    expect(work.parsed).toBeLessThan(text.length * 5);
    expect(work.longest).toBeLessThan(80);
    expect(work.preParsed).toBe(0);
    expect(host.querySelectorAll("ol").length).toBe(1);
    expect(host.querySelectorAll("li > p").length).toBe(200);
    whole(text);
  });

  it("parses only the row being written of a long table", () => {
    const head = "| name | value | note |\n|------|------:|:-----|\n";
    const text = head + Array.from({ length: 150 }, (_, index) => `| row ${index} | ${index * 7} | some \`code\` |\n`).join("");
    const work = stream(text, 13);
    // Each row is parsed under the header, so a parse is three lines long.
    expect(work.parsed).toBeLessThan(text.length * 5 + 150 * 5 * head.length);
    expect(work.longest).toBeLessThan(head.length + 60);
    expect(work.preParsed, "only the header is checked for repair while it arrives").toBeLessThan(head.length * 10);
    expect(host.querySelector("table")!.getAttribute("aria-rowcount")).toBe("151");
    whole(text);
  });

  it.each([
    ["- item\n\n$$\nz\n\n+ w\n$$", ["z + w"], 1],
    ["- item\n\n$$\nz\n\n+ 1\n$$", ["z + 1"], 1],
    ["- item\n\n$$\nz\n\n+ 1\n+ 2\n$$", ["z + 1 + 2"], 1],
    ["- item\n\n$$\nz\n\n+ w^2\n$$", ["z + w^2"], 1],
    ["- Go up\n- Go in\n\n$$\nxy\n$$", ["xy"], 2],
    ["- y\n\n$$\n## Middle\n$$\nz\n$$", ["x - y", "z"], 0],
  ] as const)("keeps the same formulas while appending an unfinished display after %s", async (body, formulas, items) => {
    await ensureChatKatex();
    const first = "$$\nx\n\n" + body;
    const text = first + "\n\nLater:\n$$\na";
    for (const [source, streaming] of [[first, true], [text, true], [text, false]] as const) {
      draw(source, streaming);
      const math = host.querySelectorAll(".katex-display annotation");
      expect(Array.from(math, (node) => node.textContent?.trim().replace(/\s+/g, " "))).toEqual(formulas);
      expect(host.querySelectorAll("li")).toHaveLength(items);
      expect(host.querySelector(".katex-error")).toBeNull();
      if (items === 2) expect(Array.from(host.querySelectorAll("li"), (node) => node.textContent)).toEqual(["Go up", "Go in"]);
      else if (items) expect(host.querySelector("li")?.textContent).toBe("item");
      else expect(host.querySelector(".md-heading")?.textContent).toBe("Middle");
    }
  });

  it.each([
    ["$$\nP(x,y) = x^2\n\n- ab xy\n+ cd xy\n\n$$\nThen", "Then", 0, "P(x,y) = x^2 - ab xy + cd xy"],
    ["$$\nf(x) = x^2\n\n- total\n\n$$\nOptions (A):\n\n+ Plan 1\n+ Plan 2\n", "Plan 2", 2, "f(x) = x^2 - total"],
    ["$$\nf(x) = x^2\n\n- total\n\n$$\nOptions (A):\n\n+ Plan 1\n\n+ Plan 2\n", "Plan 2", 2, "f(x) = x^2 - total"],
    ["$$\nf(x) = x^2\n\n- total\n\n$$\n\n+ Plan 1\n", "Plan 1", 1, "f(x) = x^2 - total"],
    ["$$\nx^2\n\n- total\n\n$$\n选项\n\n+ Plan 1\n+ Plan 2\n", "Plan 2", 2, "x^2 - total", "z + w"],
    ["$$\na\n\n+ abc xy\n\n$$\nThen", "Then", 0, "a + abc xy"],
    ["$$\na\n\n+ ab xy\n+ cd xy\n\n$$\nThen", "Then", 0, "a + ab xy + cd xy"],
    ["$$\nS = \\{x :\n\n- 1 < x < 1\\}\n$$\nThen", "Then", 0, "S = \\{x : - 1 < x < 1\\}"],
    ["$$\nx y\n\n- ab xy\n- c\n\n$$\nThen", "Then", 0, "x y - ab xy - c"],
    ["$$\nf(x) = x^2\n\n- total\n\n$$\nChoose!\n\n+ Plan 1\n+ Plan 2\n", "Plan 2", 2, "f(x) = x^2 - total"],
    ["$$\nx\n\n- total\n\n$$\n**选项**\n\n+ Plan 1\n+ Plan 2\n", "Plan 2", 2, "x - total"],
    ["$$\nP(x,y) = x^2\n\n- ab xy\n- c\n$$\nThen", "Then", 0, "P(x,y) = x^2 - ab xy - c"],
    ["$$\nf(x) = x^2\n\n- total\n\n$$\n**Options:**\n\n+ Plan 1\n+ Plan 2\n", "Plan 2", 2, "f(x) = x^2 - total"],
    ["$$\nf(x) = x^2\n\n- y\n- z\n\n$$\n或", "或", 0, "f(x) = x^2 - y - z"],
    ["$$\nf(x) = a^2\n\n- ab x\n- c\n$$\nThen", "Then", 0, "f(x) = a^2 - ab x - c"],
    ["$$\ny = 2\n\n+ ab x\n+ cd x\n$$\nThen", "Then", 0, "y = 2 + ab x + cd x"],
    ["$$\nx\n\n- total\n\n$$\nOptions:\n\n+ Plan 1\n+ Plan 2\n", "Plan 2", 2, "x - total"],
    ["$$\nx\n\n- total\n\n$$\nOptions:\n\n+ 1\n+ 2\n", "2", 2, "x - total"],
    ["$$\nx\n\n- total\n- tax\n\n$$\nNext:", "Next:", 0, "x - total - tax"],
    ["$$\nx\n\n- total\n- tax\n\n$$\nDone.\n", "Done.", 0, "x - total - tax"],
    ["$$\nx\n\n- total\n- tax\n\n$$\nThen", "Then", 0, "x - total - tax"],
    ["$$\n\\frac{x\n\n- ab y\n}{z}\n$$\nThen", "Then", 0, "\\frac{x - ab y }{z}"],
    ["$$\n\\bigl(x\n\n- ab y\n\\bigr)\n$$\nThen", "Then", 0, "\\bigl(x - ab y \\bigr)"],
    ["$$\nx\n\n- total\n\n$$\nA\n\n+ B\n+ C\n", "C", 2, "x - total"],
    ["$$\nx\n\n- total\n\n$$\nA\n\n+ B\n+ [Read](https://example.com)\n", "Read", 2, "x - total"],
    ["$$\n\\left[x\n\n- y\n\\right](z)\n$$\nThen", "Then", 0, "\\left[x - y \\right](z)"],
    ["$$\n\\left(x\n\n- ab y\n\\right)\n$$\n或", "或", 0, "\\left(x - ab y \\right)"],
    ["$$\n\\left(x\n\n- total\n\\right)\n\n$$\nA\n\n- B\n- C\n", "C", 2, "\\left(x - total \\right)"],
    ["$$\nx\n\n- total\n\n$$\nA\n\n- B\n- [Read](https://example.com)\n", "Read", 2, "x - total"],
    ["$$\n\\left(x\n\n- ab y\\right)\n$$\n或", "或", 0, "\\left(x - ab y\\right)"],
    ["$$\nx\n\n- total\n\n$$\nA\n\n- B\n", "B", 1, "x - total"],
    ["$$\n\\left(x\n\n- y\\right)\n\n$$\n或", "或", 0, "\\left(x - y\\right)", "\\frac{1}{\\sqrt{2}}"],
    ["$$\nx\n\n- total\n\n$$\nA", "A", 0, "x - total", "\\frac{1}{\\sqrt{2}}"],
    ["$$\nx\n\n- total\n$$\nThen", "Then", 0, "x - total"],
    ["$$\nx\n\n- total\n$$\n接下来", "接下来", 0, "x - total", "\\frac{1}{\\sqrt{2}}"],
    ["$$\nx\n\n- total\n$$\nx = 1 is the initial value.", "x = 1 is the initial value.", 0, "x - total"],
    ["$$\nx\n\n- y\n$$\nThen", "Then", 0],
    ["\\[\nx\n\n- y\n\\]\n接下来。\n", "接下来。", 0],
    ["- Step 1:\n  $$\n  x\n\n  - y\n  $$\n- Step 2\n", "Step 2", 2],
  ] as const)("keeps a complete formula while the next one arrives after %s", async (first, prose, items, subtraction: string = "x - y", next: string = "z") => {
    await ensureChatKatex();
    const opener = first + "\n$$";
    const reply = opener + "\n\n" + next + "\n$$\n\n## Next\n\nFinal paragraph.";
    const check = (source: string) => {
      const math = host.querySelectorAll(".katex-display annotation");
      expect(Array.from(math, (node) => node.textContent?.trim().replace(/\s+/g, " "))).toEqual(source === reply ? [subtraction, next] : [subtraction]);
      expect(host.querySelectorAll("li")).toHaveLength(items);
      expect(host.querySelector(".katex-error")).toBeNull();
      expect(host.textContent).toContain(prose);
      if (source === reply) {
        expect(host.querySelector(".md-heading")?.textContent).toBe("Next");
        expect(host.textContent).toContain("Final paragraph.");
      }
    };
    for (const [source, streaming] of [[opener, true], [opener + "\n", true], [reply, true], [reply, false]] as const) {
      draw(source, streaming);
      check(source);
    }
    act(() => root.unmount());
    clearChatMarkdownCache();
    root = createRoot(host);
    draw(reply, false);
    check(reply);
  });

  it("resolves a streamed list-shaped sum when generation stops", async () => {
    await ensureChatKatex();
    const prefix = "$$\na\n\n+ abc xyz\n+ abc uvw\n\n";
    draw(prefix, true);
    expect(host.querySelectorAll("li")).toHaveLength(2);
    const text = prefix + "$$";
    draw(text, true);
    expect(host.querySelectorAll("li")).toHaveLength(2);
    const check = () => {
      draw(text, false);
      expect(host.querySelector("li")).toBeNull();
      expect(host.querySelector(".katex-display annotation")?.textContent?.trim().replace(/\s+/g, " ")).toBe("a + abc xyz + abc uvw");
    };
    check();
    act(() => root.unmount());
    clearChatMarkdownCache();
    root = createRoot(host);
    check();
  });

  it.each([
    ["first item", "second item", "z"],
    ["first item", "second item", "ab"],
    ["first item", "second item", "x+1"],
    ["sign in", "log in", "z"],
    ["sign in", "sign up", "z"],
    ["查看 账号", "查看 余额", "z"],
    ["Go up", "Go in", "z"],
    ["登录 账号", "查看 余额", "z"],
    ["keep it", "send it", "z"],
  ])("keeps + %s and + %s visible before a display of %s", async (first, second, formula) => {
    await ensureChatKatex();
    const list = "$$\nx\n\n+ " + first + "\n+ " + second + "\n\n";
    const display = "$$\n" + formula + "\n$$";
    for (let i = 0; i <= display.length; i++) {
      draw(list + display.slice(0, i), true);
      expect.soft(Array.from(host.querySelectorAll("li"), (node) => node.textContent)).toEqual([first, second]);
    }
    expect(host.querySelector(".katex-display annotation")?.textContent?.trim()).toBe(formula);
    whole(list + display);
  });

  it.each([
    ["\n", "Then"],
    ["\n", "1. result"],
    ["\n", "x+1"],
    ["\r\n", "x+1"],
  ])("shows a closed sum as the next line streams with %j before %s", async (eol, next) => {
    await ensureChatKatex();
    const list = ["$$", "a", "", "+ abc xy", "+ abc uv"].join(eol);
    for (const gap of [eol, eol + eol]) {
      draw(list, true);
      expect(host.querySelectorAll("li")).toHaveLength(2);
      const prefix = list + eol + eol + "$$" + gap;
      for (let i = 1; i <= next.length; i++) {
        draw(prefix + next.slice(0, i), true);
        const math = host.querySelector(".katex-display annotation")?.textContent?.trim().replace(/\s+/g, " ");
        expect.soft(math, next.slice(0, i)).toBe("a + abc xy + abc uv");
      }
      whole(prefix + next);
    }
  });

  it.each(["\n", "\r\n"])("shows a closed sum of different products before x+1 with %j", async (eol) => {
    await ensureChatKatex();
    const list = ["$$", "a", "", "+ ab xy", "+ cd uv"].join(eol);
    for (const gap of [eol, eol + eol]) {
      draw(list, true);
      const prefix = list + eol + eol + "$$" + gap;
      for (const tail of ["x", "x+", "x+1"]) draw(prefix + tail, true);
      expect.soft(host.querySelector("li")).toBeNull();
      expect.soft(host.querySelector(".katex-display annotation")?.textContent?.trim().replace(/\s+/g, " ")).toBe("a + ab xy + cd uv");
      whole(prefix + "x+1");
    }
  });

  it.each([
    ["ab xy", "ab uv", false],
    ["ab xy", "ab vu", false],
    ["ab xy", "ab xz", false],
    ["AB xy", "AB uv", false],
    ["ax by", "ax cz", false],
    ["ab xy", "cd uv", false],
    ["Ab xy", "cd uv", false],
    ["Run now", "Log out", true],
    ["Go up", "Run now", true],
    ["API key", "API url", true],
    ["sign in", "sign up", true],
    ["Go up", "Go in", true],
    ["Go up", "Do it", true],
  ] as const)("classifies %s and %s consistently while the next display streams (%#)", async (left, right, keepList) => {
    await ensureChatKatex();
    for (const eol of ["\n", "\r\n"]) {
      const list = ["$$", "a", "", "+ " + left, "+ " + right].join(eol);
      const prefix = list + eol + eol + "$$" + eol;
      const expectedList = keepList ? [left, right] : [];
      const expectedMath = keepList ? [] : ["a + " + left + " + " + right];
      draw(list, true);
      for (const tail of ["x", "x+", "x+1"]) {
        draw(prefix + tail, true);
        expect(Array.from(host.querySelectorAll("li"), (node) => node.textContent?.trim())).toEqual(expectedList);
        expect(Array.from(host.querySelectorAll(".katex-display annotation"), (node) => node.textContent?.trim().replace(/\s+/g, " "))).toEqual(expectedMath);
      }
    }
  });

  it.each([
    "abc xy\n+ abc uv",
    "Ab xy\n+ cd uv",
    "abc xyz\n+ abc uvw",
    "abc xyz\n+ def xyz",
  ])("keeps a sum with factors %s in one display", async (terms) => {
    await ensureChatKatex();
    const text = "$$\na\n\n+ " + terms + "\n\n$$";
    draw(text, true);
    expect(host.querySelector(".katex-display annotation")?.textContent?.trim().replace(/\s+/g, " ")).toBe(
      "a + " + terms.replace("\n", " "),
    );
    expect(host.querySelector("li")).toBeNull();
    whole(text);
  });

  it.each(["\n", "\r\n"])("keeps a list and an image between displays with %j line breaks", async (eol) => {
    await ensureChatKatex();
    const pair = "$$\nx\n\n- ab\n\n$$\nA\n\n+ B\n$$\nAb c\n$$";
    const message = { threadId: "thread-1", messageId: "message-1" };
    vi.stubGlobal("IntersectionObserver", undefined);
    try {
      for (const tail of ["", "\n\n$$\nq", "\n\n$$\nq\n$$"]) {
        const text = (pair + "\n\n![Chart](file:///work/chart.png)" + tail).replaceAll("\n", eol);
        draw(text, true);
        act(() => root.render(createElement(ChatMarkdown, { text, message })));
        const formulas = Array.from(host.querySelectorAll(".katex-display annotation"), (node) =>
          node.textContent?.trim().replace(/\s+/g, " "),
        );
        expect.soft(formulas).toEqual(tail.endsWith("$$") ? ["x - ab", "Ab c", "q"] : ["x - ab", "Ab c"]);
        expect.soft(host.querySelector("li")?.textContent).toBe("B");
        const images = Array.from(host.querySelectorAll("img"), (img) => new URL(img.src, "https://example.test").searchParams.get("ref"));
        expect.soft(images).toEqual([String(text.indexOf("!["))]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a closed sum before a padded display and an image", async () => {
    await ensureChatKatex();
    const sum = "$$\na\n\n+ abc xy\n+ cde xy\n\n$$";
    const pair = sum + "\nor\n$$\n\nz\n$$\n\n![Chart](file:///work/chart.png)";
    const message = { threadId: "thread-1", messageId: "message-1" };
    vi.stubGlobal("IntersectionObserver", undefined);
    try {
      for (const text of [sum, pair, pair + "\n\nLater:\n$$\nq"]) {
        for (const streaming of [true, false]) {
          act(() => root.render(createElement(StreamingReplyContext, { value: streaming }, createElement(ChatMarkdown, { text, message }))));
          const formulas = Array.from(host.querySelectorAll(".katex-display annotation"), (node) =>
            node.textContent?.trim().replace(/\s+/g, " "),
          );
          expect.soft(formulas).toEqual(text === sum ? ["a + abc xy + cde xy"] : ["a + abc xy + cde xy", "z"]);
          expect.soft(host.querySelector("li")).toBeNull();
          if (text !== sum && !streaming) {
            const url = host.querySelector("img")?.getAttribute("src") ?? "";
            expect.soft(new URL(url, "https://example.test").searchParams.get("ref")).toBe(String(text.indexOf("![")));
          }
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["a", "\\frac{a}{b}"])("keeps the products in a single closed display starting with %s", async (start) => {
    await ensureChatKatex();
    const text = "$$\n" + start + "\n\n+ ab xy\n+ cd xy\n\n$$";
    draw(text, true);
    expect(host.querySelector(".katex-display annotation")?.textContent?.trim().replace(/\s+/g, " ")).toBe(start + " + ab xy + cd xy");
    expect(host.querySelector("li")).toBeNull();
    whole(text);
  });

  it.each(["z", "ab xy"])("keeps paired displays and their list when a third starts after %s", async (last) => {
    await ensureChatKatex();
    const closed = "$$\nx^2\n\n- total\n\n$$\nA\n\n+ 1\n$$\n" + last + "\n$$";
    for (const tail of ["", "\n\n$$", "\n\n$$\na", "\n\n$$\na\n$$\n\n$$"]) {
      const text = closed + tail;
      draw(text, true);
      const math = host.querySelectorAll(".katex-display annotation");
      expect(Array.from(math, (node) => node.textContent?.trim().replace(/\s+/g, " "))).toEqual(
        tail.includes("a\n$$") ? ["x^2 - total", last, "a"] : ["x^2 - total", last],
      );
      expect(host.querySelector("li")?.textContent).toBe("1");
      whole(text);
    }
  });



  it("keeps a list before an uppercase variable and its sum", async () => {
    await ensureChatKatex();
    const text = "$$\nx^2\n\n- item\n\n$$\nZ\n\n+ 1\n+ 2\n$$";
    draw(text, true);
    expect(host.querySelector("li")?.textContent).toBe("item");
    expect(host.querySelector(".katex-display annotation")?.textContent?.trim().replace(/\s+/g, " ")).toBe("Z + 1 + 2");
    whole(text);
  });

  it.each([
    ["\n", "z"],
    ["\r\n", "z"],
    ["\n", "ab"],
    ["\r\n", "ab"],
    ["\n", "x+1"],
    ["\n", "x+1", "```diff\n+ earlier change\n```\n\n"],
    ["\r\n", "\\frac{1}{2}"],
  ])("keeps the visible list across a split blank line with %j before %s (%#)", async (eol, formula, intro = "") => {
    await ensureChatKatex();
    const list = intro + ["$$", "x", "", "- first item", "- second item"].join(eol);
    const gap = eol + eol;
    const display = ["$$", formula, "$$"].join(eol);
    const items = () => Array.from(host.querySelectorAll("li"), (node) => node.textContent);
    const expected = ["first item", "second item"];
    for (let cut = 0; cut <= gap.length; cut++) {
      draw(list + gap.slice(0, cut), true);
      expect(items()).toEqual(expected);
      for (let i = 1; i <= display.length; i++) {
        draw(list + gap + display.slice(0, i), true);
        expect.soft(items(), `cut ${cut}, display length ${i}`).toEqual(expected);
      }
      expect(host.querySelector(".katex-display annotation")?.textContent?.trim()).toBe(formula);
      whole(list + gap + display);
    }
  });

  it.each([
    "- [Read notes](https://example.com)\n- **Check totals**",
    "- A\n- [Read notes](https://example.com)",
  ])("keeps the link in %s while a nested display arrives after an orphan fence", async (list) => {
    await ensureChatKatex();
    const prefix = "$$\nx\n\n" + list + "\n\n";
    const formula = "\\frac{1}{\\sqrt{2}}";
    const block = "$$\n" + formula + "\n$$";
    for (const suffix of ["", "$$", "$$\n" + formula, block]) {
      draw(prefix + suffix, true);
      expect(host.querySelector("li a")?.textContent).toBe("Read notes");
      expect(host.querySelectorAll("li")).toHaveLength(2);
      expect(host.querySelector(".katex-error")).toBeNull();
    }
    expect(host.querySelector(".katex-display annotation")?.textContent?.trim()).toBe(formula);
    whole(prefix + block);
  });

  it("keeps parsing block by block under an HTML line and after display math", () => {
    const prose = Array.from({ length: 60 }, (_, index) => `Paragraph ${index} with **bold** words that keep flowing along.\n\n`).join("");
    for (const text of [`<details>\n\n${prose}`, `$$x^2$$\n\n${prose}`, `Intro\n\n$$\na + b\n$$\n\n${prose}\\[\nc\n\\]\n\n${prose}`]) {
      clearChatMarkdownCache();
      parsed.length = 0;
      preParsed.length = 0;
      const work = stream(text, 13);
      expect(work.parsed, text.slice(0, 12)).toBeLessThan(text.length * 5);
      expect(work.longest, text.slice(0, 12)).toBeLessThan(120);
      whole(text);
    }
  });

  it("normalizes text without math delimiters without parsing it, to the same result", () => {
    const plain = [
      "Plain **bold** and `code` with [a link](https://example.com) and ![an image](a.png).",
      "- one\n- two (with parens) [and brackets]\n\n```sh\nls\n```\n\n| a | b |\n|---|---|\n",
      "Backslashes \\\\ and \\* and a\\b, 100% and #1.",
      "",
    ];
    for (const text of plain) {
      expect(normalizeMathDelimiters(text), text).toBe(text);
      expect(preParsed, text).toEqual([]);
      // With an image map the text is always parsed: the full normalization gives the same text back.
      expect(normalizeMathDelimiters(text, new Map()), text).toBe(text);
      expect(preParsed.splice(0), text).toEqual([text]);
    }
    for (const text of ["Costs $5.", "Inline \\(x\\).", "Display \\[x\\].", "a\u0000b"]) {
      normalizeMathDelimiters(text);
      expect(preParsed.splice(0), text).toEqual([text]);
    }
  });
});
