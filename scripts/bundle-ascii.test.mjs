import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, it } from "vitest";
import { asciiRegex, escapeRegexLiterals, makeBundlesAscii, nonAsciiExcerpt } from "./bundle-ascii.mjs";

const ASCII = /^\p{ASCII}*$/u;
const compile = (literal) => {
  const end = literal.lastIndexOf("/");
  return new RegExp(literal.slice(1, end), literal.slice(end + 1));
};
const result = (pattern, text) => {
  const match = pattern.exec(text);
  return match && { index: match.index, parts: [...match], groups: match.groups && { ...match.groups } };
};

let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-bundle-ascii-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.each([
  ["a character on its own", "/ · until —/", [" · until —"]],
  ["an emoji without a flag", "/^(?:> )?💭/", ["> 💭", "💭", "\ud83d"]],
  ["an emoji under u", "/^💭$/u", ["💭", "\ud83d"]],
  ["emoji in a class without a flag: its two halves", "/^[💭😀]$/", ["\ud83d", "\udcad", "\ude00", "💭"]],
  ["emoji in a class under u: whole characters", "/^[💭😀]$/u", ["💭", "😀", "\ud83d", "\udcad"]],
  ["an emoji range under u", "/^[😀-😎]$/u", ["😀", "😅", "😎", "😏", "\ud83d"]],
  ["an emoji sequence under v", String.raw`/^[\q{👩‍💻|é}--[é]]$/v`, ["👩‍💻", "é", "👩"]],
  ["a range with wide ends", "/^[Ѐ-ӿ一-鿿]+$/", ["код", "验证", "abc"]],
  ["a negated class", "/^[^·‒-―]$/u", ["·", "–", "a", "💭"]],
  ["ignored case", "/^[à-þ]ж$/iu", ["ÉЖ", "éж"]],
  ["named groups", String.raw`/(?<été>«)(?<𝒜>.)\k<été>/u`, ["«x«", "«x»"]],
  ["named groups without a flag", String.raw`/(?<été>«)(?<𝒜>.)\k<été>/`, ["«x«", "«x»"]],
  ["property classes", String.raw`/^[？\p{Script=Han}\P{L}]+$/u`, ["？字1", "a"]],
  ["escapes already there", String.raw`/^[\u2010-\u2015…\x60\/]\u{1f4ad}·$/u`, ["–💭·", "…💭·", "/💭·", "x💭·"]],
  ["half of a pair written as an escape", String.raw`/^\ud83d💭$/u`, ["\ud83d💭", "💭"]],
  ["a needless backslash", String.raw`/^\·[\–\💭]$/`, ["·–", "·\ud83d", "\\·–", "·\\"]],
  ["an escaped backslash", String.raw`/^\\·$/`, ["\\·", "·"]],
  ["a control escape that is not one", String.raw`/^\c·$/`, ["\\c·", "c·"]],
  ["a back-reference", "/^(“|«)x\\1–$/", ["“x“–", "«x“–"]],
])("keeps the meaning of %s", (_, literal, samples) => {
  const escaped = asciiRegex(literal);
  expect(escaped).toMatch(ASCII);
  const [before, after] = [literal, escaped].map(compile);
  expect(after.flags).toBe(before.flags);
  for (const sample of samples) expect(result(after, sample), sample).toEqual(result(before, sample));

  const rebuilt = new RegExp(`(?:${after.source})`, `${after.flags}g`);
  const original = new RegExp(`(?:${before.source})`, `${before.flags}g`);
  const mentioned = literal.match(/[\u{10000}-\u{10ffff}]/gu) ?? [];
  const everyUnit = Array.from({ length: 0x10000 }, (_, unit) => String.fromCharCode(unit));
  const differing = [...everyUnit, ...mentioned].filter((text) =>
    before.test(text) !== after.test(text) || text.replace(original, "") !== text.replace(rebuilt, ""));
  expect(differing).toEqual([]);
});

it("changes regular expressions and nothing that only looks like one", () => {
  const code = [
    "/* /—/ */ // /—/",
    "const text = '/—/', quotient = 4 / 2 /* — */ / 1;",
    "const template = `/—/ ${/—/.source} ${`/·/`}`;",
    "const tagged = String.raw`/—/ ${/·/g}`;",
    "export { text, quotient, template, tagged };",
  ].join("\n");
  expect(escapeRegexLiterals(code)).toBe(
    code.replace("${/—/.source}", "${/\\u2014/.source}").replace("${/·/g}", "${/\\u00b7/g}"));
});

it("leaves every shipped script ASCII, in subfolders too", async () => {
  mkdirSync(join(dir, "enterprise"));
  writeFileSync(join(dir, "entry.ts"), 'export const quote = /[“”]/gu; export const line = "naïve — 💭";');
  await build({ entryPoints: [join(dir, "entry.ts")], outfile: join(dir, "enterprise", "index.js"), bundle: true, format: "esm", logLevel: "silent" });
  writeFileSync(join(dir, "copied.mjs"), "export const name = /é/;");
  makeBundlesAscii(dir);
  const bundle = readFileSync(join(dir, "enterprise", "index.js"), "utf8");
  expect(bundle).toMatch(ASCII);
  expect(bundle).toContain(String.raw`/[\u201c\u201d]/gu`);
  expect(readFileSync(join(dir, "copied.mjs"), "utf8")).toBe(String.raw`export const name = /\u00e9/;`);
});

it("names every file that still holds other characters, with the text around them", () => {
  writeFileSync(join(dir, "raw.js"), "const marks = String.raw`[…]`;");
  writeFileSync(join(dir, "comment.mjs"), "// café\n");
  writeFileSync(join(dir, "fine.js"), "const mark = /…/;");
  const run = () => makeBundlesAscii(dir);
  expect(run).toThrow(/raw\.js: "const marks = String\.raw`\[…\]`;"/);
  expect(run).toThrow(/comment\.mjs: "\/\/ café\\n"/);
  expect(run).not.toThrow(/fine\.js/);
});

it("lets only the coded WebAssembly and the licence notice through", () => {
  expect(nonAsciiExcerpt("s = String.raw`dynEncode01§¸é`;\n/*! MIT License. Jimmy Wärting */")).toBeNull();
  expect(nonAsciiExcerpt("s = String.raw`dynEncode01§`; t = String.raw`§`;")).toContain("t = String.raw`§`");
});
