/** The tallest a page's frame grows in the reply; a taller page scrolls inside it. */
export const PAGE_IN_REPLY_MAX_HEIGHT = 20_000;

// What a page in the reply may not do. Its frame grows to the page's height, so a height that follows the frame
// (100vh, 50dvh, 1vmax) makes it grow again and again; the page is refused instead of shown.

/** A number with a unit that follows the frame's height: vh, vb, vmax, with the s, l and d (small, large, dynamic)
 * forms. Not part of a longer word, number or name (`#a100vh`, `x-100vh`, `100vhx`). */
const FOLLOWS_FRAME = /(?<![\w.#\\-])[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])/i;

/** The CSS a page carries: its style sheets and its style attributes, wherever they are written, a script's strings
 * included (a page that builds its markup from a script). Comments in the HTML are not the page's. */
function* stylesOf(html: string): Generator<string> {
  const page = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  for (const sheet of page.matchAll(/<style\b[^>]*>([\s\S]*?)(?:<\/style\s*>|$)/gi)) yield sheet[1] ?? "";
  for (const attribute of page.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi)) {
    yield attribute[1] ?? attribute[2] ?? attribute[3] ?? "";
  }
}

/** CSS without what holds no length: comments, quoted strings (`content: "100vh"`) and unquoted urls. */
function lengthsOf(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ")
    .replace(/"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)/g, " ")
    .replace(/url\([^)]*\)?/gi, " ");
}

/** The first length in the page's CSS that follows the frame's height, or undefined when it has none. */
export function viewportHeightUnit(html: string): string | undefined {
  for (const css of stylesOf(html)) {
    const found = FOLLOWS_FRAME.exec(lengthsOf(css))?.[0];
    if (found !== undefined) return found;
  }
  return undefined;
}

export function viewportHeightRefusal(found: string): string {
  return `The page uses a viewport height unit (${found}). In the reply the frame grows to fit the page, so a size that follows the frame makes it grow again and again. Let content set the height, or use fixed pixel heights.`;
}
