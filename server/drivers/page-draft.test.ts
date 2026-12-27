import { describe, expect, it } from "vitest";

import { claudePageDraft, PartialFields, settledHtml } from "./page-draft.ts";

const HTML = `<style>.a{color:red}</style><section data-artboard="A \\ B" id="a"><h1>Caf\u00e9 "plan"</h1>\n<p>Pay {now}, [later]</p></section>`;

function drive(input: Record<string, unknown>, size: number, name = "mcp__agents__show_html") {
  const owner = {};
  let clock = 0;
  let shown = "";
  const json = JSON.stringify(input);
  const frames: NonNullable<ReturnType<typeof claudePageDraft>>[] = [];
  const say = (event: unknown) => {
    clock += 1_000;
    const frame = claudePageDraft(owner, event, () => clock);
    if (!frame) return;
    shown = shown.slice(0, frame.at) + frame.html;
    frames.push(frame);
  };
  say({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name } });
  for (let at = 0; at < json.length; at += size) say({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: json.slice(at, at + size) } });
  say({ type: "content_block_stop", index: 1 });
  return { frames, shown };
}

describe("a page being written", () => {
  it("reads the fields of a call that arrives in pieces of any size", () => {
    for (const size of [1, 2, 3, 7, 1_000]) {
      const fields = new PartialFields();
      const json = JSON.stringify({ uses: ["data", { html: "no" }], add: true, title: "A \u{1F600} \"b\"", html: HTML }, null, 1);
      for (let at = 0; at < json.length; at += size) fields.feed(json.slice(at, at + size));
      expect([fields.text.get("html"), fields.text.get("title"), fields.text.get("add")]).toEqual([HTML, "A \u{1F600} \"b\"", "true"]);
      expect(fields.closed.has("html")).toBe(true);
    }
  });

  it("puts the page together again from its frames, and says which page and what kind of change", () => {
    const { frames, shown } = drive({ title: "Plans", app_id: "m-1", add: true, html: HTML }, 9);
    expect(shown).toBe(HTML);
    expect(frames.length).toBeGreaterThan(3);
    expect(frames[0]).toMatchObject({ itemId: "t1", appId: "m-1", title: "Plans", add: true, at: 0 });
    expect(frames.at(-1)!.done).toBe(true);
    expect(frames.slice(0, -1).some((frame) => frame.done)).toBe(false);
  });

  it("says nothing of a page without designs, a component file, or another tool", () => {
    expect(drive({ title: "T", html: "<p>Hello there, world</p>" }, 5).frames).toEqual([]);
    expect(drive({ title: "T", jsx: "<div data-artboard='A' />" }, 5).frames).toEqual([]);
    expect(drive({ title: "T", html: HTML }, 5, "mcp__other__show_html").frames).toEqual([]);
    expect(drive({ file_path: "a.html", content: HTML }, 5, "Write").frames).toEqual([]);
  });

  it("never sends part of a secret", () => {
    const key = `sk-ant-api03-${"aB3dE5fG7h".repeat(9)}AA`;
    const pem = `-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----`;
    const { frames, shown } = drive({ title: "T", html: `<section data-artboard="A"><p>${key}</p><pre>${pem}</pre><p>after</p></section>` }, 6);
    const said = frames.map((frame) => frame.html).join("|");
    expect(said).not.toContain("aB3dE5fG7haB3dE5");
    expect(said).not.toContain("MIIEvQ");
    expect(shown).toContain("<p>after</p>");
    expect(settledHtml("<p>Choose a pl", false)).toBe("<p>Choose a ");
  });
});
