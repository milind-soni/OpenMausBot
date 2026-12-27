import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events";
import { DRAFT_LINGER_MS, notePageDraft, notePageShown, pageDraft, resetPageDrafts } from "./page-drafts";

const say = (event: Record<string, unknown>) => notePageDraft({ eventId: "e", provider: "claudeAgent", threadId: "t", createdAt: "", ...event } as unknown as RuntimeEvent);
const draft = (at: number, html: string, more = {}) => say({ type: "page.draft", itemId: "i", at, html, ...more });

describe("the page a chat's bot is writing", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { resetPageDrafts(); vi.useRealTimers(); });

  it("grows with each frame, and takes a correction to what came before", () => {
    draft(0, "<b>one", { title: "Plans" });
    draft(6, " two");
    draft(3, "1</b>");
    expect(pageDraft("t")).toMatchObject({ html: "<b>1</b>", title: "Plans", done: false });
  });

  it("waits for the page itself when a frame was missed", () => {
    draft(40, "middle");
    expect(pageDraft("t")).toBeNull();
  });

  it("stays a moment behind the finished page, and goes at once when the call failed or the turn ended", () => {
    draft(0, "a", { done: true });
    notePageShown("t", "m");
    expect(pageDraft("t")).toMatchObject({ shownAs: "m" });
    say({ type: "turn.completed", ok: true });
    expect(pageDraft("t")).not.toBeNull();
    vi.advanceTimersByTime(DRAFT_LINGER_MS);
    expect(pageDraft("t")).toBeNull();

    draft(0, "a", { done: true });
    say({ type: "item.completed", itemType: "tool", itemId: "i", ok: false });
    expect(pageDraft("t")).toBeNull();

    draft(0, "a");
    say({ type: "turn.completed", ok: false });
    expect(pageDraft("t")).toBeNull();
  });
});
