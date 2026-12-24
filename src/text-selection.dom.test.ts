// @vitest-environment happy-dom
// An unlayered `user-select: none` on the root beats Tailwind v4's `select-text` / `select-all` (in `@layer utilities`)
// and makes pairing codes, errors and tool output uncopyable, so only app chrome opts out, from inside `@layer base`.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

type Rule = { selector: string; body: string; layers: string[] };

/** Every style rule in a stylesheet, with the `@layer` blocks it sits in. Comments are dropped; braces nest. */
function rules(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === ";") start = i + 1;
    else if (ch === "{") {
      const prelude = text.slice(start, i).trim();
      const close = matching(text, i);
      const inner = text.slice(i + 1, close);
      if (prelude.startsWith("@")) {
        stack.push(prelude);
      } else {
        out.push({ selector: prelude, body: inner, layers: stack.filter((at) => at.startsWith("@layer")) });
        i = close;
      }
      start = i + 1;
    } else if (ch === "}") {
      stack.pop();
      start = i + 1;
    }
  }
  return out;
}

function matching(text: string, open: number) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  throw new Error("unbalanced braces");
}

const SHEETS = execFileSync("git", ["ls-files", "src/*.css", "src/**/*.css"], { encoding: "utf8" }).split("\n").filter(Boolean);
const HIERARCHY = rules(readFileSync("src/hierarchy.css", "utf8"));
const turnsOff = (rule: Rule) => /(^|[;\s])user-select:\s*none/.test(rule.body);
const turnsOn = (rule: Rule) => /(^|[;\s])user-select:\s*text/.test(rule.body);
const chrome = HIERARCHY.filter(turnsOff);
const back = HIERARCHY.filter(turnsOn);

describe("the selection contract", () => {
  it("keeps the chrome rule and its re-enable inside @layer base, at zero specificity", () => {
    expect(chrome).toHaveLength(1);
    expect(back).toHaveLength(1);
    for (const rule of [...chrome, ...back]) {
      expect(rule.layers).toEqual(["@layer base"]);
      expect(rule.selector.startsWith(":where(")).toBe(true);
      expect(rule.body).toMatch(/-webkit-user-select:/);
    }
  });

  it("names the app chrome: sidebar, chat and room headers, rails, frame bars, nav, tabs, menus, buttons, message actions and times", () => {
    for (const anchor of ['[data-look="sidebar"]', '[data-look="chat-header"]', "[data-roomhead-row]", '[data-look="rail"]', "[data-window-frame-bar]",
      "nav", '[role="tab"]', '[role="menuitem"]', '[role="option"]', "[data-message-actions]", "[data-message-time]", "button"]) {
      expect(chrome[0].selector, anchor).toContain(anchor);
    }
    for (const anchor of ["input", "textarea", "[contenteditable]", '[role="alert"]', "[data-citation-source]"]) {
      expect(back[0].selector, anchor).toContain(anchor);
    }
  });

  it("never turns selection off unlayered on the whole document", () => {
    const offenders = SHEETS.flatMap((sheet) => rules(readFileSync(sheet, "utf8"))
      .filter((rule) => turnsOff(rule) && rule.layers.length === 0)
      .filter((rule) => rule.selector.split(",").some((part) => /(^|\s|>)(:root|html|body|\*|#root)(\s|$|>|:not|::?[a-z])/.test(part.trim())))
      .map((rule) => `${sheet}: ${rule.selector}`));
    expect(offenders).toEqual([]);
  });

  it("leaves no unlayered selection rule on the sidebar rows (the layered block owns them now)", () => {
    const styles = rules(readFileSync("src/styles.css", "utf8"));
    expect(styles.filter((rule) => /user-select/.test(rule.body) && /data-sidebar-(bot|thread)-row/.test(rule.selector))).toEqual([]);
  });
});

describe("what a drag can pick up", () => {
  // The cascade inside layers is beyond the test DOM, so this walks it by hand: the nearest element that one of the two
  // rules matches decides, and a Tailwind utility on the element itself beats both (it lives in a later layer).
  // happy-dom 21 cannot read a complex selector inside :where() or :not(), so each listed selector is matched on its own
  // and a trailing `:not(complex)` is checked separately.
  function parts(selector: string) {
    const list = selector.replace(/^:where\(([\s\S]*)\)$/, "$1");
    const out: string[] = [];
    let depth = 0, from = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i] === "(") depth++;
      else if (list[i] === ")") depth--;
      else if (list[i] === "," && depth === 0) { out.push(list.slice(from, i)); from = i + 1; }
    }
    return [...out, list.slice(from)].map((part) => part.replace(/\s+/g, " ").trim());
  }
  function matchesAny(element: Element, selector: string) {
    return parts(selector).some((part) => {
      const not = /^(.*):not\(([^()]* [^()]*)\)$/.exec(part);
      return not ? element.matches(not[1]) && !element.matches(not[2]) : element.matches(part);
    });
  }
  function selectable(element: Element) {
    for (let at: Element | null = element; at; at = at.parentElement) {
      if (at.classList.contains("select-all") || at.classList.contains("select-text")) return true;
      if (at.classList.contains("select-none")) return false;
      if (matchesAny(at, back[0].selector)) return true;
      if (matchesAny(at, chrome[0].selector)) return false;
    }
    return true;
  }

  document.body.innerHTML = `
    <div data-look="app">
      <aside data-look="sidebar">
        <div data-sidebar-bot-row><span id="bot-name">Ada</span></div>
        <input id="sidebar-search" />
        <p role="alert" id="sidebar-error">Couldn't reorder</p>
      </aside>
      <main data-look="chat">
        <div data-look="chat-header"><span id="chat-title">Weekly plan</span><div role="tablist"><button role="tab" id="tab">Chat</button></div></div>
        <div data-message-row>
          <div data-citation-source="m1"><p id="reply">See <button id="path" type="button">notes/plan.md</button> and the list.</p></div>
          <div data-message-actions><button id="copy" type="button">Copy</button></div>
          <span id="time" class="select-none">10:42</span>
        </div>
        <div data-reply-blocks data-citation-source="m2"><div id="tabled">A table</div><div data-message-actions><button id="tray" type="button">Copy</button></div></div>
        <pre id="tool-output">npm test</pre>
        <p role="alert" id="chat-error">Engine stopped</p>
        <div data-look="composer"><textarea id="composer"></textarea><button id="send" type="button">Send</button></div>
      </main>
      <div role="dialog" data-look="settings">
        <nav><button id="settings-nav" type="button">General</button></nav>
        <header data-settings-header><h2 id="settings-title">General</h2><p id="settings-description">How the app looks.</p></header>
        <span id="settings-value">/Users/me/Bots</span>
        <code id="pair-code" class="select-all">ABCD-1234</code>
        <button id="code-button" type="button"><span id="code-in-button" class="select-all">WXYZ-5678</span></button>
      </div>
      <div role="menu"><div role="menuitem" id="menu-item">Rename</div><span id="menu-path" class="select-text">/tmp/file</span></div>
    </div>`;
  const byId = (id: string) => document.getElementById(id)!;

  it("keeps message text, codes, values, errors, tool output and fields copyable", () => {
    for (const id of ["reply", "path", "tabled", "tool-output", "chat-error", "sidebar-error", "sidebar-search", "composer",
      "settings-description", "settings-value", "pair-code", "code-in-button", "menu-path"]) {
      expect(selectable(byId(id)), id).toBe(true);
    }
  });

  it("keeps the sidebar, header, tabs, buttons, menus, settings list, message actions and times out of a drag", () => {
    for (const id of ["bot-name", "chat-title", "tab", "copy", "tray", "time", "send", "settings-nav", "settings-title", "menu-item"]) {
      expect(selectable(byId(id)), id).toBe(false);
    }
  });
});
