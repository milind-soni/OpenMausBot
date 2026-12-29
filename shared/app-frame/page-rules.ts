/** The height a page in the reply loads at, unseen, until its frame says its own; one drawn to its window keeps it. */
export const PAGE_IN_REPLY_START_HEIGHT = 160;
/** The tallest a page's frame grows in the reply; a taller page scrolls inside it. */
export const PAGE_IN_REPLY_MAX_HEIGHT = 20_000;

// What a page in the reply may not do. Its frame grows to the page's height, so a height that follows the frame
// (100vh, 50dvh, 1vmax) makes it grow again and again; the page is refused instead of shown.

/** A number with a unit that follows the frame's height: vh, vb, vmax, with the s, l and d (small, large, dynamic)
 * forms. Not part of a longer word, number or name (`#a100vh`, `x-100vh`, `100vhx`). */
const FOLLOWS_FRAME = /(?<![\w.#\\-])[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])/i;

// The page is read once from start to end, never back, so a broken or hostile one cannot hold the server up.

/** The start of a comment, or of a tag with its name. */
const TAG = /<(?:!--|([a-z][^\s/>]*))/gi;
/** The end of a tag, or its next attribute: a name, then a value in double quotes, in single quotes or bare. A quote
 * that is never closed runs to the end of the page, as in a browser. */
const TAG_PART = /[\s/]*(?:(>)|([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"?|'([^']*)'?|([^\s>"'][^\s>]*))?)?)/y;
/** Elements whose content is text to the browser, up to their own end tag. */
const TEXT_ONLY = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);

/** An attribute's value as the browser reads it, characters written as a number reference included. */
function decoded(value: string): string {
  return value.replace(/&#(?:x([\da-f]{1,6})|(\d{1,7}));?/gi, (whole, hex: string | undefined, decimal: string | undefined) => {
    const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The CSS a script's strings may write into the page. A script is no markup, so it counts wherever it stands. */
function* stylesInScript(script: string): Generator<string> {
  for (const sheet of script.matchAll(/<style(?=[\s/>])[^<>]*>([\s\S]*?)(?:<\/style|$)/gi)) yield sheet[1] ?? "";
  for (const attribute of script.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi)) {
    yield attribute[1] ?? attribute[2] ?? attribute[3] ?? "";
  }
}

/** The CSS a page carries: its style sheets, its elements' style attributes, and those its scripts write. What the page
 * only shows as text, or keeps in another attribute, is not its CSS. */
function* stylesOf(html: string): Generator<string> {
  let at = 0;
  const next = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const found = pattern.exec(html);
    if (found) at = pattern.lastIndex;
    return found;
  };
  for (let tag = next(TAG); tag; tag = next(TAG)) {
    const name = tag[1]?.toLowerCase();
    if (name === undefined) {
      const end = html.indexOf("-->", at - 2);
      if (end < 0) return;
      at = end + 3;
      continue;
    }
    for (let part = next(TAG_PART); part && !part[1]; part = next(TAG_PART)) {
      if (part[2]?.toLowerCase() === "style") yield decoded(part[3] ?? part[4] ?? part[5] ?? "");
    }
    if (!TEXT_ONLY.has(name)) continue;
    const from = at;
    const end = next(new RegExp(`</${name}(?=[\\s/>])`, "gi"));
    const content = html.slice(from, end?.index);
    if (name === "style") yield content;
    else if (name === "script") yield* stylesInScript(content);
    if (!end) return;
  }
}

/** A line's end, as CSS reads it: always one character. */
const LINE_END = /\r\n?|\f/g;
/** An escaped character; one written as a number takes the space or line end after it along. */
const ESCAPE = String.raw`\\(?:[\da-f]{1,6}\s?|[\s\S])`;
/** What holds no length in CSS: comments, quoted strings (`content: "100vh"`; one never closed ends with its line) and
 * unquoted urls. Found in one pass, so a comment's marks inside a string or a url hide nothing after it. */
const NO_LENGTH = new RegExp(
  String.raw`/\*[\s\S]*?(?:\*/|$)|"(?:[^"\\\n]+|${ESCAPE})*"?|'(?:[^'\\\n]+|${ESCAPE})*'?|url\((?!\s*["'])(?:[^)\\]+|${ESCAPE})*\)?`, "gi");

/** The first length in the page's CSS that follows the frame's height, or undefined when it has none. */
export function viewportHeightUnit(html: string): string | undefined {
  for (const css of stylesOf(html)) {
    const found = FOLLOWS_FRAME.exec(css.replace(LINE_END, "\n").replace(NO_LENGTH, " "))?.[0];
    if (found !== undefined) return found;
  }
  return undefined;
}

export function viewportHeightRefusal(found: string): string {
  return `The page uses a viewport height unit (${found}). In the reply the frame grows to fit the page, so a size that follows the frame makes it grow again and again. Let content set the height, or use fixed pixel heights.`;
}
