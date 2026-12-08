import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// config.ts resolves DATA_DIR at import time; isolate before importing.
process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "omb-department-skills-"));

const library = await import("./skill-library.ts");
const skills = await import("./skills.ts");
const sections = await import("./section-context.ts");
const { DEPARTMENT_SKILLS_FILE, readDepartmentSkills } = await import("./department-skills.ts");
const { restoreBotSkillsFromLibrary } = await import("./skills-library-migration.ts");
const { createSkillsLibraryHost } = await import("./host/skills-library.ts");
type AppConfig = import("./config.ts").AppConfig;
type BotRecord = import("./store.ts").BotRecord;
type Store = import("./store.ts").Store;

const SKILL = (name: string) => `---\nname: ${name}\ndescription: How this team files an expense.\n---\n\n# ${name}\n\nFile it.\n`;
let sequence = 0;
const unique = (prefix: string) => `${prefix}-${++sequence}`;
const department = (prefix: string) => {
  const name = unique(prefix);
  sections.ensureSections([name]);
  return name;
};
const librarySkill = (prefix: string) => {
  const name = unique(prefix);
  expect(library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" })).not.toHaveProperty("error");
  return name;
};
const departmentsOf = (name: string, root = library.skillsLibraryRoot()) => readDepartmentSkills(root).withSkill(name);
const names = (bot: Parameters<typeof skills.resolveBotSkills>[0], assigned: string[] = []) =>
  skills.resolveBotSkills(bot, assigned).map((skill) => skill.name);

describe("department library skills", () => {
  it("reaches every bot in the department, including one that joins later, and no bot outside it", () => {
    const sales = department("sales");
    const ops = department("ops");
    const name = librarySkill("expense");
    expect(library.setLibrarySkillDepartments(name, [sales])).toEqual({ departments: [sales] });

    expect(names({ id: unique("member"), section: sales })).toContain(name);
    expect(names({ id: unique("joined-later"), section: sales })).toContain(name);
    expect(names({ id: unique("other"), section: ops })).not.toContain(name);
    expect(names({ id: unique("general") })).not.toContain(name);
    expect(skills.resolveBotSkills({ id: unique("member"), section: sales }, []).find((skill) => skill.name === name)).toMatchObject({ via: "department" });
  });

  it("leaves with the bot, and an explicit assignment outlives the move", () => {
    const sales = department("sales");
    const ops = department("ops");
    const name = librarySkill("leave");
    library.setLibrarySkillDepartments(name, [sales]);
    const bot = unique("mover");

    expect(names({ id: bot, section: sales })).toContain(name);
    expect(names({ id: bot, section: ops })).not.toContain(name);
    expect(names({ id: bot, section: ops }, [name])).toContain(name);
  });

  it("lets one bot opt out while its teammates keep the skill; an assignment still wins", () => {
    const sales = department("sales");
    const name = librarySkill("opt-out");
    library.setLibrarySkillDepartments(name, [sales]);
    const bot = { id: unique("quiet"), section: sales };
    const mate = { id: unique("mate"), section: sales };

    expect(library.unassignLibrarySkill(bot, name, [])).toEqual({ unassigned: true });
    expect(names(bot)).not.toContain(name);
    expect(names(mate)).toContain(name);
    expect(skills.listBotSkillsWithOrigin(bot, []).library.map((skill) => skill.name)).toContain(name);
    expect(names(bot, [name])).toContain(name);
  });

  it("follows a department rename, and a deleted department's grant never reaches a new one of the same name", () => {
    const before = department("renamed");
    const after = unique("renamed-to");
    const name = librarySkill("rename-dept");
    library.setLibrarySkillDepartments(name, [before]);

    sections.changeEmptySection(before, after);
    expect(names({ id: unique("bot"), section: after })).toContain(name);
    expect(departmentsOf(name)).toEqual([after]);

    sections.changeEmptySection(after, null);
    sections.ensureSections([after]);
    expect(names({ id: unique("bot"), section: after })).not.toContain(name);
    expect(departmentsOf(name)).toEqual([]);
  });

  it("gives an older department without a key its own before granting", () => {
    const legacy = unique("legacy");
    const file = JSON.parse(readFileSync(sections.SECTION_CONTEXTS_FILE, "utf8")) as { sections: string[] };
    writeFileSync(sections.SECTION_CONTEXTS_FILE, JSON.stringify({ ...file, sections: [...file.sections, legacy] }));
    expect(sections.departmentKeys().has(legacy)).toBe(false);
    const name = librarySkill("legacy-skill");

    expect(library.setLibrarySkillDepartments(name, [legacy])).toEqual({ departments: [legacy] });
    expect(names({ id: unique("bot"), section: legacy })).toContain(name);
  });

  it("refuses an unknown department or skill and changes nothing", () => {
    const sales = department("sales");
    const name = librarySkill("refuse");
    library.setLibrarySkillDepartments(name, [sales]);

    const legacy = unique("legacy-untouched");
    const file = JSON.parse(readFileSync(sections.SECTION_CONTEXTS_FILE, "utf8")) as { sections: string[] };
    writeFileSync(sections.SECTION_CONTEXTS_FILE, JSON.stringify({ ...file, sections: [...file.sections, legacy] }));
    const before = readFileSync(sections.SECTION_CONTEXTS_FILE, "utf8");

    expect(library.setLibrarySkillDepartments(name, [legacy, unique("nowhere")])).toHaveProperty("error");
    expect(readFileSync(sections.SECTION_CONTEXTS_FILE, "utf8")).toBe(before);
    expect(library.setLibrarySkillDepartments(name, [""])).toHaveProperty("error");
    expect(library.setLibrarySkillDepartments(unique("missing"), [sales])).toEqual({ absent: true });
    expect(departmentsOf(name)).toEqual([sales]);
    expect(library.setLibrarySkillDepartments(name, [])).toEqual({ departments: [] });
    expect(names({ id: unique("bot"), section: sales })).not.toContain(name);
  });

  it("grants nothing from a file it cannot read, and refuses to overwrite it", () => {
    const sales = department("sales");
    const name = librarySkill("damaged");
    library.setLibrarySkillDepartments(name, [sales]);
    const path = join(library.skillsLibraryRoot(), DEPARTMENT_SKILLS_FILE);
    const good = readFileSync(path, "utf8");
    writeFileSync(path, "{ not json");
    try {
      expect(names({ id: unique("bot"), section: sales })).not.toContain(name);
      const legacy = unique("legacy-while-damaged");
      const file = JSON.parse(readFileSync(sections.SECTION_CONTEXTS_FILE, "utf8")) as { sections: string[] };
      writeFileSync(sections.SECTION_CONTEXTS_FILE, JSON.stringify({ ...file, sections: [...file.sections, legacy] }));
      const departmentsBefore = readFileSync(sections.SECTION_CONTEXTS_FILE, "utf8");
      expect(library.setLibrarySkillDepartments(name, [legacy])).toHaveProperty("error");
      expect(readFileSync(path, "utf8")).toBe("{ not json");
      expect(readFileSync(sections.SECTION_CONTEXTS_FILE, "utf8")).toBe(departmentsBefore);
    } finally {
      writeFileSync(path, good);
    }
  });

  it("treats a file with an invalid skill name as damaged", () => {
    const sales = department("sales");
    const name = librarySkill("strict");
    library.setLibrarySkillDepartments(name, [sales]);
    const path = join(library.skillsLibraryRoot(), DEPARTMENT_SKILLS_FILE);
    const good = readFileSync(path, "utf8");
    const key = sections.departmentKeys().get(sales)!;
    const bad = JSON.stringify({ ...JSON.parse(good), [key]: [name, "Not A Skill"] });
    writeFileSync(path, bad);
    try {
      expect(names({ id: unique("bot"), section: sales })).not.toContain(name);
      expect(library.setLibrarySkillDepartments(name, [])).toHaveProperty("error");
      expect(readFileSync(path, "utf8")).toBe(bad);
    } finally {
      writeFileSync(path, good);
    }
  });

  it("refuses a skill rename while the department file is invalid, and leaves it as it is", () => {
    const from = librarySkill("rename-blocked");
    const path = join(library.skillsLibraryRoot(), DEPARTMENT_SKILLS_FILE);
    const good = readFileSync(path, "utf8");
    const bad = JSON.stringify({ ...JSON.parse(good), broken: 42, other: [from] });
    writeFileSync(path, bad);
    try {
      const sha256 = library.readSkillLibraryIndex()[from]!.sha256;
      expect(library.renameLibrarySkill({ from, to: unique("rename-target"), expectSha256: sha256 })).toHaveProperty("error");
      expect(readFileSync(path, "utf8")).toBe(bad);
      expect(library.readSkillLibraryIndex()[from]).toBeDefined();
    } finally {
      writeFileSync(path, good);
    }
  });

  it("checks an own __proto__ entry like any other", () => {
    const sales = department("sales");
    const name = librarySkill("proto-damaged");
    library.setLibrarySkillDepartments(name, [sales]);
    const path = join(library.skillsLibraryRoot(), DEPARTMENT_SKILLS_FILE);
    const good = readFileSync(path, "utf8");
    const bad = JSON.stringify({ ...JSON.parse(good), ["__proto__"]: "not a list" });
    writeFileSync(path, bad);
    try {
      expect(names({ id: unique("bot"), section: sales })).not.toContain(name);
      expect(library.setLibrarySkillDepartments(name, [])).toHaveProperty("error");
      const sha256 = library.readSkillLibraryIndex()[name]!.sha256;
      expect(library.renameLibrarySkill({ from: name, to: unique("proto-target"), expectSha256: sha256 })).toHaveProperty("error");
      expect(readFileSync(path, "utf8")).toBe(bad);
    } finally {
      writeFileSync(path, good);
    }
  });

  it("keeps a valid own __proto__ entry through a skill rename", () => {
    const sales = department("sales");
    const from = librarySkill("proto-rename");
    const to = unique("proto-renamed");
    library.setLibrarySkillDepartments(from, [sales]);
    const path = join(library.skillsLibraryRoot(), DEPARTMENT_SKILLS_FILE);
    const good = readFileSync(path, "utf8");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(good), ["__proto__"]: [from] }));
    try {
      const sha256 = library.readSkillLibraryIndex()[from]!.sha256;
      expect(library.renameLibrarySkill({ from, to, expectSha256: sha256 })).toMatchObject({ name: to });
      const after = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      expect(Object.hasOwn(after, "__proto__")).toBe(true);
      expect(after["__proto__"]).toEqual([to]);
      expect(departmentsOf(to)).toEqual([sales]);
    } finally {
      const after = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      delete after["__proto__"];
      writeFileSync(path, JSON.stringify(after));
    }
  });

  it("handles a department whose name is a built-in object property", () => {
    const file = JSON.parse(readFileSync(sections.SECTION_CONTEXTS_FILE, "utf8")) as { sections: string[] };
    writeFileSync(sections.SECTION_CONTEXTS_FILE, JSON.stringify({ ...file, sections: [...file.sections, "constructor"] }));
    const name = librarySkill("builtin-name");

    expect(names({ id: unique("bot"), section: "constructor" })).not.toContain(name);
    expect(library.setLibrarySkillDepartments(name, ["constructor"])).toEqual({ departments: ["constructor"] });
    expect(names({ id: unique("bot"), section: "constructor" })).toContain(name);
    expect(departmentsOf(name)).toEqual(["constructor"]);
  });

  it("keeps the department's grant when the skill is renamed", () => {
    const sales = department("sales");
    const from = librarySkill("before-rename");
    const to = unique("after-rename");
    library.setLibrarySkillDepartments(from, [sales]);
    const sha256 = library.readSkillLibraryIndex()[from]!.sha256;

    expect(library.renameLibrarySkill({ from, to, expectSha256: sha256 })).toMatchObject({ name: to });
    expect(departmentsOf(to)).toEqual([sales]);
    expect(names({ id: unique("bot"), section: sales })).toContain(to);
  });

  it("shows a department's skill for review to a bot with no assignments of its own", () => {
    const sales = department("sales");
    const name = librarySkill("review");
    library.setLibrarySkillDepartments(name, [sales]);
    const bot = { id: unique("reviewer"), section: sales } as BotRecord;
    const host = createSkillsLibraryHost({
      store: { bot: () => bot, messagesFor: () => [], taskByThread: () => undefined } as unknown as Store,
      cfg: { features: { skillsLibrary: true } } as AppConfig,
      appendSkillRequestCard: () => ({ requestId: "", summary: "" }),
    });

    expect(host.reviewSkills(bot.id, []).map((skill) => skill.name)).toContain(name);
  });

  it("reads department grants from the library it restores from", () => {
    const sales = department("sales");
    const name = unique("elsewhere");
    const root = join(mkdtempSync(join(tmpdir(), "omb-department-root-")), "skills-library");
    mkdirSync(root, { recursive: true });
    expect(library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved", root })).not.toHaveProperty("error");
    expect(library.setLibrarySkillDepartments(name, [sales], root)).toEqual({ departments: [sales] });
    expect(departmentsOf(name)).toEqual([]);

    const bot = { id: unique("elsewhere-bot"), section: sales };
    const report = restoreBotSkillsFromLibrary(bot, root);
    expect(report.outcomes.find((outcome) => outcome.name === name)).toMatchObject({ outcome: "restored" });
  });

  it("restores a private copy for a department's bot when the library is switched off", () => {
    const sales = department("sales");
    const name = librarySkill("rollback");
    library.setLibrarySkillDepartments(name, [sales]);
    const bot = { id: unique("rollback-bot"), section: sales };

    const report = restoreBotSkillsFromLibrary(bot);
    expect(report.outcomes.find((outcome) => outcome.name === name)).toMatchObject({ outcome: "restored" });
    expect(skills.listSkills(bot.id).map((skill) => skill.name)).toContain(name);
  });
});
