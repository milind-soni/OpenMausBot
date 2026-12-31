import { describe, expect, it } from "vitest";

import {
  busySendIsModification,
  modificationContinuationPrompt,
  modificationSteerPrompt,
  originalTaskRequest,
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
    expect(prompt).toContain("use the staging URL\n\nkeep it under 80 words");
  });

  it("reads the original request from the last user line that was not itself a modification", () => {
    expect(originalTaskRequest([
      { role: "user", kind: "text", text: "draft the launch note" },
      { role: "bot", kind: "text", text: "working" },
      { role: "user", kind: "text", text: "use the staging URL", steered: true },
    ])).toBe("draft the launch note");
  });

  it("treats a chosen queue or restart as a new task, and everything else as a modification", () => {
    expect(busySendIsModification(undefined, undefined)).toBe(true);
    expect(busySendIsModification("steer", undefined)).toBe(true);
    expect(busySendIsModification("queue", "queue")).toBe(false);
    expect(busySendIsModification("restart", "restart")).toBe(false);
    expect(busySendIsModification("steer", "queue")).toBe(false);
  });
});
