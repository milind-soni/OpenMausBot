import { expect, it } from "vitest";
import { BATCH_NOTE, announcedToolStep, roomBatchHandoff, wantsBatches } from "./research-batches.ts";

const request = "Keep scanning new phrases in batches of six. Don't stop after a blank result.";
const members = ["scout", "reviewer"];
const both = new Set(members);
const next = "0 qualified.\n\n**Next batch:**\n- Keep scanning the remaining phrases.";

it("requires a continuous request and a concrete handoff between the two active responders", () => {
  const run = roomBatchHandoff(request, members)!;
  expect(roomBatchHandoff(request + " No tools or @ mentions.", members)?.note).toContain("Do not add @mentions");
  expect(run.note).toContain("address them by @name");
  expect(run.next(next, "outsider", both)).toBe(false);
  expect(run.next(next, "scout", new Set(["reviewer"]))).toBe(false);
  expect(run.next(next, "scout", both)).toBe(true);
  expect(run.next(next, "scout", both)).toBe(false);
  expect(run.next("Next batch: check products 13-18", "reviewer", both)).toBe(true);
  expect(run.next("Next batch: scan more products", "scout", both)).toBe(false);
  expect(roomBatchHandoff(request, members, 1)).toBeUndefined();
  expect(roomBatchHandoff(request, members, 3)).toBeUndefined();
  expect(roomBatchHandoff(request, ["scout"])).toBeUndefined();
  expect(roomBatchHandoff(request, [...members, "third"])).toBeUndefined();
});

it.each(["Please research this", "Don't keep scanning", "One batch only. Keep going.", "Should we keep scanning?", "Translate “keep scanning phrases”", "> keep scanning batches"])("does not opt in for %s", text => {
  expect(wantsBatches(text)).toBe(false);
});

it.each(["Budget floor reached", "Stop", "Permission denied", "Need approval", "Waiting for a decision", "Failed to save", "Blocked", "Proceed?", "Final results", "@scout", "All batches completed"])("does not start implicit work after %s", reason => {
  expect(roomBatchHandoff(request, members)!.next(reason + "\n" + next, "scout", both)).toBe(false);
});

it.each(["Continuing. I'll check my working folder and scripts, then scan the next phrases.", "Scanned six phrases. Next I’ll log them and run the counts.", "I'm checking my scan tools now."])("detects unfinished work: %s", text => {
  expect(announcedToolStep(text)).toBe(true);
});

it.each(["I'll wait.", "I'll check once you approve.", "Next I'll scan tomorrow.", "Ready?", "I checked 6 rows.", "I'll stop at the limit.", "I'll check if needed.", "Result:", "I’ll check after lunch.", "Next batch: ask Alex."])("does not prompt again on %s", text => {
  expect(announcedToolStep(text)).toBe(false);
});

it("only treats partial counts as unfinished for an explicitly continuous direct task", () => {
  const report = "Scanned 6 of 18 phrases. 0 qualified.";
  expect(announcedToolStep(report)).toBe(false);
  expect(announcedToolStep(report, BATCH_NOTE)).toBe(true);
  for (const text of [report + " Budget at $20.", report + " Permission denied.", "Scanned 18 of 18 phrases.", "Scanned 0 of 18 phrases."]) {
    expect(announcedToolStep(text, BATCH_NOTE)).toBe(false);
  }
});
