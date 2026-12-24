// A rule whose last part is any element after a sibling (`* + *`, `x ~ :not(.y)`) has no class, attribute or tag the
// browser can key it on, so it marks every parent as styling its children by their siblings. Then putting one child in
// front of others restyles the parent's whole subtree: in a long chat each step of older rows restyled the whole
// transcript (about 12,000 elements, 16-20 ms a step). Such rules end in a keyed part, or use :nth-child(… of …) or
// :first-child, which the browser invalidates per child.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const files = execFileSync("git", ["ls-files", "src/*.css", "src/**/*.css", "src/**/*.tsx"], { cwd: ROOT, encoding: "utf8" })
  .split("\n").filter((file) => file && !/\.test\.|preview/.test(file));

/** A selector with a sibling combinator whose last compound has no class, id, attribute or tag to key it on. */
export function unkeyedSiblingRule(selector: string): boolean {
  let flat = selector.trim().replace(/\\./g, "_");
  while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, "");
  if (!/[~+]/.test(flat)) return false;
  const last = flat.split(/\s*[>~+\s]\s*/).filter(Boolean).at(-1) ?? "";
  return !/^[a-zA-Z]|[.#[&]/.test(last);
}

describe("sibling selectors", () => {
  it("never end in an element they cannot key", () => {
    const found: string[] = [];
    for (const file of files) {
      const text = readFileSync(new URL(file, ROOT), "utf8");
      if (file.endsWith(".css")) {
        for (const block of text.replace(/\/\*[\s\S]*?\*\//g, "").split("}")) {
          const selector = block.split("{").slice(-2, -1)[0]?.trim() ?? "";
          for (const part of selector.split(/,(?![^(]*\))/)) if (unkeyedSiblingRule(part)) found.push(`${file}: ${part.trim()}`);
        }
      } else {
        // Tailwind arbitrary variants in class names: [&>*+*]:…, [&~*]:…
        for (const match of text.matchAll(/\[(&[^\]\s"']*)\]:/g)) if (unkeyedSiblingRule(match[1]!.replaceAll("_", " "))) found.push(`${file}: ${match[0]}`);
      }
    }
    expect(found).toEqual([]);
  });

  it("would catch the rules that restyled the transcript", () => {
    for (const rule of ["[data-chat-bubble=\"simple\"] .chat-md > * + *", "[data-settings-rows] > :not([hidden]) ~ :not([hidden], .contents)",
      "[data-settings-rows] > :not([hidden]) ~ .contents > :first-child", ".a ~ *", "&>*+*"]) {
      expect(unkeyedSiblingRule(rule), rule).toBe(true);
    }
    for (const rule of [".thread-tab + .thread-tab::before", "[data-settings-rows] > :nth-child(n + 2 of :where(:not([hidden]))):not(.contents)",
      ".chat-md > * + .md-heading", ".peer-checked\\:bg-accent:is(:where(.peer):checked ~ *)", "&>:where(:not(:first-child))", ".w-\\[calc\\(100\\%\\+1rem\\)\\]"]) {
      expect(unkeyedSiblingRule(rule), rule).toBe(false);
    }
  });
});
