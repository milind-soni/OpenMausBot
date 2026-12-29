import { describe, expect, it } from "vitest";
import { viewportHeightUnit } from "./page-rules";

describe("a length that follows the frame's height", () => {
  it.each([
    ["a style sheet", "<style>.wrap{min-height:100vh}</style><div class=wrap>Hi</div>", "100vh"],
    ["a style attribute, however it is written", "<DIV title='a > b' STYLE = 'height: 50DVH'>Map</DIV>", "50DVH"],
    ["a value without quotes", "<div style=height:.5vmax>Map</div>", ".5vmax"],
    ["a value with numbered characters", "<div style=\"height:calc(100&#118;h + 40px)\">Map</div>", "100vh"],
    ["markup a script writes, after a comparison", "<script>if (a<b) el.innerHTML = '<div style=\"height:100vh\">Map</div>'</script>", "100vh"],
    ["a sheet a script writes", "<script>head.innerHTML += `<style>.a{height:100svh}</` + `style>`</script>", "100svh"],
    ["a rule after a string that holds a comment's start", "<style>p::before{content:\"/*\"} div{height:calc(100vh + 40px)}</style>", "100vh"],
    ["a rule after a url that holds one", "<style>p{background:url(img/*.png)} div{height:100dvh}</style>", "100dvh"],
    ["a rule after a string that ends with its line", "<style>p::before{content:\"open\n} div{height:100vh}</style>", "100vh"],
    ["a rule after a string continued on a line ended as on Windows", "<style>p::before{content:\"a\\\r\nok\"} div{height:100vh}</style>", "100vh"],
    ["a rule after a string whose numbered character ends its line", "<style>p::before{content:\"\\41\nok\"} div{height:100vh}</style>", "100vh"],
    ["a rule after a url with an escaped parenthesis", "<style>p{background:url(x\\).png)} div{height:100vh}</style>", "100vh"],
    ["an element after a text field", "<textarea><div style=\"x\"></textarea><p style=\"height:90vh\">Map</p>", "90vh"],
  ])("is found in %s", (_, html, found) => {
    expect(viewportHeightUnit(html)).toBe(found);
  });

  it.each([
    ["a page's text", "<p>a 100vh note</p>write style=\"height:100vh\" there<style>p::after{content:\"100vh\"}</style>"],
    ["markup shown as code", "<pre>&lt;div style=\"height:100vh\"&gt;Map&lt;/div&gt;</pre>"],
    ["another attribute's value", "<button data-copy='<div style=\"height:100vh\">'>Copy</button>"],
    ["a text field", "<textarea><div style=\"height:100vh\"></textarea>"],
    ["a comment", "<!-- <div style=\"height:100vh\"> --><p>Map</p>"],
    ["a style sheet's comments, strings and urls", "<style>/* don't: 100vh */p::after{content:'it\\'s 100vh'}i{background:url(\"100vh).png\") url(100vh.png)}</style>"],
    ["a string continued on the next line", "<style>p::after{content:\"a\\\r\n100vh\"} p::before{content:'\\41\r\n100vh'}</style>"],
    ["a url with an escaped parenthesis", "<style>p{background:url(x\\)100vh.png)}</style>"],
    ["a width", "<div style=\"width:100vw\">Map</div>"],
  ])("is not taken from %s", (_, html) => {
    expect(viewportHeightUnit(html)).toBeUndefined();
  });

  it("is looked for once through a page, however broken its markup", () => {
    for (const piece of ["<style ", "<a ", "<!--", " style=\"", "<style>/*", "<script><style ", "1", "'\n", "url( "]) {
      const broken = piece.repeat(200_000);
      expect(viewportHeightUnit(broken)).toBeUndefined();
      expect(viewportHeightUnit(`<style>${broken}`)).toBeUndefined();
    }
  });
});
