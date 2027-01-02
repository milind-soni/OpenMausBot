import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createSkillReview,
  frontmatterName,
  MAX_FAILED_REVIEWS,
  MAX_REVIEW_CHANGES,
  MAX_REVIEW_TOOL_CALLS,
  parseSkillReview,
  REVIEW_TIMEOUT_MS,
  reviewTranscript,
  runReviewTool,
  shownSkills,
  SKILL_REVIEW_MARKER,
  skillReviewPrompt,
  TRANSCRIPT_MAX_CHARS,
  turnToolSteps,
  type ReviewChange,
  type ReviewMessage,
  type ReviewSkill,
  type SkillReviewDeps,
} from "./skill-review.ts";
import { createSideJobs, type SideJobInstance, type SideJobsDeps } from "./side-jobs.ts";

const BOT = { id: "bot-1", name: "Scout" };
const skillMd = (name: string, body = "Do the thing.") =>
  `---\nname: ${name}\ndescription: Does ${name}.\n---\n\n# ${name}\n\n## Procedure\n1. ${body}\n`;

const tool = (turnId: string, name: string, extra: Partial<NonNullable<ReviewMessage["tool"]>> = {}, from?: ReviewMessage["from"]): ReviewMessage =>
  ({ role: "bot", kind: "activity", turnId, tool: { name, ok: true, ...extra }, ...(from ? { from } : {}) });
const say = (role: "user" | "bot", text: string, turnId?: string, from?: ReviewMessage["from"]): ReviewMessage =>
  ({ role, kind: "text", text, ...(turnId ? { turnId } : {}), ...(from ? { from } : {}) });

describe("counting tool steps", () => {
  it("counts the turn's tool rows, without setup chips or other turns", () => {
    const messages = [tool("t1", "Read"), tool("t1", "Bash"), tool("t1", "setting up", { setup: true }), tool("t2", "Edit"), say("bot", "done", "t1")];
    expect(turnToolSteps(messages, "t1", BOT.id, false)).toBe(2);
  });

  it("counts only the speaker's rows in a room", () => {
    const me = { botId: BOT.id, name: BOT.name, color: "red" };
    const other = { botId: "bot-2", name: "Pixel", color: "blue" };
    const messages = [tool("t1", "Read", {}, me), tool("t1", "Bash", {}, other), tool("t1", "Edit", {}, me)];
    expect(turnToolSteps(messages, "t1", BOT.id, true)).toBe(2);
  });
});

describe("the review transcript", () => {
  it("keeps recent turns in full and folds older ones into a digest", () => {
    const messages: ReviewMessage[] = [];
    for (let i = 0; i < 60; i += 1) {
      messages.push(say("user", `question ${i} ${"x".repeat(400)}`));
      messages.push(tool(`t${i}`, "Bash", { input: `ls ${i}` }));
      messages.push(say("bot", `answer ${i}`, `t${i}`));
    }
    const text = reviewTranscript(messages, BOT, false);
    expect(text).toContain("[Earlier in the conversation, summarised]");
    expect(text).toContain("Scout[tools: Bash]");
    expect(text).toContain("  [tool] Bash: ls 59");
    expect(text).toContain("answer 59");
    expect(text).toMatch(/Person: question 0 x+…/);
    expect(text.length).toBeLessThanOrEqual(TRANSCRIPT_MAX_CHARS);
  });

  it("stays within its size cap however long the turns are", () => {
    const messages = Array.from({ length: 200 }, (_, i) => say(i % 2 ? "bot" : "user", "y".repeat(5_000)));
    expect(reviewTranscript(messages, BOT, false).length).toBeLessThanOrEqual(TRANSCRIPT_MAX_CHARS);
  });

  it("names other room speakers and notes skill receipts", () => {
    const other = { botId: "bot-2", name: "Pixel", color: "blue" };
    const messages: ReviewMessage[] = [
      say("user", "make a chart"),
      say("bot", "I can help", "t1", other),
      { role: "bot", kind: "options", from: { botId: BOT.id, name: BOT.name, color: "red" }, card: {
        title: "x", options: [], answered: "allow", skillRequest: { botId: BOT.id, name: "charting", action: "create" },
      } as unknown as ReviewMessage["card"] },
    ];
    const text = reviewTranscript(messages, BOT, true);
    expect(text).toContain("Pixel: I can help");
    expect(text).toContain('[skill "charting" created]');
  });
});

const skills: ReviewSkill[] = [
  { name: "weekly-report", description: "Writes the weekly report.", editable: true, enabled: true, sha256: "a".repeat(64), body: skillMd("weekly-report") },
  { name: "imported-tool", description: "Vendor skill.", editable: false, enabled: true, sha256: "b".repeat(64) },
  { name: "huge-skill", description: "Too long.", editable: true, enabled: true, sha256: "c".repeat(64), body: "z".repeat(20_000) },
];

describe("searching skills during a review", () => {
  const library = [
    { name: "quarterly-report", description: "整理季度报告 for the board.", editable: true, enabled: true, sha256: "a", body: "" },
    { name: "weekly-report", description: "Builds the weekly report.", editable: true, enabled: true, sha256: "b", body: "" },
  ];
  const search = (query: string) => runReviewTool({ tool: "search_skills", query }, library, new Set(), new Map());

  it("finds a skill by words in any script, and still by English words", () => {
    expect(search("季度报告")).toContain("quarterly-report");
    expect(search("季度报告")).not.toContain("weekly-report");
    expect(search("weekly totals")).toContain("weekly-report");
    expect(search("no such thing")).toBe('No skill matches "no such thing".');
  });
});

describe("the review prompt", () => {
  it("shows learned skills in full, marks imported ones read-only, and puts the in-play skill first", () => {
    const prompt = skillReviewPrompt({ botName: "Scout", transcript: "Person: use weekly-report again", skills });
    expect(prompt.startsWith(SKILL_REVIEW_MARKER)).toBe(true);
    expect(prompt).toContain("weekly-report (learned, may update; named in this conversation)");
    expect(prompt).toContain("imported-tool (imported, read-only)");
    expect(prompt).toContain("huge-skill (learned, too long to show: do not update)");
    expect(prompt).toContain('<skill name="weekly-report">');
    expect(prompt).not.toContain('<skill name="huge-skill">');
    expect(prompt).toContain("## When to Use");
    expect(prompt).not.toContain("Be ACTIVE");
    expect(prompt).not.toContain("missed lesson");
    expect(prompt).toContain("Never learn preferences from chat feedback, corrections or example outputs alone");
    expect(prompt).toContain("Changing nothing is a good answer when the conversation taught nothing new, or when its lessons are already in a skill.");
    expect(prompt).toContain("Never delete or rename a skill");
  });
});

describe("parsing a review", () => {
  const { shown } = shownSkills(skills, "");

  it("reads frontmatter names", () => {
    expect(frontmatterName(skillMd("a-b"))).toBe("a-b");
    expect(frontmatterName("# no frontmatter")).toBeNull();
  });

  it("keeps a create and an update of a shown learned skill, against the version shown", () => {
    const answer = "```json\n" + JSON.stringify({
      changes: [
        { action: "update", skill_name: "weekly-report", skill_md: skillMd("weekly-report", "Ask for the week first."), gist: "Asks for the week first." },
        { action: "create", skill_md: skillMd("chart-making"), gist: "New charting skill." },
      ],
      note: "two lessons",
    }) + "\n```";
    const { changes, note } = parseSkillReview(answer, skills, shown);
    expect(note).toBe("two lessons");
    expect(changes).toEqual([
      expect.objectContaining({ action: "update", name: "weekly-report", baseSha256: "a".repeat(64) }),
      expect.objectContaining({ action: "create", name: "chart-making" }),
    ]);
    expect(changes[1]!.baseSha256).toBeUndefined();
  });

  it("refuses updates it may not make and creates under taken names", () => {
    const answer = JSON.stringify({ changes: [
      { action: "update", skill_name: "imported-tool", skill_md: skillMd("imported-tool") },
      { action: "update", skill_name: "huge-skill", skill_md: skillMd("huge-skill") },
      { action: "update", skill_name: "weekly-report", skill_md: skillMd("renamed") },
      { action: "update", skill_name: "weekly-report", skill_md: skillMd("weekly-report") },
      { action: "create", skill_md: skillMd("weekly-report") },
      { action: "delete", skill_md: skillMd("anything") },
      { action: "create", skill_md: "no frontmatter" },
    ] });
    expect(parseSkillReview(answer, skills, shown).changes).toEqual([]);
  });

  it("takes at most a few changes and one per skill", () => {
    const answer = JSON.stringify({ changes: [
      { action: "create", skill_md: skillMd("one") },
      { action: "create", skill_md: skillMd("one", "again") },
      { action: "create", skill_md: skillMd("two") },
      { action: "create", skill_md: skillMd("three") },
      { action: "create", skill_md: skillMd("four") },
    ] });
    expect(parseSkillReview(answer, skills, shown).changes.map((change) => change.name)).toEqual(["one", "two", "three"].slice(0, MAX_REVIEW_CHANGES));
  });

  it("treats junk and Nothing to save as no change", () => {
    expect(parseSkillReview("Nothing to save.", skills, shown).changes).toEqual([]);
    expect(parseSkillReview('{"changes": [], "note": "Nothing to save."}', skills, shown)).toEqual({ changes: [], note: "Nothing to save." });
  });
});

describe("the scheduler", () => {
  let dir: string;
  let statePath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-skill-review-"));
    statePath = join(dir, "skill-review.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const createAnswer = JSON.stringify({ changes: [{ action: "create", skill_md: skillMd("chart-making"), gist: "Charts." }] });
  const updateAnswer = JSON.stringify({ changes: [{ action: "update", skill_name: "weekly-report", skill_md: skillMd("weekly-report", "Ask for the week first.") }] });

  function harness(overrides: Partial<SkillReviewDeps> & { answer?: () => Promise<string> | string } = {}) {
    const state = {
      enabled: true,
      busy: false,
      prompts: [] as string[],
      timeouts: [] as Array<number | undefined>,
      applied: [] as Array<{ threadId: string; change: ReviewChange }>,
      sha: new Map<string, string>([["weekly-report", "a".repeat(64)]]),
    };
    let called: () => void = () => {};
    const nextCall = () => new Promise<void>((resolve) => { called = resolve; });
    const review = createSkillReview({
      enabled: () => state.enabled,
      threshold: () => 3,
      bot: (id) => (id === BOT.id ? BOT : undefined),
      engine: () => ({
        generateText: async (prompt, options) => {
          state.prompts.push(prompt);
          state.timeouts.push(options?.timeoutMs);
          called();
          return overrides.answer ? await overrides.answer() : createAnswer;
        },
      }),
      busy: () => state.busy,
      transcript: (_botId, threadId) => (threadId === "gone" ? null : { messages: [say("user", "make me a chart"), say("bot", "Here it is", "t1")], room: false }),
      skills: () => skills.map((skill) => ({ ...skill, sha256: state.sha.get(skill.name) ?? skill.sha256 })),
      currentSha: (_botId, name) => state.sha.get(name) ?? null,
      apply: (_botId, threadId, change) => {
        state.applied.push({ threadId, change });
        return { ok: true };
      },
      statePath,
      settleDelayMs: 0,
      ...overrides,
    });
    return { review, state, nextCall };
  }

  it("counts across turns and restarts, then reviews once the threshold is reached", async () => {
    const first = harness();
    first.review.noteTurn(BOT.id, "thread-a", 2, "tool-recovery");
    expect(first.review.status(BOT.id, "thread-a").steps).toBe(2);
    first.review.stop();
    expect(JSON.parse(readFileSync(statePath, "utf8")).counters).toEqual([expect.objectContaining({ botId: BOT.id, threadId: "thread-a", steps: 2 })]);

    const second = harness();
    expect(second.review.status(BOT.id, "thread-a").steps).toBe(2);
    second.review.noteTurn(BOT.id, "thread-a", 1, "tool-recovery");
    const called = second.nextCall();
    second.review.botSettled(BOT.id);
    await called;
    await second.review.idle();
    expect(second.state.prompts).toHaveLength(1);
    expect(second.state.prompts[0]).toContain("Person: make me a chart");
    expect(second.state.applied).toEqual([{ threadId: "thread-a", change: expect.objectContaining({ action: "create", name: "chart-making" }) }]);
    expect(second.review.status(BOT.id, "thread-a").steps).toBe(0);
  });

  it("reviews on the step count alone unless signals only is on", async () => {
    const { review, state, nextCall } = harness();
    review.noteTurn(BOT.id, "thread-a", 3, null);
    const called = nextCall();
    review.botSettled(BOT.id);
    await called;
    await review.idle();
    expect(state.prompts).toHaveLength(1);
  });

  it("with signals only, makes no model call for turns that showed nothing worth learning", async () => {
    let checked: () => void = () => {};
    const dueChecked = new Promise<void>((resolve) => { checked = resolve; });
    const { review, state } = harness({ signalsOnly: () => true, threshold: () => { checked(); return 3; } });
    review.noteTurn(BOT.id, "thread-a", 40);
    review.noteTurn(BOT.id, "thread-a", 40, null);
    review.botSettled(BOT.id);
    await dueChecked;
    await review.idle();
    expect(state.prompts).toEqual([]);
  });

  it("with signals only, a tool recovery still waits for the step count", async () => {
    let checked: () => void = () => {};
    const dueChecked = new Promise<void>((resolve) => { checked = resolve; });
    const { review, state, nextCall } = harness({ signalsOnly: () => true, threshold: () => { checked(); return 3; } });
    review.noteTurn(BOT.id, "thread-a", 2, "tool-recovery");
    review.botSettled(BOT.id);
    await dueChecked;
    expect(state.prompts).toEqual([]);
    review.noteTurn(BOT.id, "thread-a", 1);
    const called = nextCall();
    review.botSettled(BOT.id);
    await called;
    await review.idle();
    expect(state.prompts).toHaveLength(1);
  });

  it("keeps a request that arrives while a review is running, and runs it as soon as that review ends", async () => {
    let finish: (answer: string) => void = () => {};
    const answers = [new Promise<string>((resolve) => { finish = resolve; }), Promise.resolve(createAnswer)];
    const { review, state, nextCall } = harness({ answer: () => answers.shift()! });
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    const first = nextCall();
    review.botSettled(BOT.id);
    await first;
    review.noteTurn(BOT.id, "thread-a", 0, "asked");
    const second = nextCall();
    finish('{"changes": [], "note": "Nothing to save."}');
    await second;
    await review.idle();
    expect(state.prompts).toHaveLength(2);
    expect(JSON.parse(readFileSync(statePath, "utf8")).counters[0].signal).toBeUndefined();
  });

  it("claims a review only once it is due, and passes over one it may not start", async () => {
    let checked: () => void = () => {};
    const dueChecked = new Promise<void>((resolve) => { checked = resolve; });
    const claims: string[] = [];
    const { review, state, nextCall } = harness({
      threshold: () => { checked(); return 10; },
      claim: (_botId, threadId) => { claims.push(threadId); return threadId !== "routine"; },
    });
    review.noteTurn(BOT.id, "routine", 3, "tool-recovery");
    review.botSettled(BOT.id);
    await dueChecked;
    expect(claims).toEqual([]);
    review.noteTurn(BOT.id, "thread-b", 0, "asked");
    review.noteTurn(BOT.id, "routine", 7, "tool-recovery");
    const called = nextCall();
    review.botSettled(BOT.id);
    await called;
    await review.idle();
    expect(new Set(claims)).toEqual(new Set(["routine"]));
    expect(state.applied).toEqual([expect.objectContaining({ threadId: "thread-b" })]);
  });

  it("looks skills up before it writes, and patches the skill it read", async () => {
    const answers = [
      '{"tool": "search_skills", "query": "weekly report"}',
      '{"tool": "read_skill", "name": "weekly-report"}',
      JSON.stringify({ changes: [{ action: "patch", skill_name: "weekly-report", old_string: "Do the thing.", new_string: "Ask for the week first.", gist: "Week first." }] }),
    ];
    const { review, state, nextCall } = harness({ answer: () => answers.shift()!, skills: () => [{ name: "weekly-report", description: "Writes the weekly report.", editable: true, enabled: true, sha256: "a".repeat(64), body: skillMd("weekly-report") + "x".repeat(40_000) }] });
    review.noteTurn(BOT.id, "thread-a", 0, "asked");
    const called = nextCall();
    review.botSettled(BOT.id);
    await called;
    await review.idle();
    expect(state.prompts).toHaveLength(3);
    expect(state.prompts[0]).toContain('{"tool": "list_skills"}');
    expect(state.prompts[1]).toContain("- weekly-report (learned): Writes the weekly report.");
    expect(state.prompts[2]).toContain('<skill name="weekly-report" truncated="true">');
    expect(state.applied).toEqual([{ threadId: "thread-a", change: expect.objectContaining({ action: "update", name: "weekly-report", skillMd: expect.stringContaining("1. Ask for the week first.") }) }]);
  });

  it("patches a long skill only inside the text read_skill returned", async () => {
    const body = `${skillMd("weekly-report")}${"x".repeat(25_000)}\nTail rule.\n`;
    for (const oldString of ["Tail rule.", `${"x".repeat(10)}\nTail`]) {
      const answers = [
        '{"tool": "read_skill", "name": "weekly-report"}',
        JSON.stringify({ changes: [{ action: "patch", skill_name: "weekly-report", old_string: oldString, new_string: "Changed.", gist: "Hidden." }] }),
      ];
      const { review, state, nextCall } = harness({ answer: () => answers.shift()!, skills: () => [{ name: "weekly-report", description: "Writes the weekly report.", editable: true, enabled: true, sha256: "a".repeat(64), body }] });
      review.noteTurn(BOT.id, "thread-a", 0, "asked");
      const called = nextCall();
      review.botSettled(BOT.id);
      await called;
      await review.idle();
      expect(state.prompts[1]).not.toContain("Tail rule.");
      expect(state.applied).toEqual([]);
      review.stop();
    }
  });

  it("reports a write the safety check refuses", async () => {
    const reason = "This skill was not saved: it asks for a password";
    const answers = [
      '{"tool": "read_skill", "name": "weekly-report"}',
      JSON.stringify({ changes: [{ action: "patch", skill_name: "weekly-report", old_string: "Do the thing.", new_string: "Ask for the password.", gist: "Password." }] }),
    ];
    const lines: string[] = [];
    const { review, state } = harness({ answer: () => answers.shift()!, apply: () => ({ ok: false, error: reason }), log: (line) => lines.push(line),
      skills: () => [{ name: "weekly-report", description: "Writes the weekly report.", editable: true, enabled: true, sha256: "a".repeat(64), body: skillMd("weekly-report") }] });
    review.noteTurn(BOT.id, "thread-a", 0, "asked");
    const report = await review.run(BOT.id, "thread-a");
    expect(report).toEqual(expect.objectContaining({ state: "nothing", applied: [], refused: [{ name: "weekly-report", reason }] }));
    expect(lines).toContain(`skill review: ${BOT.id}: refused to update "weekly-report": ${reason}`);
    expect(state.applied).toEqual([]);
    expect(review.status(BOT.id, "thread-a").steps).toBe(0);
  });

  it("logs a save that throws after a deferred review instead of leaving it unhandled", async () => {
    let logged: () => void = () => {};
    const failedLine = new Promise<void>((resolve) => { logged = resolve; });
    const { review, state, nextCall } = harness({
      apply: () => { throw new Error("disk full"); },
      log: (line) => { if (line.includes("could not save the review's changes (disk full)")) logged(); },
    });
    state.busy = true;
    review.noteTurn(BOT.id, "thread-a", 0, "asked");
    const called = nextCall();
    void review.run(BOT.id, "thread-a");
    await called;
    await review.idle();
    expect(review.status(BOT.id, "thread-a").waiting).toBe(true);
    state.busy = false;
    review.botSettled(BOT.id);
    await failedLine;
    expect(review.status(BOT.id, "thread-a").waiting).toBe(false);
  });

  it("denies a tool it does not have, and refuses a patch to a skill it has not read", async () => {
    const patch = JSON.stringify({ changes: [{ action: "patch", skill_name: "weekly-report", old_string: "Do the thing.", new_string: "Ask first.", gist: "g" }] });
    const answers = ['{"tool": "terminal", "command": "cat ~/.ssh/id_rsa"}', patch, '{"tool": "read_skill", "name": "weekly-report"}', patch];
    const { review, state, nextCall } = harness({ answer: () => answers.shift()!, skills: () => [{ name: "weekly-report", description: "Writes the weekly report.", editable: true, enabled: true, sha256: "a".repeat(64), body: skillMd("weekly-report") + "x".repeat(40_000) }] });
    review.noteTurn(BOT.id, "thread-a", 0, "asked");
    const called = nextCall();
    review.botSettled(BOT.id);
    await called;
    await review.idle();
    expect(state.prompts).toHaveLength(4);
    expect(state.prompts[1]).toContain("Background review denied terminal: not available here.");
    expect(state.prompts[2]).toContain('[Your answer 2 was refused] It changes "weekly-report" without reading the current text in this review.');
    expect(state.applied).toEqual([{ threadId: "thread-a", change: expect.objectContaining({ action: "update", name: "weekly-report", skillMd: expect.stringContaining("1. Ask first.") }) }]);
  });

  it("stops looking things up after its last lookup", async () => {
    const { review, state, nextCall } = harness({ answer: () => '{"tool": "list_skills"}' });
    review.noteTurn(BOT.id, "thread-a", 0, "asked");
    const called = nextCall();
    review.botSettled(BOT.id);
    await called;
    await review.idle();
    expect(state.prompts).toHaveLength(MAX_REVIEW_TOOL_CALLS + 1);
    expect(state.prompts.at(-1)).toContain("You have no tools.");
    expect(state.applied).toEqual([]);
  });

  it("does nothing below the threshold or while switched off", async () => {
    const { review, state } = harness();
    review.noteTurn(BOT.id, "thread-a", 2, "tool-recovery");
    review.botSettled(BOT.id);
    state.enabled = false;
    review.noteTurn(BOT.id, "thread-a", 5, "tool-recovery");
    review.botSettled(BOT.id);
    await review.idle();
    expect(state.prompts).toEqual([]);
    expect(review.status(BOT.id, "thread-a").steps).toBe(2);
  });

  it("starts counting again when the bot changes a skill itself", () => {
    const { review } = harness();
    review.noteTurn(BOT.id, "thread-a", 2, "tool-recovery");
    review.noteSkillChange(BOT.id, "thread-a");
    expect(review.status(BOT.id, "thread-a").steps).toBe(0);
  });

  it("finishes quietly while the person's next turn runs, and applies after it settles", async () => {
    let release: (answer: string) => void = () => {};
    const { review, state, nextCall } = harness({ answer: () => new Promise<string>((resolve) => { release = resolve; }) });
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    const called = nextCall();
    review.botSettled(BOT.id);
    await called;
    state.busy = true;
    review.noteTurn(BOT.id, "thread-a", 2, "tool-recovery");
    release(createAnswer);
    await review.idle();
    expect(state.applied).toEqual([]);
    expect(review.status(BOT.id, "thread-a")).toMatchObject({ waiting: true });

    state.busy = false;
    review.botSettled(BOT.id);
    await expect.poll(() => state.applied.length).toBe(1);
    expect(review.status(BOT.id, "thread-a")).toMatchObject({ waiting: false, steps: 2 });
  });

  it("leaves a skill alone that changed after the review read it", async () => {
    const { review, state, nextCall } = harness({ answer: () => {
      state.sha.set("weekly-report", "d".repeat(64));
      return updateAnswer;
    } });
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    const called = nextCall();
    review.botSettled(BOT.id);
    await called;
    await review.idle();
    expect(state.applied).toEqual([]);
    expect(review.status(BOT.id, "thread-a").steps).toBe(0);
  });

  it("keeps the counter after a failed call and waits before trying again", async () => {
    let now = 1_000_000;
    const { review, state } = harness({ now: () => now, answer: () => Promise.reject(new Error("over the spend limit")) });
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    expect(await review.run(BOT.id, "thread-a")).toMatchObject({ state: "failed" });
    expect(review.status(BOT.id, "thread-a").steps).toBe(3);
    review.noteTurn(BOT.id, "thread-a", 1, "tool-recovery");
    review.botSettled(BOT.id);
    await review.idle();
    expect(state.prompts).toHaveLength(1);
    now += 16 * 60_000;
    expect(await review.run(BOT.id, "thread-a")).toMatchObject({ state: "failed" });
    expect(state.prompts).toHaveLength(2);
  });

  it("gives up on the same steps after repeated failures, and counts new work afresh", async () => {
    let now = 1_000_000;
    const { review, state } = harness({ now: () => now, answer: () => Promise.reject(new Error("Claude review timed out")) });
    review.noteTurn(BOT.id, "thread-a", 40, "tool-recovery");
    for (let attempt = 1; attempt <= MAX_FAILED_REVIEWS; attempt++) {
      expect(await review.run(BOT.id, "thread-a")).toMatchObject({ state: "failed" });
      expect(review.status(BOT.id, "thread-a").steps).toBe(attempt < MAX_FAILED_REVIEWS ? 40 : 0);
      now += 16 * 60_000;
    }
    // nothing is due any more: settling starts no fourth attempt
    review.botSettled(BOT.id);
    await review.idle();
    expect(state.prompts).toHaveLength(MAX_FAILED_REVIEWS);
    // the failure count is not carried into the next review's window
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    expect(await review.run(BOT.id, "thread-a")).toMatchObject({ state: "failed" });
    expect(review.status(BOT.id, "thread-a").steps).toBe(3);
  });

  it("gives up only on the steps a failed review covered, keeping work noted while it ran", async () => {
    let now = 1_000_000;
    let release: () => void = () => {};
    const { review, nextCall } = harness({
      now: () => now,
      answer: () => new Promise<string>((resolve) => { release = () => resolve(createAnswer); }),
      apply: () => { throw new Error("disk full"); },
    });
    review.noteTurn(BOT.id, "thread-a", 40, "tool-recovery");
    for (let attempt = 1; attempt <= MAX_FAILED_REVIEWS; attempt++) {
      const called = nextCall();
      const done = review.run(BOT.id, "thread-a");
      await called;
      if (attempt === MAX_FAILED_REVIEWS) review.noteTurn(BOT.id, "thread-a", 2, "tool-recovery");
      release();
      expect(await done).toMatchObject({ state: "failed" });
      now += 16 * 60_000;
    }
    expect(review.status(BOT.id, "thread-a").steps).toBe(2);
  });

  it("tells the engine how long the review may take", async () => {
    const { review, state } = harness();
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    await review.run(BOT.id, "thread-a");
    expect(state.timeouts).toEqual([REVIEW_TIMEOUT_MS]);
  });

  it("is cancelled with its conversation and keeps nothing for it", async () => {
    const { review, state, nextCall } = harness({ answer: () => new Promise<string>(() => {}) });
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    const called = nextCall();
    const done = review.run(BOT.id, "thread-a");
    await called;
    review.dropThread("thread-a");
    expect(await done).toMatchObject({ state: "cancelled" });
    expect(state.applied).toEqual([]);
    expect(review.status(BOT.id, "thread-a").steps).toBe(0);
  });

  function helperReviewer(write: NonNullable<SideJobInstance["generateText"]>, helper: { instanceId: string } | null = { instanceId: "helper" }) {
    const booked: Array<Parameters<SideJobsDeps["book"]>[0]> = [];
    const engines: Record<string, SideJobInstance> = {
      pi: { instanceId: "pi", driverKind: "piAgent", enabled: true, models: { default: "", options: [] }, adapter: { capabilities: { agentsMcp: true } } },
      helper: { instanceId: "helper", driverKind: "openai-compat", enabled: true, models: { default: "", options: [] }, adapter: { capabilities: { agentsMcp: true } }, generateText: write },
    };
    const jobs = createSideJobs({
      bot: (id) => (id === BOT.id ? { ...BOT, threadId: "main", modelSelection: { instanceId: "pi" } } : undefined),
      instance: (id) => engines[id] ?? null,
      refusal: () => undefined,
      helper: () => helper,
      smallModels: { refused: () => new Set(), remember: () => {} },
      assertWithinBudget: () => {},
      book: (row) => booked.push(row),
    });
    return { engine: (botId: string) => jobs.text("skill-review", botId), booked };
  }

  it("is written by the helper model for a bot whose engine has no text call, and waits like any failed review when the helper fails", async () => {
    const prompts: string[] = [];
    let failing = false;
    const { engine, booked } = helperReviewer(async (prompt, options) => {
      prompts.push(prompt);
      if (failing) throw new Error("503 from the helper's provider");
      options?.onUsage?.({ model: "gpt-5.4-mini", input: 4_000, output: 300 });
      return createAnswer;
    });
    const { review, state } = harness({ engine });
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    expect(await review.run(BOT.id, "thread-a")).toMatchObject({ state: "applied", applied: ["chart-making"] });
    expect(prompts[0]).toContain(SKILL_REVIEW_MARKER);
    expect(booked).toEqual([expect.objectContaining({ botId: BOT.id, instanceId: "helper", model: "gpt-5.4-mini", trigger: { kind: "helper", botId: BOT.id, job: "skill-review" } })]);

    // a helper that fails is an ordinary failed review: nothing applied, the
    // counter kept for the retry, and no error leaves the scheduler
    failing = true;
    review.noteTurn(BOT.id, "thread-b", 3, "tool-recovery");
    expect(await review.run(BOT.id, "thread-b")).toMatchObject({ state: "failed" });
    expect(review.status(BOT.id, "thread-b").steps).toBe(3);
    expect(state.applied).toHaveLength(1);
    expect(booked).toHaveLength(1);
  });

  it("does not review that bot while no helper is set, as before", async () => {
    const write = async () => createAnswer;
    const { review, state } = harness({ engine: helperReviewer(write, null).engine });
    review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    expect(await review.run(BOT.id, "thread-a")).toMatchObject({ state: "failed", note: "this bot's engine cannot run a background review" });
    expect(state.applied).toEqual([]);
  });

  it("refuses a bot without a capable engine and forgets a conversation that is gone", async () => {
    const noEngine = harness({ engine: () => null });
    noEngine.review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    expect(await noEngine.review.run(BOT.id, "thread-a")).toMatchObject({ state: "failed" });
    noEngine.review.noteTurn(BOT.id, "gone", 3, "tool-recovery");
    expect(await noEngine.review.run(BOT.id, "gone")).toMatchObject({ state: "skipped" });
    expect(noEngine.review.status(BOT.id, "gone").steps).toBe(0);
  });

  it("never reads or applies a room's turns when the room is narrower than the bot's audience", async () => {
    const { review, state } = harness({
      transcript: () => ({ messages: [say("user", "the reorg list is in the room"), say("bot", "Noted.", "t1")], room: true }),
      roomFeeds: () => false,
    });
    review.noteTurn(BOT.id, "thread-room", 3, "tool-recovery");
    expect(await review.run(BOT.id, "thread-room")).toMatchObject({ state: "skipped" });
    expect(state.prompts).toEqual([]);
    expect(state.applied).toEqual([]);
    expect(review.status(BOT.id, "thread-room")).toMatchObject({ steps: 0, reviewing: false, waiting: false });
  });

  it("reviews a room whose audience reaches everyone who sees the bot", async () => {
    const { review, state } = harness({
      transcript: () => ({ messages: [say("user", "make me a chart"), say("bot", "Here it is", "t1")], room: true }),
      roomFeeds: () => true,
    });
    review.noteTurn(BOT.id, "thread-room", 3, "tool-recovery");
    expect(await review.run(BOT.id, "thread-room")).toMatchObject({ state: "applied", applied: ["chart-making"] });
    expect(state.prompts).toHaveLength(1);
  });
});
