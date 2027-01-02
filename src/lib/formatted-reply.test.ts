import { describe, expect, it } from "vitest";
import { isFormattedReply, splitReplyBlocks } from "./formatted-reply";

describe("isFormattedReply", () => {
  it.each([
    ["a bullet list", "Three things:\n- Acme\n- Priya"],
    ["a numbered list", "1. Acme wants the invoice"],
    ["a heading", "## By sender\nAcme wrote twice."],
    ["a code fence", "The filter:\n```js\nmail.filter(Boolean)\n```"],
    ["a quote", "> I archived 31 newsletters."],
    ["a table", "| Sender | Emails |\n| --- | ---: |\n| Acme | 4 |"],
  ])("treats %s as formatted", (_label, text) => {
    expect(isFormattedReply(text)).toBe(true);
  });

  it.each([
    ["a chat line", "Done. I will look every morning at 8."],
    ["two paragraphs", "Done.\n\nI will write here when something needs you."],
    ["a dash inside a sentence", "Acme - the invoice - is due Friday."],
    ["a pipe inside a sentence", "Pick red | blue"],
    ["a hashtag", "#launch went well"],
    ["a number that starts a line", "2024 was a good year."],
  ])("keeps %s as a chat line", (_label, text) => {
    expect(isFormattedReply(text)).toBe(false);
  });
});

describe("splitReplyBlocks", () => {
  const table = "| Sender | Emails |\n|---|---:|\n| Acme | 4 |\n| Priya | 2 |";

  it.each(["`", "~"])("keeps tables inside longer %s fences as code", (character) => {
    const outer = character.repeat(4);
    const opposite = character === "`" ? "~~~~" : "````";
    const fenced = [
      `${outer}md`, character.repeat(3), opposite, table, `${outer} still code`, table, character.repeat(5),
    ].join("\n");
    expect(splitReplyBlocks(`${fenced}\n\n${table}`)).toMatchObject([
      { kind: "prose", text: fenced },
      { kind: "table", text: table },
    ]);
  });

  it("keeps tables outside an invalid backtick fence visible", () => {
    const invalidFence = "```md`example";
    expect(splitReplyBlocks(`${invalidFence}\n\n${table}`)).toMatchObject([
      { kind: "prose", text: invalidFence },
      { kind: "table", text: table },
    ]);
  });

  it("keeps a reply with no table as one prose block", () => {
    expect(splitReplyBlocks("Hello\n\n- one\n- two")).toMatchObject([{ kind: "prose", text: "Hello\n\n- one\n- two" }]);
  });

  it("lifts each table out between the prose around it, with the heading above it kept in the prose", () => {
    const text = `Here is the summary.\n\n## By sender\n${table}\n\nWant me to reply?`;
    expect(splitReplyBlocks(text)).toMatchObject([
      { kind: "prose", text: "Here is the summary.\n\n## By sender" },
      { kind: "table", text: table },
      { kind: "prose", text: "Want me to reply?" },
    ]);
  });

  it("returns a reply that is only a table as one table block, and splits two tables apart", () => {
    expect(splitReplyBlocks(table)).toMatchObject([{ kind: "table", text: table }]);
    expect(splitReplyBlocks(`${table}\n\n${table}`).map((block) => block.kind)).toEqual(["table", "table"]);
  });

  it("never counts pipes inside a code fence, and needs a delimiter row under the first line", () => {
    const fenced = "```md\n| a | b |\n|---|---|\n```";
    expect(splitReplyBlocks(fenced)).toMatchObject([{ kind: "prose", text: fenced }]);
    expect(splitReplyBlocks("| just | pipes |\nno delimiter")).toMatchObject([{ kind: "prose", text: "| just | pipes |\nno delimiter" }]);
  });

  const tasks = "- [x] Draft the notes\n- [ ] Post them";

  it("lifts a task list and a table out of the prose around them", () => {
    expect(splitReplyBlocks(`Plan:\n\n${tasks}\n\nNumbers:\n\n${table}\n\nShall I post?`)).toMatchObject([
      { kind: "prose", text: "Plan:" },
      { kind: "tasks", text: tasks },
      { kind: "prose", text: "Numbers:" },
      { kind: "table", text: table },
      { kind: "prose", text: "Shall I post?" },
    ]);
    expect(splitReplyBlocks(tasks)).toMatchObject([{ kind: "tasks", text: tasks }]);
  });

  it("keeps a task's indented lines and a blank line between tasks in the one card", () => {
    const loose = "- [ ] One\n  more about one\n\n- [x] Two";
    expect(splitReplyBlocks(`${loose}\nDone.`)).toMatchObject([{ kind: "tasks", text: loose }, { kind: "prose", text: "Done." }]);
  });

  it.each([
    ["plain items after", `${tasks}\n- a plain item`],
    ["plain items before", `- a plain item\n${tasks}`],
    ["code in an item", "- [ ] Run this\n  ```sh\n  ls\n  ```"],
    ["a fence around it", `\`\`\`md\n${tasks}\n\`\`\``],
  ])("leaves a task list with %s in the prose", (_label, text) => {
    expect(splitReplyBlocks(text)).toMatchObject([{ kind: "prose", text }]);
  });

  it("gives each block's start in the reply, so the block's own text is the reply's text from there", () => {
    const text = `Numbers:\r\n\r\n${table.replaceAll("\n", "\r\n")}\r\n\r\n![Chart](file:///work/chart.png)\r\n`;
    const blocks = splitReplyBlocks(text);
    expect(blocks.map((block) => block.kind)).toEqual(["prose", "table", "prose"]);
    for (const block of blocks) expect(text.slice(block.start, block.start + block.text.length)).toBe(block.text);
    expect(blocks[2]).toMatchObject({ text: "![Chart](file:///work/chart.png)", start: text.indexOf("![Chart]") });
  });

  it("keeps a block that is still arriving in the prose until something follows it", () => {
    expect(splitReplyBlocks(`Plan:\n\n${tasks}`, true)).toMatchObject([{ kind: "prose", text: `Plan:\n\n${tasks}` }]);
    expect(splitReplyBlocks(`Numbers:\n\n${table}\n\n`, true)).toMatchObject([{ kind: "prose", text: `Numbers:\n\n${table}` }]);
    expect(splitReplyBlocks(`${tasks}\n\n${table}`, true)).toMatchObject([{ kind: "tasks", text: tasks }, { kind: "prose", text: table }]);
    expect(splitReplyBlocks(`${table}\n\nNext`, true).map((block) => block.kind)).toEqual(["table", "prose"]);
  });

  it("recognizes leading tables and task lists after a coordinate_bots mention paragraph", () => {
    expect(isFormattedReply(`@Engineer\n\n### Summary\n- Check migration`)).toBe(true);
    expect(isFormattedReply(`@Engineer\n\n${table}`)).toBe(true);
    expect(splitReplyBlocks(`@Engineer\n\n${table}`)).toMatchObject([
      { kind: "prose", text: "@Engineer" },
      { kind: "table", text: table },
    ]);
    expect(splitReplyBlocks(`@Engineer @QA\n\n${tasks}`)).toMatchObject([
      { kind: "prose", text: "@Engineer @QA" },
      { kind: "tasks", text: tasks },
    ]);
  });
});
