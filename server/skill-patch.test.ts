import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { applyStagedSkillWrite, readSkillFile, stageSkillWrite } from "./skills.ts";
import { holdsPersonRules, markPersonRules, patchSkillText, PERSON_RULE_SOURCE, personRuleSkillFor, sameTask, skillWriteRequest } from "./skill-patch.ts";
import { parseSkillReview, shownSkills } from "./skill-review.ts";

const RECAP = [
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
].join("\n");

describe("patchSkillText", () => {
  it("replaces one exact, unique passage and keeps every other byte", () => {
    const patched = patchSkillText(RECAP, "4. A due date on every action item.\n", "4. A due date on every action item.\n5. Risks last.\n");
    expect(patched).toEqual({ skillMd: RECAP.replace("4. A due date on every action item.\n", "4. A due date on every action item.\n5. Risks last.\n") });
  });

  it("refuses a passage that is missing, repeated, empty or unchanged", () => {
    expect(patchSkillText(RECAP, "Risks first.", "x")).toEqual({ error: expect.stringContaining("not in the current SKILL.md") });
    expect(patchSkillText(RECAP, "recaps", "x")).toEqual({ error: expect.stringContaining("matches exactly once") });
    expect(patchSkillText(`${RECAP}Decisions first.\n`, "Decisions first.", "x")).toEqual({ error: "old_string appears 2 times in SKILL.md. Include more of the text around it so it matches exactly once." });
    expect(patchSkillText(RECAP, "", "x")).toEqual({ error: expect.stringContaining("needs old_string") });
    expect(patchSkillText(RECAP, "Decisions first.", "Decisions first.")).toEqual({ error: expect.stringContaining("nothing would change") });
  });

  it("checks the patched file again: no rename, no broken frontmatter", () => {
    expect(patchSkillText(RECAP, "name: meeting-recaps", "name: recaps")).toEqual({ error: 'a patch cannot rename the skill: its name must stay "meeting-recaps".' });
    expect(patchSkillText(RECAP, "description: Use when writing meeting recaps.\n", "")).toEqual({ error: expect.stringContaining("the patched SKILL.md is not valid") });
  });
});

describe("the person-rule mark", () => {
  it("sets source: person-rule once, replacing any other source line", () => {
    const marked = markPersonRules(RECAP);
    expect(holdsPersonRules(RECAP)).toBe(false);
    expect(holdsPersonRules(marked)).toBe(true);
    expect(markPersonRules(marked)).toBe(marked);
    expect(marked).toContain(`description: Use when writing meeting recaps.\nsource: ${PERSON_RULE_SOURCE}\n---`);
    expect(markPersonRules(RECAP.replace("---\n\n", "source: web\n---\n\n")).match(/^source:/gm)).toEqual(["source:"]);
  });
});

const mdOf = (request: Record<string, unknown>) => String(request.skill_md);

describe("skillWriteRequest", () => {
  const read = (files: Record<string, string>) => (name: string) => files[name] ?? null;

  it("turns a patch into the update it amounts to, with the conversation as its source", () => {
    const request = skillWriteRequest({ action: "patch", skill_name: "meeting-recaps", old_string: "4. A due date on every action item.", new_string: "4. A due date on every action item.\n5. Risks last." }, read({ "meeting-recaps": RECAP }));
    expect(request).toMatchObject({ action: "update", skill_name: "meeting-recaps", source: "conversation" });
    expect(mdOf(request)).toContain("5. Risks last.");
  });

  it("records the text an update was built from, so staging can refuse a skill that changed since", () => {
    const patched = skillWriteRequest({ action: "patch", skill_name: "meeting-recaps", old_string: "4. A due date on every action item.", new_string: "4. A due date on every action item.\n5. Risks last." }, read({ "meeting-recaps": RECAP }));
    expect(patched).toMatchObject({ base_sha256: createHash("sha256").update(RECAP).digest("hex") });
    expect(skillWriteRequest({ action: "create", skill_md: RECAP, source: "conversation" }, read({}))).not.toHaveProperty("base_sha256");
  });

  it("names what a patch is missing", () => {
    expect(skillWriteRequest({ action: "patch", old_string: "a", new_string: "b" }, read({}))).toEqual({ patchError: expect.stringContaining("needs skill_name") });
    expect(skillWriteRequest({ action: "patch", skill_name: "nope", old_string: "a", new_string: "b" }, read({}))).toEqual({ patchError: expect.stringContaining('no skill named "nope"') });
    expect(skillWriteRequest({ action: "patch", skill_name: "meeting-recaps", old_string: "zzz", new_string: "b" }, read({ "meeting-recaps": RECAP }))).toEqual({ patchError: expect.stringContaining("Read the file again") });
  });

  it("marks a skill of the person's rules and keeps the mark on every later change", () => {
    const created = skillWriteRequest({ action: "create", skill_md: RECAP, source: "conversation", person_rules: true }, read({}));
    expect(holdsPersonRules(mdOf(created))).toBe(true);
    const current = markPersonRules(RECAP);
    const rewritten = skillWriteRequest({ action: "update", skill_name: "meeting-recaps", skill_md: RECAP.replace("Decisions", "Outcomes"), source: "conversation" }, read({ "meeting-recaps": current }));
    expect(holdsPersonRules(mdOf(rewritten))).toBe(true);
    const patched = skillWriteRequest({ action: "patch", skill_name: "meeting-recaps", old_string: "2. Then next steps.", new_string: "2. Then next steps, each with an owner." }, read({ "meeting-recaps": current }));
    expect(holdsPersonRules(mdOf(patched))).toBe(true);
    expect(skillWriteRequest({ action: "create", skill_md: RECAP, source: "conversation" }, read({}))).toMatchObject({ skill_md: RECAP });
  });

  it("marks a skill the bot patches, so a later review cannot rewrite the correction", () => {
    const patched = skillWriteRequest({ action: "patch", skill_name: "meeting-recaps", old_string: "2. Then next steps.", new_string: "2. Then next steps.\n2b. Risks last." }, read({ "meeting-recaps": RECAP }));
    const skillMd = mdOf(patched);
    expect(holdsPersonRules(skillMd)).toBe(true);
    const skills = [{ name: "meeting-recaps", description: "Use when writing meeting recaps.", editable: true, enabled: true, sha256: "a".repeat(64), body: skillMd }];
    const rewrite = JSON.stringify({ changes: [{ action: "update", skill_name: "meeting-recaps", skill_md: RECAP.replace("2. Then next steps.\n", "") }] });
    expect(parseSkillReview(rewrite, skills, shownSkills(skills, "").shown).changes).toEqual([]);
  });

  it("leaves every other action alone", () => {
    const body = { action: "enable", skill_name: "meeting-recaps" };
    expect(skillWriteRequest(body, read({}))).toBe(body);
  });
});

describe("create refuses a name that exists and points to patch", () => {
  it("names patch and the skill in the refusal", () => {
    const bot = `patch-bot-${Math.random().toString(36).slice(2, 10)}`;
    const staged = stageSkillWrite(bot, { action: "create", files: [{ path: "SKILL.md", content: RECAP }], source: "learn:conversation" });
    if ("error" in staged) throw new Error(staged.error);
    expect(applyStagedSkillWrite(bot, staged.id)).not.toHaveProperty("error");
    expect(stageSkillWrite(bot, { action: "create", files: [{ path: "SKILL.md", content: RECAP }], source: "learn:conversation" })).toEqual({
      error: 'a skill named "meeting-recaps" already exists: change it with action "patch" (or "update") and skill_name "meeting-recaps", or choose a different name for a separate skill',
    });
    const request = skillWriteRequest({ action: "patch", skill_name: "meeting-recaps", old_string: "4. A due date on every action item.", new_string: "4. A due date on every action item.\n5. Risks last." }, (name) => readSkillFile(bot, name));
    if ("patchError" in request) throw new Error(request.patchError);
    const update = stageSkillWrite(bot, { action: "update", targetName: "meeting-recaps", files: [{ path: "SKILL.md", content: mdOf(request) }], source: "learn:conversation" });
    if ("error" in update) throw new Error(update.error);
    expect(applyStagedSkillWrite(bot, update.id)).not.toHaveProperty("error");
    expect(readSkillFile(bot, "meeting-recaps")).toBe(markPersonRules(RECAP.replace("4. A due date on every action item.", "4. A due date on every action item.\n5. Risks last.")));
  });
});

describe("a second skill for a task the person's rules already cover", () => {
  const recap = { name: "meeting-recaps", description: "Use when writing meeting recaps." };
  const skillMd = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

  it("is the same task by a same or near-same name, or by the same Use when", () => {
    expect(sameTask(recap, { name: "meeting-recap", description: "Formats recaps." })).toBe(true);
    expect(sameTask(recap, { name: "recaps-of-meetings", description: "Formats recaps." })).toBe(true);
    expect(sameTask(recap, { name: "meeting-recap-format", description: "Formats recaps." })).toBe(true);
    expect(sameTask(recap, { name: "client-meeting-recaps", description: "Formats recaps." })).toBe(true);
    expect(sameTask(recap, { name: "meeting-summaries", description: "Use when writing a meeting recap." })).toBe(true);
    expect(sameTask(recap, { name: "meeting-agendas", description: "Use when writing meeting agendas." })).toBe(false);
    expect(sameTask(recap, { name: "weekly-report", description: "Use when writing the weekly report." })).toBe(false);
    expect(sameTask({ name: "email", description: "Use when writing emails." }, { name: "email-newsletter", description: "Sends the newsletter." })).toBe(false);
  });

  it("is found only among skills holding the person's own rules", () => {
    const held = markPersonRules(RECAP);
    expect(personRuleSkillFor(skillMd("meeting-recap-format", "Formats recaps."), [held])).toBe("meeting-recaps");
    expect(personRuleSkillFor(skillMd("meeting-recap-format", "Formats recaps."), [RECAP])).toBeNull();
    expect(personRuleSkillFor(skillMd("weekly-report", "Use when writing the weekly report."), [held])).toBeNull();
  });

  it("is refused when the bot creates it in a turn, pointing to a patch of the person's skill", () => {
    const held = markPersonRules(RECAP);
    expect(skillWriteRequest({ action: "create", skill_md: skillMd("meeting-summaries", "Use when writing meeting recaps."), source: "conversation" }, () => null, () => [held]))
      .toEqual({ patchError: '"meeting-recaps" already holds the person\'s own rules for this kind of task: change it with action "patch" and skill_name "meeting-recaps" instead of creating a second skill.' });
    expect(skillWriteRequest({ action: "create", skill_md: skillMd("weekly-report", "Use when writing the weekly report."), source: "conversation" }, () => null, () => [held]))
      .toMatchObject({ action: "create" });
    expect(skillWriteRequest({ action: "import", source: "owner/repo" }, () => null, () => [held])).toMatchObject({ action: "import" });
  });
});
