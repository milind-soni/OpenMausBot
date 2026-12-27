// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { messageImageTargetAt } from "../../server/message-file";
import * as AttachmentPreview from "./AttachmentPreview";
import { ChatMarkdown } from "./ChatMarkdown";

/** The place in the text that each drawn picture asks the server for, and the file that the server finds there. */
function drawnPictures(text: string) {
  const preview = vi.spyOn(AttachmentPreview, "MarkdownImagePreview");
  try {
    renderToStaticMarkup(createElement(ChatMarkdown, { text, message: { threadId: "thread-1", messageId: "message-1" } }));
    return preview.mock.calls.map(([{ filePath, sourceOffset }]) => ({ filePath, sourceOffset, served: messageImageTargetAt(text, sourceOffset ?? -1) }));
  } finally {
    preview.mockRestore();
  }
}

describe("pictures in a finished reply", () => {
  it.each([
    ["three rows with a picture each", "- ![a](/w/a.png)\n- ![b](/w/b.png)\n- ![c](/w/c.png)"],
    ["rows with words", "- one ![a](/w/a.png)\n- second ![b](/w/b.png)"],
    ["a numbered list", "1. one ![a](/w/a.png)\n2. two ![b](/w/b.png)"],
    ["a first row without a picture", "- one\n- two ![b](/w/b.png)"],
    ["a line above the list", "Here they are:\n- one ![a](/w/a.png)\n- two ![b](/w/b.png)"],
    ["words after the list", "- ![a](/w/a.png)\n- ![b](/w/b.png)\n\nDone."],
    ["a table", "| a | b |\n| - | - |\n| x | ![a](/w/a.png) |\n| y | ![b](/w/b.png) |"],
    ["no list", "![a](/w/a.png)\n\n![b](/w/b.png)"],
  ])("serves each picture at its own place: %s", (_name, text) => {
    const pictures = drawnPictures(text);
    expect(pictures.map(({ sourceOffset }) => sourceOffset)).toEqual([...text.matchAll(/!\[/g)].map(({ index }) => index));
    expect(pictures.map(({ served }) => served)).toEqual(pictures.map(({ filePath }) => filePath));
  });
});
