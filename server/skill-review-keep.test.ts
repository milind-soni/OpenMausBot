import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LEARN_SOURCE_PREFIX } from "./skill-learn.ts";
import { markPersonRules } from "./skill-patch.ts";
import {
  createSkillReview,
  keptSkills,
  parseSkillReview,
  REVIEW_NOTES_HEADING,
  REVIEW_SOURCE,
  shownSkills,
  skillReviewPrompt,
  withReviewNote,
  type ReviewChange,
  type ReviewMessage,
  type ReviewSkill,
} from "./skill-review.ts";

const BOT = { id: "bot-1", name: "Scout" };
const RECAP = markPersonRules([
  "---",
  "name: meeting-recaps",
  "description: Use when writing meeting recaps.",
  "---",
  "",
  "# Meeting recaps",
  "",
  "## Rules (the person's own words)",
  "1. Decisions first.",
  "2. Then next steps.",
  "3. Who is doing what.",
  "4. A due date on every action item.",
  "",
].join("\n"));
const WEEKLY = "---\nname: weekly-report\ndescription: Use when writing the weekly report.\n---\n\n# Weekly report\n\n## Procedure\n1. Ask for the week.\n";
const LOOSE = "---\nname: meeting-recaps\ndescription: Use when writing meeting recaps.\n---\n\n# Meeting recaps\n\nThe person likes structured recaps.\n";

const skills: ReviewSkill[] = [
  { name: "meeting-recaps", description: "Use when writing meeting recaps.", editable: true, enabled: true, sha256: "a".repeat(64), body: RECAP },
  { name: "weekly-report", description: "Use when writing the weekly report.", editable: true, enabled: true, sha256: "b".repeat(64), body: WEEKLY },
];
const receipt = (name: string, source: string, action: "create" | "update" = "create"): ReviewMessage => ({
  role: "bot", kind: "options",
  card: { title: "", subtitle: "", options: [], answered: "allow", skillRequest: { version: 1, requestId: "r", botId: BOT.id, threadId: "t", stagedId: "s", action, name, gist: "", source, warnings: [], createdAt: 0 } },
} as ReviewMessage);

describe("skills the review may only add a note to", () => {
  it("are the ones holding the person's rules and the ones the bot wrote itself in the conversation", () => {
    const messages = [
      receipt("weekly-report", `${LEARN_SOURCE_PREFIX}conversation`, "update"),
      receipt("charts", `${LEARN_SOURCE_PREFIX}${REVIEW_SOURCE}`),
    ];
    expect([...keptSkills(skills, messages, BOT.id)].sort()).toEqual(["meeting-recaps", "weekly-report"]);
    expect([...keptSkills(skills, [receipt("weekly-report", `${LEARN_SOURCE_PREFIX}${REVIEW_SOURCE}`, "update")], BOT.id)]).toEqual(["meeting-recaps"]);
  });

  it("are tagged note only in the prompt, which keeps the person's words and no longer presses for a change", () => {
    const prompt = skillReviewPrompt({ botName: BOT.name, transcript: "Person: recap this meeting", skills, kept: new Set(["meeting-recaps"]) });
    expect(prompt).toContain("meeting-recaps (learned, the person's own rules or written in this conversation: note only)");
    expect(prompt).toContain("weekly-report (learned, may update)");
    expect(prompt).toContain(`answer {"action": "note", "skill_name": "its name", "note": "one line"} instead: that line is added under a separate "${REVIEW_NOTES_HEADING}" heading`);
    expect(prompt).toContain("Keep every line that is still right, and every rule, list, order and required field in it word for word");
    expect(prompt).toContain("A rule the person stated (a required order, section or field, \"from now on…\") stays in their own words, exactly as they said it.");
    expect(prompt).not.toContain("quoted text from the person as content");
    expect(prompt).not.toContain("A review that changes nothing is a missed lesson");
    expect(prompt).not.toContain("CLASS-LEVEL");
  });
});

describe("parsing a review of a kept skill", () => {
  const { shown } = shownSkills(skills, "");

  it("drops a rewrite of a skill holding the person's rules, even when nothing else marked it", () => {
    const answer = JSON.stringify({ changes: [{ action: "update", skill_name: "meeting-recaps", skill_md: LOOSE, gist: "Simplified." }] });
    expect(parseSkillReview(answer, skills, shown).changes).toEqual([]);
  });

  it("drops a rewrite of a skill the bot wrote in the conversation", () => {
    const rewrite = WEEKLY.replace("Ask for the week.", "Write it.");
    const answer = JSON.stringify({ changes: [{ action: "update", skill_name: "weekly-report", skill_md: rewrite }] });
    expect(parseSkillReview(answer, skills, shown, new Set(["weekly-report"])).changes).toEqual([]);
    expect(parseSkillReview(answer, skills, shown).changes).toEqual([expect.objectContaining({ name: "weekly-report", skillMd: rewrite })]);
  });

  it("turns a note into an update that keeps every line and adds one under its own heading", () => {
    const answer = JSON.stringify({ changes: [{ action: "note", skill_name: "meeting-recaps", note: "Recaps of calls with  clients\nalso list open questions." }] });
    const [change] = parseSkillReview(answer, skills, shown).changes;
    expect(change).toEqual({ action: "update", name: "meeting-recaps", baseSha256: "a".repeat(64), gist: expect.stringContaining("Review note"),
      skillMd: `${RECAP.trimEnd()}\n\n${REVIEW_NOTES_HEADING}\n\n- Recaps of calls with clients also list open questions.\n` });
    expect(change!.skillMd.startsWith(RECAP.trimEnd())).toBe(true);
    expect(withReviewNote(change!.skillMd, "Second note.")).toBe(`${change!.skillMd}- Second note.\n`);
  });
});

describe("a review that would create a second skill for the person's task", () => {
  const { shown } = shownSkills(skills, "");
  const create = (name: string, description: string, gist = "") => JSON.stringify({ changes: [{ action: "create", gist,
    skill_md: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nThe person likes structured recaps.\n` }] });

  it("adds a note to the person's skill instead, by a near-same name or the same Use when", () => {
    for (const answer of [create("meeting-recap-format", "Formats recaps.", "Recaps list open questions."), create("meeting-summaries", "Use when writing meeting recaps.", "Recaps list open questions.")]) {
      expect(parseSkillReview(answer, skills, shown).changes).toEqual([{ action: "update", name: "meeting-recaps", baseSha256: "a".repeat(64),
        gist: "Review note: Recaps list open questions.", skillMd: `${RECAP.trimEnd()}\n\n${REVIEW_NOTES_HEADING}\n\n- Recaps list open questions.\n` }]);
    }
  });

  it("still creates a skill for another kind of task", () => {
    expect(parseSkillReview(create("chart-making", "Use when making charts."), skills, shown).changes).toEqual([expect.objectContaining({ action: "create", name: "chart-making" })]);
  });
});

describe("the scheduler around a skill the bot wrote in its turn", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-skill-review-keep-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function harness(answer: string) {
    const state = { prompts: [] as string[], applied: [] as ReviewChange[], messages: [] as ReviewMessage[] };
    const review = createSkillReview({
      enabled: () => true,
      threshold: () => 3,
      bot: (id) => (id === BOT.id ? BOT : undefined),
      engine: () => ({ generateText: async (prompt) => { state.prompts.push(prompt); return answer; } }),
      busy: () => false,
      transcript: () => ({ messages: state.messages, room: false }),
      skills: () => skills,
      currentSha: (_botId, name) => skills.find((skill) => skill.name === name)?.sha256 ?? null,
      apply: (_botId, threadId, change) => {
        state.applied.push(change);
        review.noteSkillChange(BOT.id, threadId);
        return { ok: true };
      },
      statePath: join(dir, "skill-review.json"),
      settleDelayMs: 0,
    });
    return { review, state };
  }

  it("does not count the turn in which the bot changed a skill, then counts the next one", async () => {
    const { review, state } = harness(JSON.stringify({ changes: [] }));
    review.noteSkillChange(BOT.id, "thread-a");
    review.noteTurn(BOT.id, "thread-a", 12, "tool-recovery");
    review.botSettled(BOT.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await review.idle();
    expect(review.status(BOT.id, "thread-a").steps).toBe(0);
    expect(state.prompts).toEqual([]);
    review.noteTurn(BOT.id, "thread-a", 2, "tool-recovery");
    expect(review.status(BOT.id, "thread-a").steps).toBe(2);
  });

  it("never applies a watered-down rewrite of the person's rules, and counts the next turn after its own change", async () => {
    const rewrite = harness(JSON.stringify({ changes: [{ action: "update", skill_name: "meeting-recaps", skill_md: LOOSE }] }));
    rewrite.review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    expect(await rewrite.review.run(BOT.id, "thread-a")).toMatchObject({ state: "nothing", applied: [] });
    expect(rewrite.state.applied).toEqual([]);

    const note = harness(JSON.stringify({ changes: [{ action: "note", skill_name: "meeting-recaps", note: "Client calls also list open questions." }] }));
    note.review.noteTurn(BOT.id, "thread-a", 3, "tool-recovery");
    expect(await note.review.run(BOT.id, "thread-a")).toMatchObject({ state: "applied", applied: ["meeting-recaps"] });
    expect(note.state.applied[0]!.skillMd.startsWith(RECAP.trimEnd())).toBe(true);
    note.review.noteTurn(BOT.id, "thread-a", 2, "tool-recovery");
    expect(note.review.status(BOT.id, "thread-a").steps).toBe(2);
  });
});
