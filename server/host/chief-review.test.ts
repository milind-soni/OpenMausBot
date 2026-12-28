import { expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import type { HandoffStatus, HandoffView } from "../coordinator.ts";
import { createChiefReviews, isPrivateChiefResult } from "./chief-review.ts";

it("buffers private final text only for the active review generation", () => {
  const host = createChiefReviews(vi.fn());
  host.start("thread", "old", "chief");
  expect(host.active("thread", "new")).toBeUndefined();
  const review = host.active("thread", "old")!;
  expect(host.buffer(review, { type: "item.completed", threadId: "thread", itemType: "assistant_text", text: "result" } as RuntimeEvent)).toBe(true);
  expect(host.buffer(review, { type: "item.completed", threadId: "thread", itemType: "assistant_text", text: " " } as RuntimeEvent)).toBe(true);
  expect(review.text).toBe("result");
  host.start("thread", "new", "chief");
  expect(host.active("thread", "new")?.text).toBe("");
  host.end("thread");
  expect(host.active("thread", "new")).toBeUndefined();
});

it("reuses the decision across subscribers and delivers held files only after acceptance", () => {
  const discard = vi.fn();
  const host = createChiefReviews(discard);
  const event = { type: "turn.completed", threadId: "thread", ok: true } as RuntimeEvent;
  const held = { kind: "image" as const, path: "/fixture/held.png", mime: "image/png" };
  const later = { ...held, path: "/fixture/later.png" };
  const parked = host.decision(event, () => ({ accepted: false, holdFiles: true }));
  const unused = vi.fn(() => ({ accepted: false, holdFiles: false }));
  expect(host.decision(event, unused)).toBe(parked);
  expect(unused).not.toHaveBeenCalled();
  expect(host.releaseFiles("chief", [held], parked)).toBe(false);
  expect([...host.files()]).toEqual([[held]]);
  const next = [later];
  expect(host.releaseFiles("chief", next, { accepted: true, holdFiles: false })).toBe(true);
  expect(next).toEqual([held, later]);
  expect([...host.files()]).toEqual([]);
  expect(discard).not.toHaveBeenCalled();
});

it("discards rejected or retired review files instead of publishing them", () => {
  const discard = vi.fn();
  const host = createChiefReviews(discard);
  const file = { kind: "image" as const, path: "/fixture/draft.png", mime: "image/png" };
  expect(host.releaseFiles("rejected", [file])).toBe(false);
  expect(host.releaseFiles("retired", [file], { accepted: false, holdFiles: true })).toBe(false);
  host.discardFiles("retired");
  host.discardFiles("retired");
  expect(discard.mock.calls).toEqual([[file.path], [file.path]]);
});

it("keeps a report private until the request ends without an answer", () => {
  const report = { independent: true, reply: "resume", mode: "work" } as HandoffView;
  const isPrivate = (status: HandoffStatus) => isPrivateChiefResult(report, { status, origin: { kind: "user" } } as HandoffView, () => true);
  const statuses: HandoffStatus[] = ["source", "queued", "running", "waiting", "resume", "completed", "failed", "cancelled"];
  expect(statuses.filter(status => !isPrivate(status))).toEqual(["failed", "cancelled"]);
});
