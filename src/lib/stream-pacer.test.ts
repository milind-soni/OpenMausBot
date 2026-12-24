import { describe, expect, it } from "vitest";
import { nextPacedLength, wordBoundary } from "./stream-pacer";

const drain = (text: string, dt = 16) => {
  const goal = wordBoundary(text, false);
  const cuts: number[] = [];
  for (let shown = 0; shown < goal && cuts.length < 500;) cuts.push((shown = nextPacedLength(shown, text, goal, dt)));
  return cuts;
};

describe("nextPacedLength", () => {
  it("drains a burst over frames, stopping only just after a space", () => {
    const text = "Here is a smooth streaming sentence with several words arriving in one chunk. ".repeat(4);
    const cuts = drain(text);
    expect(cuts.length).toBeGreaterThan(1);
    expect(cuts.at(-1)).toBe(text.length);
    for (const cut of cuts) expect(text[cut - 1]).toMatch(/[ \n]/);
  });

  it("closes a large burst in a handful of frames", () => {
    const cuts = drain("word ".repeat(400));
    expect(cuts.length).toBeLessThan(35);
  });

  it("shows everything up to the goal when no space lies ahead", () => {
    const text = `See [the docs](https://example.com/${"a".repeat(200)}) `;
    expect(nextPacedLength(4, text, text.length, 16)).toBe(text.length);
  });

  it("never cuts before a mark or joiner that belongs to the character before it", () => {
    const text = `ab ́cd ${"x".repeat(40)} `;
    const cut = nextPacedLength(0, text, text.length, 4);
    expect(cut === text.length || !/^[́‍]/.test(text.slice(cut))).toBe(true);
  });

  it("stays put when already caught up", () => {
    expect(nextPacedLength(10, "hello test ", 10, 16)).toBe(10);
  });
});

describe("wordBoundary", () => {
  it("cuts just after the last space or line break while streaming, and nowhere once done", () => {
    expect(wordBoundary("one two thr", false)).toBe(8);
    expect(wordBoundary("one\ntwo", false)).toBe(4);
    expect(wordBoundary("unbroken", false)).toBe(0);
    expect(wordBoundary("one two thr", true)).toBe(11);
  });
});

/** The visible text at each step a stream of deltas would give: the prefix cut at `wordBoundary`. */
const cutsFor = (full: string) =>
  Array.from({ length: full.length }, (_, end) => wordBoundary(full.slice(0, end + 1), false));

const CJK_BEFORE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF01-\uFF60]/u;
/** Where a prefix's whitespace fallback would cut: just after its last space or line break. */
const fallback = (prefix: string) => Math.max(prefix.lastIndexOf(" "), prefix.lastIndexOf("\n")) + 1;

describe("CJK streaming", () => {
  it("reveals a space-free Chinese paragraph a little at a time instead of waiting for a newline", () => {
    const text = "这是一段没有空格的中文段落，它应当随着流式输出逐步显示，而不是等到换行才整段出现。".repeat(2);
    expect(wordBoundary(text, false)).toBeGreaterThan(0);
    const cuts = drain(text);
    expect(cuts.length).toBeGreaterThan(1);
    expect(cuts.at(-1)).toBe(text.length);
    for (const cut of cuts) expect(/[ \n]/.test(text[cut - 1]!) || CJK_BEFORE.test(text.slice(cut - 1, cut))).toBe(true);
  });

  it("reveals Japanese kana the same way, and shows everything once done", () => {
    const text = "これはスペースのない日本語の段落です、句読点も含みます。";
    expect(wordBoundary(text, false)).toBeGreaterThan(0);
    expect(wordBoundary(text, true)).toBe(text.length);
    let previous = 0;
    for (const [index, cut] of cutsFor(text).entries()) {
      const prefix = text.slice(0, index + 1);
      // Each prefix reveals a growing cut that never recedes and never lands mid-token: either its whitespace fallback
      // or just after a safe CJK character at or after it.
      expect(cut, `prefix ${index + 1}`).toBeGreaterThanOrEqual(fallback(prefix));
      expect(cut === 0 || cut === fallback(prefix) || CJK_BEFORE.test(text.slice(cut - 1, cut)), `prefix ${index + 1}`).toBe(true);
      expect(cut).toBeGreaterThanOrEqual(previous);
      previous = cut;
    }
  });

  it("never cuts just before a mark or joiner that belongs to the CJK character before it", () => {
    const text = "中文中文́更多的字 ";
    for (const cut of drain(text)) expect(!/^[́‍]/.test(text.slice(cut))).toBe(true);
  });

  it("holds an ASCII secret token back whole: no prefix of it shows before its trailing space arrives", () => {
    const token = "sk-abc...6789";
    const text = `密钥是${token} 请妥善保管。`;
    const space = text.indexOf(" ");
    for (let end = 1; end <= space; end += 1) {
      const shown = text.slice(0, wordBoundary(text.slice(0, end), false));
      for (let keep = 1; keep <= token.length; keep += 1) expect(shown.endsWith(token.slice(0, keep)), `prefix ${end}`).toBe(false);
    }
    expect(wordBoundary(text, false)).toBe(text.length);
  });

  it("never reveals a URL userinfo password before its @ arrives, even mid-paragraph", () => {
    const text = "地址是https://user:sup3rs3cret123@host.example.com/path 后面的说明。";
    const at = text.indexOf("@");
    for (let end = 1; end <= at; end += 1) {
      expect(text.slice(0, wordBoundary(text.slice(0, end), false)), `prefix ${end}`).not.toContain("sup3r");
    }
    expect(wordBoundary(text, false)).toBeGreaterThan(at);
  });

  it("cuts CJK text after the authority of a URL with no userinfo: a port colon is not a password separator", () => {
    const text = "地址是https://example.com:443/中文路径后的说明。";
    const path = text.indexOf("/", text.indexOf("://") + 3);
    expect(wordBoundary(text, false)).toBeGreaterThan(path);
    // An authority that still carries a colon without an @ may hide a password: nothing inside it is cut, but the
    // whitespace that ends it reopens the flow.
    const pending = "地址是https://host.example.com:443 和更多";
    expect(wordBoundary(pending, false)).toBe(pending.length);
  });

  it("keeps the text before a protected span visible when a later update opens one", () => {
    const text = "前文后面https://user:密码后面的说明。";
    expect(wordBoundary(text, false)).toBe(4); // just after 面, the last safe cut before the URL's userinfo
    const pem = `前文后面-----BEGIN PRIVATE KEY-----\nMIIE更`;
    expect(wordBoundary(pem, false)).toBe(fallback(pem)); // the newline fallback, not 0: 前文后面 stays visible
    expect(wordBoundary(pem, false)).toBeGreaterThan(0);
  });

  it("sees supplementary-plane Han and combining marks as complete code points", () => {
    expect(wordBoundary("中文𠀀更多", false)).toBe(6);
    expect(wordBoundary("中文𠀀abc", false)).toBe(4);
    expect(wordBoundary("中文\u{1D165}", false)).toBe(1);
    const text = "中文𠀀后面 \n説明\u{1D165}続く ";
    for (const cut of drain(text)) expect(!/^(?:\u{0301}|\u{200D}|\u{1D165})/u.test(text.slice(cut))).toBe(true);
  });

  it("never reveals inside an unclosed private-key block, falling back to its line breaks", () => {
    const B = "-----", begin = `${B}BEGIN PRIVATE KEY${B}`, end = `${B}END PRIVATE KEY${B}`;
    const text = `私钥如下${begin}\nMIIEvgIBADANBgkqhki更\n`;
    const firstBreak = text.indexOf("\n") + 1;
    for (let at = 1; at <= text.length; at += 1) {
      const prefix = text.slice(0, at);
      // While the block is open, a cut never advances beyond the prefix's own whitespace fallback — except for safe
      // cuts before the block — so it never lands just after 更 inside the key body.
      const bodyStart = prefix.indexOf(begin) + begin.length;
      expect(wordBoundary(prefix, false), `prefix ${at}`).toBeLessThanOrEqual(Math.max(fallback(prefix), prefix.includes(begin) ? bodyStart : prefix.length));
    }
    expect(wordBoundary(text.slice(0, text.indexOf("更") + 1), false)).toBe(firstBreak);
    const closed = `${text.replace("更", "")}${end}\n之后的中文正常流出。`;
    expect(wordBoundary(closed, false)).toBeGreaterThan(closed.indexOf(end));
    // A bare `-----END` does not close the block the way the redactor's complete terminator does.
    const bare = `${text.replace("更", "")}-----END说明，块仍未闭合。`;
    expect(wordBoundary(bare, false)).toBeLessThanOrEqual(bare.indexOf("-----END说明"));
  });
});
