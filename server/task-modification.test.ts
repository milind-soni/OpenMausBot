import { composeMessage, fileAttachment } from "../src/lib/composer-attachments.ts";
import { describe, expect, it } from "vitest";

import {
  busySendIsModification,
  modificationContinuationPrompt,
  modificationSteerPrompt,
  modificationSource,
} from "./task-modification.ts";

describe("a mid-task modification", () => {
  it("tells the running turn the new words change the task already in progress", () => {
    const prompt = modificationSteerPrompt("use the staging URL");
    expect(prompt).toContain("modification of the task already in progress");
    expect(prompt).toContain("later one wins");
    expect(prompt.endsWith("use the staging URL")).toBe(true);
  });

  it("gives the continuation the original request and every modification in order", () => {
    const prompt = modificationContinuationPrompt("draft the launch note", ["use the staging URL", "keep it under 80 words"]);
    expect(prompt).toContain("draft the launch note");
    expect(prompt).toContain("1. use the staging URL");
    expect(prompt).toContain("2. keep it under 80 words");
    expect(prompt).toContain("later one wins");
    expect(prompt.match(/staging URL/g)).toHaveLength(1);
  });

  it("includes each new attachment once without re-sending old attachments", () => {
    const images = Array.from({ length: 6 }, (_, i) => '<attached-image path="' + i + '.png" />');
    const prompt = modificationContinuationPrompt('read this\n\n<attached-file path="old.pdf" />', images);
    expect(prompt).not.toContain("old.pdf");
    expect(prompt.match(/<attached-image [^>]*>/g)).toEqual(images);
  });

  it("retains attachment examples in prose, inline code and fenced code", () => {
    const tag = '<attached-file path="example.txt" />';
    const request = ["Explain `" + tag + "`", "Literal " + tag, "```html", tag, "```"].join("\n");
    const prompt = modificationContinuationPrompt(request + '\n\n<attached-image path="old.png" />', ["be brief"]);
    expect(prompt).toContain(request);
    expect(prompt).not.toContain("old.png");
  });

  it.each(["```", "~~~~"])("keeps attachments out of an unfinished %s block across edits", (fence) => {
    const body = fence + 'html\n<attached-file path="example.txt" name="example" />\nexplain';
    const files = [fileAttachment("old & private", "/old.pdf", 4),
      { kind: "image" as const, name: "old", path: "/old.png", size: 4, id: "x", mime: "image/png" }];
    const tags = composeMessage("", files);
    expect(composeMessage(body, [])).toBe(body);
    expect(composeMessage(body, files)).toBe(body + "\n" + fence + "\n\n" + tags);
    for (const original of [composeMessage(body, files), body + "\n\n" + tags]) {
      const prompt = modificationContinuationPrompt(original, [composeMessage("", [fileAttachment("new", "/new.txt", 1)])]);
      expect(prompt).toContain(body + "\n" + fence);
      expect(prompt).not.toContain("/old.");
      expect(prompt.match(/new\.txt/g)).toHaveLength(1);
    }
  });

  it("reads the original request from the last user line that was not itself a modification", () => {
    expect(modificationSource([
      { id: "first", role: "user", kind: "text" },
      { id: "work", role: "bot", kind: "text" },
      { id: "edit", role: "user", kind: "text", steered: true },
    ])).toEqual({ modification: true, originalRequestId: "first" });
  });

  it("treats a chosen queue or restart as a new task, and everything else as a modification", () => {
    expect(busySendIsModification(undefined, undefined)).toBe(true);
    expect(busySendIsModification("steer", undefined)).toBe(true);
    expect(busySendIsModification("queue", "queue")).toBe(false);
    expect(busySendIsModification("restart", "restart")).toBe(false);
    expect(busySendIsModification("steer", "queue")).toBe(false);
  });
});
