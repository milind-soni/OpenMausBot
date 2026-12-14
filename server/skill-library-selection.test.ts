import { afterAll, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

// DATA_DIR is resolved at import time, including by the department registry.
const dataDir = mkdtempSync(join(tmpdir(), "omb-skill-selection-"));
const oldDataDir = process.env.OMB_DATA_DIR;
process.env.OMB_DATA_DIR = dataDir;
const library = await import("./skill-library.ts");
const sections = await import("./section-context.ts");
const root = library.skillsLibraryRoot(dataDir);
afterAll(() => {
  if (oldDataDir === undefined) delete process.env.OMB_DATA_DIR;
  else process.env.OMB_DATA_DIR = oldDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const skillFile = (name: string) => join(library.librarySkillDirectory(root, name), "SKILL.md");
const reads = vi.mocked(readFileSync);
const readPaths = () => reads.mock.calls.map(([path]) => path);

it("materializes only granted, unshadowed library skills, retaining the old listings and live integrity checks", () => {
  const bot = { id: "member", section: "Operations" };
  sections.ensureSections([bot.section]);
  const names = ["z-explicit", "d-shadowed", "g-disabled", "h-tampered", "c-opted-out", "e-chief", "f-vetoed", "b-every", "a-department", "i-private-only", "j-side-file"];
  for (const name of names) {
    const instructions = `---\nname: ${name}\ndescription: Fixture skill.\n${name === "z-explicit" ? "disable-model-invocation: true\n" : ""}---\nDo the task.\n`;
    expect(library.installLibrarySkill({ name, instructions, source: "test", root,
      reviewState: name === "g-disabled" ? "disabled" : "approved",
      ...(name === "j-side-file" ? { files: [{ path: "references/guide.md", content: "Reviewed." }] } : {}),
    })).not.toHaveProperty("error");
  }
  for (const name of ["z-explicit", "b-every", "c-opted-out", "d-shadowed", "f-vetoed"]) {
    expect(library.setLibrarySkillEveryBot(name, true, root)).not.toHaveProperty("error");
  }
  expect(library.setLibrarySkillDepartments("a-department", [bot.section], root)).toEqual({ departments: [bot.section] });
  library.setLibrarySkillOptOut(bot.id, "z-explicit", true);
  library.setLibrarySkillOptOut(bot.id, "c-opted-out", true);
  library.setLibraryChiefChoice(bot, "z-explicit", false, dataDir);
  library.setLibraryChiefChoice(bot, "e-chief", true, dataDir);
  library.setLibraryChiefChoice(bot, "f-vetoed", false, dataDir);
  const assigned = ["z-explicit", "g-disabled", "h-tampered", "j-side-file", "missing"];
  const owned = new Set(["d-shadowed"]);
  const baseline = () => {
    const grant = library.libraryGrantFor(bot, assigned, { dataDir });
    return library.listLibrarySkills(root).flatMap((skill) => {
      const via = owned.has(skill.name) ? null : grant(skill);
      return via ? [{ ...skill, via }] : [];
    });
  };
  const resolve = () => library.librarySkillsForBot(bot, assigned, owned, dataDir);
  const expected = baseline();
  reads.mockClear();
  const actual = resolve();
  expect(actual).toEqual(expected);
  expect(actual.map(({ name, via, enabled }) => [name, via, enabled])).toEqual([
    ["a-department", "department", true], ["b-every", "everyBot", true],
    ["e-chief", "assigned", true], ["g-disabled", "assigned", false],
    ["h-tampered", "assigned", true], ["j-side-file", "assigned", true],
    ["z-explicit", "assigned", true],
  ]);
  expect(actual.at(-1)?.disableModelInvocation).toBe(true);
  for (const name of ["c-opted-out", "d-shadowed", "f-vetoed", "i-private-only"]) {
    expect(readPaths()).not.toContain(skillFile(name));
  }
  for (const { name } of actual) expect(readPaths()).toContain(skillFile(name));

  reads.mockClear();
  expect(library.librarySkillsForBot(bot, assigned, new Set(names), dataDir)).toEqual([]);
  for (const name of names) expect(readPaths()).not.toContain(skillFile(name));

  library.setLibrarySkillOptOut(bot.id, "b-every", true);
  reads.mockClear();
  expect(resolve().map((skill) => skill.name)).not.toContain("b-every");
  expect(readPaths()).not.toContain(skillFile("b-every"));
  library.setLibrarySkillOptOut(bot.id, "b-every", false);

  writeFileSync(skillFile("i-private-only"), "Changed after review.");
  expect(library.listLibrarySkills(root).find((skill) => skill.name === "i-private-only")).toMatchObject({ enabled: false });
  reads.mockClear();
  expect(resolve()).toEqual(actual);
  expect(readPaths()).not.toContain(skillFile("i-private-only"));
  expect(library.librarySkillsForBot(bot, [...assigned, "i-private-only"], owned, dataDir)
    .find((skill) => skill.name === "i-private-only")).toMatchObject({ enabled: false });

  // No persistent permission or integrity cache: external edits must disable an eligible skill immediately.
  writeFileSync(skillFile("h-tampered"), "Changed after review.");
  writeFileSync(join(library.librarySkillDirectory(root, "j-side-file"), "references", "guide.md"), "Changed after review.");
  expect(resolve()).toEqual(baseline());
  for (const name of ["h-tampered", "j-side-file"]) {
    expect(resolve().find((skill) => skill.name === name)).toMatchObject({ enabled: false });
  }

  const intent = join(root, "rename-recovery", "intent.json");
  mkdirSync(join(root, "rename-recovery"), { recursive: true });
  writeFileSync(intent, "{}");
  expect(resolve()).toEqual([]);
  rmSync(intent);
  expect(resolve()).toHaveLength(7);
  writeFileSync(join(root, "index.json"), "invalid JSON");
  expect(resolve()).toEqual([]);
  writeFileSync(join(root, "index.json"), JSON.stringify({ invalid: { name: "invalid" } }));
  expect(resolve()).toEqual([]);
  rmSync(join(root, "index.json"));
  expect(resolve()).toEqual([]);
});
