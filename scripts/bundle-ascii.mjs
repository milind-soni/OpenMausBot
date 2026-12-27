import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseAst } from "vite";

const NON_ASCII = /\P{ASCII}/u;

const VERBATIM = [
  // yEnc-coded WebAssembly in opus-ml and ogg-opus-decoder: String.raw would not turn an escape back into its byte.
  /String\.raw`dynEncode[^`]*`/g,
  // A licence notice inside undici.
  /Jimmy W\u00e4rting/g,
];

const unicodeEscapes = (char) => char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

/** The same regular expression in ASCII. One escape per UTF-16 unit means what the character meant with or without the u or v flag. */
export function asciiRegex(literal) {
  return literal.replace(/\\([^])|\P{ASCII}/gu, (token, afterBackslash) => {
    const char = afterBackslash ?? token;
    return NON_ASCII.test(char) ? unicodeEscapes(char) : token;
  });
}

function regexSpans(code) {
  const spans = [];
  const pending = [parseAst(code)];
  while (pending.length) {
    const node = pending.pop();
    if (node === null || typeof node !== "object") continue;
    if (node.type === "Literal" && node.regex) spans.push([node.start, node.end]);
    else for (const child of Object.values(node)) pending.push(child);
  }
  return spans.sort((a, b) => a[0] - b[0]);
}

export function escapeRegexLiterals(code) {
  let out = "";
  let at = 0;
  for (const [start, end] of regexSpans(code)) {
    out += code.slice(at, start) + asciiRegex(code.slice(start, end));
    at = end;
  }
  return out + code.slice(at);
}

/** The text around the first character that keeps a file from being ASCII, or null. */
export function nonAsciiExcerpt(code) {
  const text = VERBATIM.reduce((rest, kept) => rest.replace(kept, ""), code);
  const at = text.search(NON_ASCII);
  return at < 0 ? null : text.slice(Math.max(0, at - 60), at + 60);
}

/**
 * Node's ES module loader keeps the source of an all-ASCII file at one byte per character and of any other file at two,
 * for as long as the process runs (Node 24.18, Node 26.7 and Electron 43.8). esbuild escapes strings but not regular expressions.
 */
export function makeBundlesAscii(dir) {
  const problems = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.m?js$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const code = readFileSync(path, "utf8");
    if (nonAsciiExcerpt(code) === null) continue;
    const ascii = escapeRegexLiterals(code);
    const excerpt = nonAsciiExcerpt(ascii);
    if (excerpt !== null) problems.push(`${relative(dir, path)}: ${JSON.stringify(excerpt)}`);
    else writeFileSync(path, ascii);
  }
  if (problems.length) {
    throw new Error(`Non-ASCII text doubles what a bundle costs in memory. Write it with \\u escapes in the source:\n${problems.join("\n")}`);
  }
}
