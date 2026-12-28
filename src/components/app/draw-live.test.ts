// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { drawMessage, type DrawRequest } from "../../../shared/app-frame/draw";

const board = (name: string, inner: string) => `<section data-artboard="${name}">${inner}</section>`;
const say = (params: Omit<DrawRequest, "by">) => window.dispatchEvent(new MessageEvent("message", { data: drawMessage({ ...params, by: "Pepper" }), source: window }));
const drawn = () => document.body.innerHTML.replaceAll(' data-mausbot-drawn=""', "");
const names = () => Array.from(document.querySelectorAll("[data-artboard]"), (each) => each.getAttribute("data-artboard"));
const styles = () => Array.from(document.head.querySelectorAll("style"), (each) => each.textContent);

describe("drawing a page as it is written", () => {
  beforeAll(() => {
    window.matchMedia ??= (() => ({ matches: false })) as unknown as typeof window.matchMedia;
    new Function(readFileSync("src/components/app/draw-live.js", "utf8"))();
  });
  beforeEach(() => {
    say({ html: "", done: true });
    document.body.innerHTML = "";
  });

  it("keeps the elements already drawn as more arrives, and ends as the page was written", () => {
    const html = `<style>.a{color:red}</style><main>${board("One", '<h1 class="a">Hello there</h1><p>Two</p>')}${board("Two", "<ul><li>x</li></ul>")}</main>`;
    let first: Element | null = null;
    for (let at = 10; at < html.length; at += 7) {
      say({ html: html.slice(0, at) });
      const now = document.querySelector("[data-artboard=One]");
      if (first) expect(now).toBe(first);
      first ??= now;
    }
    say({ html, done: true });
    expect(drawn()).toBe(html.slice(html.indexOf("<main>")));
    expect(styles()).toEqual([".a{color:red}"]);
  });

  it("holds a style back until it is whole, and never brings a script in", () => {
    say({ html: `<style>.a{color:red}.b{` });
    expect(styles()).toEqual([]);
    say({ html: `<style>.a{}</style>${board("One", "<b>x</b><script>window.__ran = true</script>")}<script>window.__ran = true</script>`, done: true });
    expect(styles()).toEqual([".a{}"]);
    expect(document.body.querySelector("script")).toBeNull();
    expect((window as unknown as { __ran?: boolean }).__ran).toBeUndefined();
  });

  it("changes a page in place: what is not written again yet stays until the end", () => {
    const was = `<main>${board("One", "<h1>Old</h1><p>Same</p>")}${board("Two", "<p>2</p>")}${board("Three", "<p>3</p>")}</main>`;
    say({ html: was, base: true });
    expect(document.querySelector("[data-mausbot-cursor][data-on]")).toBeNull();
    const two = document.querySelector("[data-artboard=Two]");
    say({ html: `<main>${board("One", "<h1>New</h1><p>Same</p>")}` });
    expect([names(), document.querySelector("h1")!.textContent]).toEqual([["One", "Two", "Three"], "New"]);
    say({ html: `<main>${board("One", "<h1>New</h1><p>Same</p>")}${board("Half", "<p>½</p>")}${board("Two", "<p>2</p>")}</main>`, done: true });
    expect(names()).toEqual(["One", "Half", "Two"]);
    expect(document.querySelector("[data-artboard=Two]")).toBe(two);
  });

  it("adds designs to their section, puts one with a known name in its place, and starts a new section after the rest", () => {
    say({ html: `<main><div data-section="A">${board("A1", "1")}</div><div data-section="B">${board("B1", "1")}</div></main>`, base: true });
    const more = `<div data-section="A">${board("A1", "one")}${board("A2", "2")}</div><div data-section="C">${board("C1", "1")}${board("C2", "2")}</div>`;
    for (let at = 20; at < more.length; at += 9) say({ html: more.slice(0, at), add: true });
    say({ html: more, add: true, done: true });
    expect(drawn()).toBe(`<main><div data-section="A">${board("A1", "one")}${board("A2", "2")}</div><div data-section="B">${board("B1", "1")}</div><div data-section="C">${board("C1", "1")}${board("C2", "2")}</div></main>`);
  });
});
