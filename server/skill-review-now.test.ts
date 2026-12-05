import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { refineFocus } from "./review-signals.ts";
import { createSkillReview, type ReviewChange, type ReviewMessage, type SkillReviewDeps } from "./skill-review.ts";

const BOT = { id: "bot-1", name: "Scout" };
const say = (role: "user" | "bot", text: string, turnId?: string): ReviewMessage => ({ role, kind: "text", text, ...(turnId ? { turnId } : {}) });
const skillMd = (name: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n\n# ${name}\n\n## Procedure\n1. Do it.\n`;
const CREATE = JSON.stringify({ changes: [{ action: "create", skill_md: skillMd("chart-making"), gist: "Charts." }] });

describe("a /refine message", () => {
  it("is a review request with its focus, and nothing else is", () => {
    expect(refineFocus("/refine")).toBe("");
    expect(refineFocus("/refine Check whether the saved weekly sales brief already puts net sales above gross sales.")).toBe("Check whether the saved weekly sales brief already puts net sales above gross sales.");
    for (const text of ["review this conversation", "/refinery opening hours", "please /refine this", "Refine the copy on this tagline"]) expect(refineFocus(text), text).toBeNull();
  });
});

describe("Review this now", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-review-now-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function harness(overrides: Partial<SkillReviewDeps> = {}) {
    const state = { enabled: true, busy: false, prompts: [] as string[], applied: [] as ReviewChange[], answer: CREATE, hold: null as Promise<void> | null };
    const review = createSkillReview({
      enabled: () => state.enabled,
      threshold: () => 10,
      signalsOnly: () => true,
      bot: (id) => (id === BOT.id ? BOT : undefined),
      engine: () => ({ generateText: async (prompt) => { state.prompts.push(prompt); if (state.hold) await state.hold; return state.answer; } }),
      busy: () => state.busy,
      transcript: () => ({ messages: [say("user", "make me a chart"), say("bot", "Here it is", "t1")], room: false }),
      skills: () => [],
      currentSha: () => null,
      apply: (_botId, _threadId, change) => { state.applied.push(change); return { ok: true }; },
      statePath: join(dir, "skill-review.json"),
      settleDelayMs: 0,
      ...overrides,
    });
    return { review, state };
  }

  it("reviews at once, below the step count and with signals only on, and gives the review the focus", async () => {
    const { review, state } = harness();
    const report = await review.reviewNow(BOT.id, "thread-a", "the chart colours");
    expect(report).toMatchObject({ state: "applied", applied: ["chart-making"] });
    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0]).toContain("The person explicitly requested this review with the following focus");
    expect(state.prompts[0]).toContain("<focus>\nthe chart colours\n</focus>");
    expect(JSON.parse(readFileSync(join(dir, "skill-review.json"), "utf8")).counters[0]).not.toHaveProperty("focus");
  });

  it("goes through the same write path, so a refused change stays refused", async () => {
    const { review } = harness({ apply: () => ({ ok: false, error: "this conversation cannot apply skill changes without review" }) });
    expect(await review.reviewNow(BOT.id, "thread-a")).toMatchObject({ state: "nothing", applied: [], refused: [{ name: "chart-making" }] });
  });

  it("joins a review already running for the bot instead of starting a second", async () => {
    const { review, state } = harness();
    let release: () => void = () => {};
    state.hold = new Promise((done) => { release = done; });
    const first = review.reviewNow(BOT.id, "thread-a");
    const second = review.reviewNow(BOT.id, "thread-a", "anything");
    release();
    expect(await second).toEqual(await first);
    expect(state.prompts).toHaveLength(1);
  });

  it("waits while the bot is working, then runs once it settles", async () => {
    const { review, state } = harness();
    state.busy = true;
    expect(await review.reviewNow(BOT.id, "thread-a", "dates")).toEqual({ state: "queued", applied: [] });
    expect(state.prompts).toHaveLength(0);
    state.busy = false;
    review.botSettled(BOT.id);
    await new Promise((done) => setImmediate(done));
    await new Promise((done) => setTimeout(done, 0));
    await review.idle();
    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0]).toContain("<focus>\ndates\n</focus>");
  });

  it("is refused while skill review is off", async () => {
    const { review, state } = harness();
    state.enabled = false;
    expect(await review.reviewNow(BOT.id, "thread-a")).toEqual({ state: "skipped", applied: [], note: "switched off" });
    expect(state.prompts).toHaveLength(0);
  });

  it("asked in the chat, starts once the turn settles even below the step count", async () => {
    const { review, state } = harness();
    review.noteTurn(BOT.id, "thread-a", 1, "asked", "keep the legend");
    review.botSettled(BOT.id);
    await new Promise((done) => setTimeout(done, 0));
    await review.idle();
    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0]).toContain("<focus>\nkeep the legend\n</focus>");
  });
});
