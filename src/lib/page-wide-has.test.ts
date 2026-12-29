import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const files = execFileSync("git", ["ls-files", "src/*.css", "src/**/*.css", "src/**/*.tsx"], { cwd: ROOT, encoding: "utf8" })
  .split("\n").filter((file) => file && !/\.test\.|preview/.test(file));

const QUALIFIERS = String.raw`(?:\.[\w-]+|#[\w-]+|\[[^\]]*\]|:(?!has\()[\w-]+(?:\([^)]*\))?)*`;
const START = String.raw`(?:^|[\s,{}>+~([])`;
const PAGE = new RegExp(String.raw`${START}(?::root|html|body)${QUALIFIERS}:has\(`, "gm");
const CHILD = String.raw`\s*>\s*(?:[^\s,()>+~]|\([^\s()]*\))+\s*`;
/** What holds a whole transcript. Blink evaluates `:has(descendant)` again on every change below its subject and can restyle
 * all of it; `:has(> child)` looks no further than the subject's own children, so only that is fine here. */
const TRANSCRIPT = new RegExp(String.raw`(?:${START}main|\[data-glass-frame\]|\[data-look="?chat"?\]|\[role="?log"?\]|\.glass-scroller(?:-content)?(?![\w-]))${QUALIFIERS}:has\((?!${CHILD}(?:,${CHILD})*\))`, "gm");

/** Each `:has(` hung on the root, html, body or an element that holds the transcript, whatever classes, ids, attributes or
 * pseudo-classes qualify it. */
const pageWideHas = (source: string) => {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...text.match(PAGE) ?? [], ...text.match(TRANSCRIPT) ?? []];
};

// A `:has()` on the root, html, body or the chat is checked again on every node added anywhere below it, and it
// restyles everything below it: with several replies streaming that is a full restyle many times a second.
it.each(files)("%s hangs no :has() on the page or on the chat", (file) => {
  expect(pageWideHas(readFileSync(new URL(file, ROOT), "utf8"))).toEqual([]);
});

describe("the page-wide :has() check", () => {
  it.each([
    ":root:has(.streaming) { color: red }",
    ":root.compact:has([data-chathead-tabs]) { color: red }",
    "body.compact:has(.streaming) { color: red }",
    "html#app[data-theme]:not(.x):has(.y) { color: red }",
    "a, body:has(.y) { color: red }",
    "max-md:[body:has([data-notice=cli-login])_&]:hidden",
    "[data-glass-frame]:has([data-chathead-faded]) .glass-scroller[data-top-fade] { color: red }",
    ':is(.pill:hover, main:has([role="log"] [data-mid]:hover) .pill) .label { color: red }',
    '[role="log"][data-busy]:has(.y) .z { color: red }',
    '[data-glass-frame][data-x="1"]:hover:has(.a) p { color: red }',
    ".side[data-glass-frame]:has(.a) { color: red }",
    "[data-glass-frame]:has(> .a, .b) { color: red }",
    "[data-glass-frame]:has(> .a > .b) { color: red }",
    "[data-glass-frame]:has(> .a, > .b .c) { color: red }",
    ".glass-scroller:has(> .glass-scroller-content .streaming) { color: red }",
    ".glass-scroller-content:has(.a) { color: red }",
  ])("catches %s", (rule) => expect(pageWideHas(rule)).toHaveLength(1));

  it.each([
    ".chat:has(.streaming) { color: red }",
    ":root .chat:has(.streaming) { color: red }",
    "body .composer.compact:has(textarea) { color: red }",
    ".tbody:has(.row) { color: red }",
    '[data-glass-frame]:has(> [data-glass-bar="bottom"]) { color: red }',
    "main .composer:has(textarea) { color: red }",
    "[data-glass-frame]:has(> .a:not(.b), > .c) { color: red }",
    "[data-glass-frame][data-chathead-faded] .glass-scroller { color: red }",
    ".chat-md ul:has(li) { color: red }",
  ])("lets %s through", (rule) => expect(pageWideHas(rule)).toEqual([]));
});
