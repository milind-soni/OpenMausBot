import { describe, expect, it, beforeEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// config.ts resolves DATA_DIR at import time; isolate before importing.
process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "omb-skills-migration-"));

const library = await import("./skill-library.ts");
const skills = await import("./skills.ts");
const { skillsSystemPrompt } = await import("./skills-index.ts");
const migration = await import("./skills-library-migration.ts");
const { workspaceDir } = await import("./workspace.ts");

const SKILL = (name: string, body = "Do the thing.") =>
  `---\nname: ${name}\ndescription: Reviews a PR the way this team reviews PRs.\n---\n\n# ${name}\n\n${body}\n`;

let botA: string;
let botB: string;
beforeEach(() => {
  botA = `mig-a-${Math.random().toString(36).slice(2, 10)}`;
  botB = `mig-b-${Math.random().toString(36).slice(2, 10)}`;
});

describe("skills library migration", () => {
  it("rejects missing --data-dir values before importing or migrating", () => {
    const directory = mkdtempSync(join(tmpdir(), "omb-migration-args-"));
    try {
      for (const args of [["--data-dir"], ["--data-dir", "--other-option"]]) {
        const result = spawnSync(process.execPath, ["--experimental-strip-types",
          fileURLToPath(new URL("../scripts/migrate-skills-library.ts", import.meta.url)), ...args], {
          cwd: directory, env: { ...process.env, HOME: directory, USERPROFILE: directory, OMB_DATA_DIR: directory }, encoding: "utf8",
        });
        expect(result.status).toBe(2);
        expect(result.stderr).toMatch(/usage:.*--data-dir/i);
        expect(readdirSync(directory)).toEqual([]);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("keeps multi-file skills private so scripts and references remain usable", () => {
    const name = "auxiliary-files";
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name, "Run scripts/probe.js and read references/notes.md.") }]);
    // Imports skip supporting files, but an owner's file tools can still add them to an existing workspace.
    const directory = join(workspaceDir(botA), "skills", name);
    mkdirSync(join(directory, "scripts"));
    mkdirSync(join(directory, "references"));
    writeFileSync(join(directory, "scripts", "probe.js"), "console.log('fixture');");
    writeFileSync(join(directory, "references", "notes.md"), "Fixture reference.");
    skills.setSkillEnabled(botA, name, true);
    const report = migration.migrateBotSkillsToLibrary(botA);
    expect(report.outcomes).toEqual([expect.objectContaining({ outcome: "skipped", detail: expect.stringContaining("auxiliary") })]);
    expect(readFileSync(join(workspaceDir(botA), "skills", name, "scripts", "probe.js"), "utf8")).toContain("fixture");
    expect(skills.listSkills(botA).find((skill) => skill.name === name)?.enabled).toBe(true);
    expect(library.readSkillLibraryIndex()[name]).toBeUndefined();
  });

  it("deduplicates identical per-bot copies by sha256 and assigns both bots", () => {
    const content = SKILL("shared-review", "Identical bytes.");
    for (const bot of [botA, botB]) {
      skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content }]);
      skills.setSkillEnabled(bot, "shared-review", true);
    }
    const reportA = migration.migrateBotSkillsToLibrary(botA);
    const reportB = migration.migrateBotSkillsToLibrary(botB);
    expect(reportA.outcomes).toEqual([expect.objectContaining({ botId: botA, name: "shared-review", outcome: "migrated" })]);
    expect(reportB.outcomes).toEqual([expect.objectContaining({ botId: botB, name: "shared-review", outcome: "deduplicated" })]);

    const index = library.readSkillLibraryIndex();
    expect(Object.keys(index)).toEqual(["shared-review"]);
    expect(reportA.assignments[botA]).toEqual(["shared-review"]);
    expect(reportB.assignments[botB]).toEqual(["shared-review"]);
    expect(skills.resolveBotSkills({ id: botA }, reportA.assignments[botA]).map((skill) => skill.sha256)).toEqual([index["shared-review"]!.sha256]);
    expect(skills.resolveBotSkills({ id: botB }, reportB.assignments[botB]).map((skill) => skill.sha256)).toEqual([index["shared-review"]!.sha256]);
  });

  it("assigns by each bot's own copy.enabled, so identical bytes are order-independent", () => {
    for (const order of [["enabled", "disabled"], ["disabled", "enabled"]] as const) {
      const name = `order-${order[0]}-${order[1]}`;
      const content = SKILL(name);
      const ids = { enabled: `${botA}-${order[0]}`, disabled: `${botB}-${order[0]}` };
      const reports: Partial<Record<"enabled" | "disabled", ReturnType<typeof migration.migrateBotSkillsToLibrary>>> = {};
      for (const state of order) {
        skills.installSkill(ids[state], "private:test", [{ path: "SKILL.md", content }]);
        skills.setSkillEnabled(ids[state], name, state === "enabled");
        reports[state] = migration.migrateBotSkillsToLibrary(ids[state]);
      }
      const enabledReport = reports.enabled!;
      const disabledReport = reports.disabled!;

      expect(disabledReport.assignments[ids.disabled]).toBeUndefined();

      if (order[0] === "enabled") {
        expect(enabledReport.outcomes).toEqual([expect.objectContaining({ outcome: "migrated" })]);
        expect(disabledReport.outcomes).toEqual([expect.objectContaining({ outcome: "skipped" })]);
        expect(skills.listSkills(ids.disabled).map((skill) => [skill.name, skill.enabled])).toEqual([[name, false]]);
        expect(enabledReport.assignments[ids.enabled]).toEqual([name]);
        expect(library.readSkillLibraryIndex()[name]!.reviewState).toBe("approved");
      } else {
        expect(disabledReport.outcomes).toEqual([expect.objectContaining({ outcome: "migrated" })]);
        expect(enabledReport.outcomes).toEqual([expect.objectContaining({ outcome: "skipped", detail: expect.stringContaining("disabled") })]);
        expect(enabledReport.assignments[ids.enabled]).toBeUndefined();
        expect(library.readSkillLibraryIndex()[name]!.reviewState).toBe("disabled");
        expect(existsSync(join(workspaceDir(ids.enabled), "skills", name, "SKILL.md"))).toBe(true);
        expect(skills.listSkills(ids.enabled).map((skill) => [skill.name, skill.enabled])).toEqual([[name, true]]);
      }
    }
  });

  it("archives originals instead of deleting them and clears the per-bot manifest", () => {
    const content = SKILL("archive-me", "Precious bytes.");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content }]);
    skills.setSkillEnabled(botA, "archive-me", true);
    migration.migrateBotSkillsToLibrary(botA);

    const archive = join(library.skillsLibraryRoot(), "archive", botA, "archive-me", "SKILL.md");
    expect(existsSync(archive)).toBe(true);
    expect(readFileSync(archive, "utf8")).toBe(content);
    expect(existsSync(join(workspaceDir(botA), "skills", "archive-me"))).toBe(false);
    expect(skills.listSkills(botA)).toEqual([]);
  });

  it("gives a same-name, same-hash reinstall its own archive slot", () => {
    const content = SKILL("re-hash", "Same bytes twice.");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content }]);
    skills.setSkillEnabled(botA, "re-hash", true);
    const first = migration.migrateBotSkillsToLibrary(botA);
    expect(first.outcomes).toEqual([expect.objectContaining({ botId: botA, name: "re-hash", outcome: "migrated" })]);
    const sha = library.readSkillLibraryIndex()["re-hash"]!.sha256;

    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content }]);
    skills.setSkillEnabled(botA, "re-hash", true);
    const second = migration.migrateBotSkillsToLibrary(botA);
    expect(second.outcomes).toEqual([expect.objectContaining({ botId: botA, name: "re-hash", outcome: "deduplicated" })]);

    const archiveRoot = join(library.skillsLibraryRoot(), "archive", botA);
    expect(readFileSync(join(archiveRoot, "re-hash", "SKILL.md"), "utf8")).toBe(content);
    expect(readFileSync(join(archiveRoot, `re-hash.${sha}`, "SKILL.md"), "utf8")).toBe(content);
    expect(existsSync(join(workspaceDir(botA), "skills", "re-hash"))).toBe(false);
    expect(skills.listSkills(botA)).toEqual([]);
  });

  it("keeps a conflicting per-bot copy in place when the library name is taken", () => {
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL("conflict", "First copy.") }]);
    skills.installSkill(botB, "private:test", [{ path: "SKILL.md", content: SKILL("conflict", "Second, different copy.") }]);
    migration.migrateBotSkillsToLibrary(botA);
    const reportB = migration.migrateBotSkillsToLibrary(botB);

    expect(reportB.outcomes).toEqual([expect.objectContaining({ botId: botB, outcome: "skipped" })]);
    expect(existsSync(join(workspaceDir(botB), "skills", "conflict", "SKILL.md"))).toBe(true);
    expect(skills.listSkills(botB).map((skill) => skill.name)).toEqual(["conflict"]);
    expect(reportB.assignments[botB]).toBeUndefined();
  });

  it("maps organization stamps onto library entries so org installs become a source", () => {
    const content = SKILL("org-playbook");
    const stamp = { installId: "a".repeat(32), key: "org-playbook", release: "2.0.1", r: "b".repeat(64), w: "c".repeat(64) };
    skills.installOrgSkill(botA, "org:acme/sales-skills@2.0.1", content, stamp);
    migration.migrateBotSkillsToLibrary(botA);

    const entry = library.readSkillLibraryIndex()["org-playbook"]!;
    expect(entry.source).toBe("org:acme/sales-skills@2.0.1");
    expect(entry.package).toEqual(stamp);
    expect(entry.reviewState).toBe("approved");
  });

  it("keeps a deduplicated copy whose on/off differs from the library entry", () => {
    const content = SKILL("toggle-review", "Identical bytes.");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content }]);
    skills.setSkillEnabled(botA, "toggle-review", true);
    expect(migration.migrateBotSkillsToLibrary(botA).assignments[botA]).toEqual(["toggle-review"]);
    skills.installSkill(botB, "private:test", [{ path: "SKILL.md", content }]);
    const reportB = migration.migrateBotSkillsToLibrary(botB);
    expect(reportB.outcomes).toEqual([expect.objectContaining({
      botId: botB,
      name: "toggle-review",
      outcome: "skipped",
      detail: expect.stringContaining("align them before migrating"),
    })]);
    expect(reportB.assignments[botB]).toBeUndefined();
    expect(skills.listSkills(botB).map((skill) => skill.name)).toEqual(["toggle-review"]);
    expect(skills.listSkills(botB)[0]!.enabled).toBe(false);
    expect(existsSync(join(workspaceDir(botB), "skills", "toggle-review", "SKILL.md"))).toBe(true);
  });

  it("records the assignment durably before dropping the manifest entry", () => {
    try {
      skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL("durable-assign") }]);
      skills.setSkillEnabled(botA, "durable-assign", true);
      const report = migration.migrateBotSkillsToLibrary(botA);
      expect(report.assignments[botA]).toEqual(["durable-assign"]);
      expect(skills.listSkills(botA)).toEqual([]);
      expect(migration.readPendingAssignments()[botA]).toEqual(["durable-assign"]);
    } finally {
      migration.writePendingAssignments({});
    }
  });

  it("keeps the manifest when the assignment cannot be recorded", () => {
    const pendingPath = migration.pendingAssignmentsPath();
    rmSync(pendingPath, { force: true });
    mkdirSync(pendingPath); // a directory where the file must go: the write fails
    try {
      skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL("hold-manifest") }]);
      skills.setSkillEnabled(botA, "hold-manifest", true);
      const report = migration.migrateBotSkillsToLibrary(botA);
      expect(report.outcomes.at(-1)).toEqual(expect.objectContaining({
        botId: botA,
        name: "hold-manifest",
        outcome: "skipped",
        detail: expect.stringContaining("could not record the assignment durably"),
      }));
      expect(report.assignments[botA]).toBeUndefined();
      expect(skills.listSkills(botA).map((skill) => skill.name)).toEqual(["hold-manifest"]);
      expect(skills.readSkillFile(botA, "hold-manifest")).toContain("# hold-manifest");
      rmSync(pendingPath, { recursive: true });
      const retried = migration.migrateBotSkillsToLibrary(botA);
      expect(retried.assignments[botA]).toEqual(["hold-manifest"]);
      expect(skills.listSkills(botA)).toEqual([]);
      expect(migration.readPendingAssignments()[botA]).toEqual(["hold-manifest"]);
    } finally {
      rmSync(pendingPath, { recursive: true, force: true });
      migration.writePendingAssignments({});
    }
  });

  it("flag-off byte-identity: a populated library changes no unassigned bot surface", () => {
    const content = SKILL("flag-off-skill");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL("own-skill") }]);
    skills.setSkillEnabled(botA, "own-skill", true);

    const listingBefore = skills.listSkills(botA);
    const promptBefore = skillsSystemPrompt({ id: botA });

    library.installLibrarySkill({ name: "flag-off-skill", instructions: content, source: "lib", reviewState: "approved" });
    library.installLibrarySkill({ name: "own-skill", instructions: SKILL("own-skill", "Library impostor."), source: "lib", reviewState: "approved" });

    expect(skills.listSkills(botA)).toEqual(listingBefore);
    expect(skillsSystemPrompt({ id: botA })).toBe(promptBefore);
    expect(skills.resolveBotSkills({ id: botA }, undefined)).toEqual(listingBefore);
  });
});

describe("skills library boot sweep", () => {
  it("does not assign a disabled private copy when shared approval changes later", () => {
    const name = "disabled-not-assigned";
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    const patched: string[][] = [];
    migration.runSkillsLibraryBootSweep({ bots: [{ id: botA }], patch: (_id, names) => patched.push(names) });
    expect(patched).toEqual([]);
    expect(library.setLibrarySkillReviewState(name, "approved")).not.toHaveProperty("error");
    expect(skills.resolveBotSkills({ id: botA }, undefined)).toEqual([]);
    expect(migration.readPendingAssignments()[botA]).toBeUndefined();
  });

  it("recovers a newly migrated assignment after the bot save fails and boot retries", () => {
    const name = "restart-save-failure";
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(botA, name, true);
    const bots = [{ id: botA, assignedSkills: undefined as string[] | undefined }];
    expect(() => migration.runSkillsLibraryBootSweep({
      bots,
      patch: () => { throw new Error("fixture bot save failed"); },
    })).toThrow("fixture bot save failed");
    const recovered: string[][] = [];
    migration.runSkillsLibraryBootSweep({ bots, patch: (_id, names) => recovered.push(names) });
    expect(recovered).toEqual([[name]]);
    expect(migration.readPendingAssignments()).toEqual({});
  });

  it("applies script-recorded pending assignments through the patch callback and clears the file", () => {
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL("pending-skill") }]);
    skills.setSkillEnabled(botA, "pending-skill", true);
    migration.writePendingAssignments({ [botA]: ["some-already-library-skill"] });
    const bots = [{ id: botA, assignedSkills: undefined as string[] | undefined }];
    const patched: Array<[string, string[]]> = [];
    const report = migration.runSkillsLibraryBootSweep({
      bots,
      patch: (botId, assignedSkills) => {
        patched.push([botId, assignedSkills]);
        bots[0] = { id: botId, assignedSkills };
      },
    });
    expect(patched).toEqual([[botA, ["pending-skill", "some-already-library-skill"]]]);
    expect(report.assignments[botA]).toEqual(["pending-skill", "some-already-library-skill"]);
    expect(migration.readPendingAssignments()).toEqual({});

    const second = migration.runSkillsLibraryBootSweep({
      bots,
      patch: (botId, assignedSkills) => patched.push([botId, assignedSkills]),
    });
    expect(second.outcomes).toEqual([]);
    expect(second.assignments).toEqual({});
    expect(patched.length).toBe(1);
  });

  it("checks only the candidate's own library entry instead of rescanning the library", () => {
    const name = "boot-sweep-single-entry";
    library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" });
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(botA, name, true);
    const listLibrarySkills = vi.spyOn(library, "listLibrarySkills");
    try {
      const report = migration.migrateBotSkillsToLibrary(botA);
      expect(report.outcomes).toEqual([expect.objectContaining({ botId: botA, name, outcome: "deduplicated" })]);
      expect(listLibrarySkills).not.toHaveBeenCalled();
    } finally {
      listLibrarySkills.mockRestore();
    }
  });

  it("skips a candidate when its approved library copy changed after review", () => {
    const name = "boot-sweep-changed-after-review";
    library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" });
    writeFileSync(join(library.librarySkillDirectory(library.skillsLibraryRoot(), name), "SKILL.md"), SKILL(name, "Edited after review."));
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(botA, name, true);
    const report = migration.migrateBotSkillsToLibrary(botA);
    expect(report.outcomes).toEqual([
      expect.objectContaining({ botId: botA, name, outcome: "skipped", detail: expect.stringContaining("changed after review") }),
    ]);
    expect(report.assignments[botA]).toBeUndefined();
  });

  it("without a patch callback it reports only and leaves pending assignments alone", () => {
    migration.writePendingAssignments({ [botB]: ["held-skill"] });
    migration.runSkillsLibraryBootSweep({ bots: [{ id: botB }] });
    expect(migration.readPendingAssignments()).toEqual({ [botB]: ["held-skill"] });
  });
});

const unique = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 10)}`;

describe("skills library rollback", () => {
  it("removes only an uncommitted adopted copy when its manifest write fails, then retries", () => {
    const name = unique("failed-manifest");
    const content = SKILL(name);
    library.installLibrarySkill({ name, instructions: content, source: "lib", reviewState: "approved" });
    const write = vi.spyOn(skills, "writeManifest").mockImplementationOnce(() => { throw new Error("manifest write failed"); });
    try {
      expect(migration.restoreBotSkillsFromLibrary({ id: botB, assignedSkills: [name] }).outcomes).toEqual([
        expect.objectContaining({ name, outcome: "skipped", detail: "manifest write failed" }),
      ]);
      expect(existsSync(join(workspaceDir(botB), "skills", name))).toBe(false);
      expect(skills.readManifest(botB)[name]).toBeUndefined();
    } finally {
      write.mockRestore();
    }
    expect(migration.restoreBotSkillsFromLibrary({ id: botB, assignedSkills: [name] }).outcomes).toEqual([
      expect.objectContaining({ name, outcome: "restored" }),
    ]);
    expect(skills.readSkillFile(botB, name)).toBe(content);
  });

  it("preserves a committed private copy when native link synchronization fails", () => {
    const name = unique("failed-links");
    const content = SKILL(name);
    library.installLibrarySkill({ name, instructions: content, source: "lib", reviewState: "approved" });
    const links = vi.spyOn(skills, "syncSkillLinks").mockImplementationOnce(() => { throw new Error("links unavailable"); });
    try {
      expect(migration.restoreBotSkillsFromLibrary({ id: botB, assignedSkills: [name] }).outcomes).toEqual([
        expect.objectContaining({ name, outcome: "restored", detail: expect.stringContaining("links unavailable") }),
      ]);
      expect(skills.readManifest(botB)[name]).toBeDefined();
      expect(readFileSync(join(workspaceDir(botB), "skills", name, "SKILL.md"), "utf8")).toBe(content);
      expect(skills.readSkillFile(botB, name)).toBe(content);
    } finally {
      links.mockRestore();
    }
    expect(migration.restoreBotSkillsFromLibrary({ id: botB, assignedSkills: [name] }).outcomes).toEqual([]);
    expect(skills.readSkillFile(botB, name)).toBe(content);
  });

  it("puts a migrated private copy back so the flag-off reads leave the bot unchanged", () => {
    const name = unique("rollback");
    const content = SKILL(name, "Precious bytes.");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content }]);
    skills.setSkillEnabled(botA, name, true);
    expect(migration.migrateBotSkillsToLibrary(botA).assignments[botA]).toEqual([name]);
    expect(skills.listSkills(botA)).toEqual([]);

    const rolled = migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [name] });
    expect(rolled.outcomes).toEqual([expect.objectContaining({ botId: botA, name, outcome: "restored" })]);

    const sha256 = library.readSkillLibraryIndex()[name]!.sha256;
    expect(readFileSync(join(workspaceDir(botA), "skills", name, "SKILL.md"), "utf8")).toBe(content);
    expect(skills.readSkillFile(botA, name)).toBe(content);
    expect(skills.readManifest(botA)[name]).toMatchObject({ enabled: true, sha256, source: "private:test" });
    expect(skills.listSkills(botA).map((skill) => [skill.name, skill.enabled])).toEqual([[name, true]]);
    expect(skills.resolveBotSkills({ id: botA }, undefined).map((skill) => [skill.name, skill.enabled])).toEqual([[name, true]]);
    expect(skillsSystemPrompt({ id: botA })).toContain(JSON.stringify(join(workspaceDir(botA), "skills", name, "SKILL.md")));
  });

  it("does not put back a restored copy the person deleted while the library was off", () => {
    const name = unique("deleted");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(botA, name, true);
    migration.migrateBotSkillsToLibrary(botA);
    const bot = { id: botA, assignedSkills: [name] };
    expect(migration.runSkillsLibraryRollbackSweep({ bots: [bot] }).outcomes).toEqual([expect.objectContaining({ name, outcome: "restored" })]);
    expect(skills.removeSkill(botA, name)).toEqual({ removed: true });

    // The next boots, with the library still off and the assignment still saved.
    for (let boot = 0; boot < 2; boot++) {
      const sweep = migration.runSkillsLibraryRollbackSweep({ bots: [bot] });
      expect(sweep.outcomes.filter((outcome) => outcome.outcome === "restored")).toEqual([]);
      expect(skills.listSkills(botA).map((skill) => skill.name)).not.toContain(name);
    }
  });

  it("puts a copy back again after the library is switched on and off a second time", () => {
    const name = unique("again");
    const content = SKILL(name, "Second round.");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content }]);
    skills.setSkillEnabled(botA, name, true);
    const bot = { id: botA, assignedSkills: [name] };
    migration.migrateBotSkillsToLibrary(botA);
    expect(migration.runSkillsLibraryRollbackSweep({ bots: [bot] }).outcomes).toEqual([expect.objectContaining({ name, outcome: "restored" })]);
    migration.migrateBotSkillsToLibrary(botA);
    expect(skills.listSkills(botA).map((skill) => skill.name)).not.toContain(name);
    expect(migration.runSkillsLibraryRollbackSweep({ bots: [bot] }).outcomes).toEqual([expect.objectContaining({ name, outcome: "restored" })]);
    expect(skills.readSkillFile(botA, name)).toBe(content);
  });

  it("is idempotent: a second rollback adds no copy, entry or archive slot", () => {
    const name = unique("twice");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(botA, name, true);
    migration.migrateBotSkillsToLibrary(botA);

    expect(migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [name] }).outcomes).toEqual([
      expect.objectContaining({ outcome: "restored" }),
    ]);
    expect(migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [name] }).outcomes).toEqual([]);

    expect(readdirSync(join(workspaceDir(botA), "skills"))).toEqual([name]);
    expect(readdirSync(join(library.skillsLibraryRoot(), "archive", botA))).toEqual([name]);
    expect(Object.keys(skills.readManifest(botA))).toEqual([name]);
  });

  it("repairs a crash that archived the copy before dropping the manifest entry", () => {
    const name = unique("partial");
    const content = SKILL(name, "Archived, entry left behind.");
    skills.installSkill(botB, "private:test", [{ path: "SKILL.md", content }]);
    skills.setSkillEnabled(botB, name, true);
    migration.migrateBotSkillsToLibrary(botB);
    expect(library.readSkillLibraryIndex()[name]).toBeDefined();

    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content }]);
    skills.setSkillEnabled(botA, name, true);
    const [copy] = skills.listMigratableSkills(botA);
    migration.archiveSkillDirectory(
      copy!.directory!,
      library.libraryArchiveDirectory(library.skillsLibraryRoot(), botA, name),
      copy!.sha256,
    );
    expect(existsSync(join(workspaceDir(botA), "skills", name))).toBe(false);
    expect(skills.readManifest(botA)[name]).toMatchObject({ enabled: true, sha256: copy!.sha256 });

    const rolled = migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [] });
    expect(rolled.outcomes).toEqual([expect.objectContaining({ name, outcome: "restored" })]);
    expect(skills.readSkillFile(botA, name)).toBe(content);
    expect(Object.keys(skills.readManifest(botA))).toEqual([name]);
  });

  it("drops a stale storageRevision when the interrupted copy was revision-backed", () => {
    const name = unique("revision");
    const created = skills.stageSkillWrite(botA, { action: "create", files: [{ path: "SKILL.md", content: SKILL(name, "Original.") }] });
    if ("error" in created) throw new Error(created.error);
    expect(skills.applyStagedSkillWrite(botA, created.id)).toMatchObject({ name });
    const proposed = SKILL(name, "Reviewed replacement.");
    const staged = skills.stageSkillWrite(botA, { action: "update", targetName: name, files: [{ path: "SKILL.md", content: proposed }] });
    if ("error" in staged) throw new Error(staged.error);
    expect(skills.applyStagedSkillWrite(botA, staged.id)).toMatchObject({ name });

    const [copy] = skills.listMigratableSkills(botA);
    expect(skills.readManifest(botA)[name]!.storageRevision).toBeTruthy();
    expect(copy!.directory).toContain(join("skills", ".revisions"));
    migration.archiveSkillDirectory(
      copy!.directory!,
      library.libraryArchiveDirectory(library.skillsLibraryRoot(), botA, name),
      copy!.sha256,
    );
    expect(skills.readSkillFile(botA, name)).toBeNull();

    expect(migration.restoreBotSkillsFromLibrary({ id: botA }).outcomes).toEqual([
      expect.objectContaining({ name, outcome: "restored" }),
    ]);
    expect(skills.readSkillFile(botA, name)).toBe(proposed);
    expect(skills.readManifest(botA)[name]!.storageRevision).toBeUndefined();
    expect(skills.listSkills(botA).map((skill) => [skill.name, skill.enabled])).toEqual([[name, true]]);
  });

  it("restores a copy whose assignment only reached the pending file before the patch threw", () => {
    const name = unique("pending-rollback");
    const content = SKILL(name, "Migrated before the save failed.");
    try {
      skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content }]);
      skills.setSkillEnabled(botA, name, true);
      const bots = [{ id: botA, assignedSkills: undefined as string[] | undefined }];
      expect(() => migration.runSkillsLibraryBootSweep({
        bots,
        patch: () => { throw new Error("fixture bot save failed"); },
      })).toThrow("fixture bot save failed");
      expect(skills.listSkills(botA)).toEqual([]);
      expect(migration.readPendingAssignments()[botA]).toEqual([name]);

      expect(migration.restoreBotSkillsFromLibrary({ id: botA }).outcomes).toEqual([
        expect.objectContaining({ botId: botA, name, outcome: "restored" }),
      ]);
      expect(skills.readSkillFile(botA, name)).toBe(content);
      expect(skills.listSkills(botA).map((skill) => [skill.name, skill.enabled])).toEqual([[name, true]]);
    } finally {
      migration.writePendingAssignments({});
    }
  });

  it("restores the library's current reviewed text when it changed after the migration", () => {
    const name = unique("updated");
    const first = SKILL(name, "First revision.");
    const second = SKILL(name, "Second revision.");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: first }]);
    skills.setSkillEnabled(botA, name, true);
    migration.migrateBotSkillsToLibrary(botA);
    const updated = library.updateLibrarySkill({
      name,
      instructions: second,
      expectSha256: library.readSkillLibraryIndex()[name]!.sha256,
    });
    expect(updated).not.toHaveProperty("error");
    expect(updated).not.toHaveProperty("stale");

    expect(migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [name] }).outcomes).toEqual([
      expect.objectContaining({ outcome: "restored" }),
    ]);
    expect(skills.readSkillFile(botA, name)).toBe(second);
    expect(skills.readManifest(botA)[name]!.sha256).toBe(library.readSkillLibraryIndex()[name]!.sha256);
  });

  it("restores a copy the library switched off as off", () => {
    const name = unique("switched-off");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(botA, name, true);
    migration.migrateBotSkillsToLibrary(botA);
    expect(library.setLibrarySkillReviewState(name, "disabled")).not.toHaveProperty("error");

    migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [name] });
    expect(skills.listSkills(botA).map((skill) => [skill.name, skill.enabled])).toEqual([[name, false]]);
    expect(skills.resolveBotSkills({ id: botA }, undefined)).toEqual([expect.objectContaining({ name, enabled: false })]);
  });

  it("does not resurrect an archived copy the bot is no longer assigned", () => {
    const name = unique("unassigned");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(botA, name, true);
    migration.migrateBotSkillsToLibrary(botA);
    const bots = [{ id: botA, assignedSkills: undefined as string[] | undefined }];
    migration.runSkillsLibraryBootSweep({
      bots,
      patch: (botId, assignedSkills) => { bots[0] = { id: botId, assignedSkills }; },
    });

    expect(migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [] }).outcomes).toEqual([
      expect.objectContaining({ name, outcome: "skipped", detail: expect.stringContaining("not assigned") }),
    ]);
    expect(skills.listSkills(botA)).toEqual([]);
    expect(existsSync(join(library.skillsLibraryRoot(), "archive", botA, name, "SKILL.md"))).toBe(true);
  });

  it("never overwrites a private copy the bot imported again after the migration", () => {
    const name = unique("reimported");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(name, "Migrated bytes.") }]);
    skills.setSkillEnabled(botA, name, true);
    migration.migrateBotSkillsToLibrary(botA);
    const reimported = SKILL(name, "Re-imported bytes.");
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: reimported }]);

    expect(migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [name] }).outcomes).toEqual([]);
    expect(readdirSync(join(workspaceDir(botA), "skills"))).toEqual([name]);
    expect(skills.readSkillFile(botA, name)).toBe(reimported);
  });

  it("keeps an approved library skill the bot had without a private copy", () => {
    const name = unique("library-only");
    const instructions = SKILL(name);
    expect(library.installLibrarySkill({ name, instructions, source: "lib", reviewState: "approved" })).not.toHaveProperty("error");

    const rolled = migration.restoreBotSkillsFromLibrary({ id: botB, assignedSkills: [name] });
    expect(rolled.outcomes).toEqual([expect.objectContaining({ name, outcome: "restored" })]);
    expect(skills.readSkillFile(botB, name)).toBe(instructions);
    expect(skills.readManifest(botB)[name]!.sha256).toBe(library.readSkillLibraryIndex()[name]!.sha256);
  });

  it("does not materialize a switched-off or opted-out library skill", () => {
    const off = unique("library-off");
    const every = unique("library-every");
    expect(library.installLibrarySkill({ name: off, instructions: SKILL(off), source: "lib", reviewState: "disabled" })).not.toHaveProperty("error");
    expect(library.installLibrarySkill({ name: every, instructions: SKILL(every), source: "lib", reviewState: "approved" })).not.toHaveProperty("error");
    expect(library.setLibrarySkillEveryBot(every, true)).toMatchObject({ everyBot: true });
    try {
      library.setLibrarySkillOptOut(botA, every, true);
      expect(migration.restoreBotSkillsFromLibrary({ id: botA, assignedSkills: [off] }).outcomes).toEqual([]);
      expect(skills.listSkills(botA)).toEqual([]);
      expect(existsSync(join(workspaceDir(botA), "skills", off))).toBe(false);
      expect(existsSync(join(workspaceDir(botA), "skills", every))).toBe(false);
    } finally {
      library.setLibrarySkillEveryBot(every, false);
      library.setLibrarySkillOptOut(botA, every, false);
    }
  });

  it("restores every bot in one sweep and leaves no staging directory behind", () => {
    const shared = unique("sweep-shared");
    for (const bot of [botA, botB]) {
      skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: SKILL(shared) }]);
      skills.setSkillEnabled(bot, shared, true);
      migration.migrateBotSkillsToLibrary(bot);
    }

    const report = migration.runSkillsLibraryRollbackSweep({
      bots: [{ id: botA, assignedSkills: [shared] }, { id: botB, assignedSkills: [shared] }],
    });
    expect(report.outcomes.map((outcome) => [outcome.botId, outcome.outcome])).toEqual([[botA, "restored"], [botB, "restored"]]);
    for (const bot of [botA, botB]) {
      expect(readdirSync(join(workspaceDir(bot), "skills"))).toEqual([shared]);
      expect(skills.readSkillFile(bot, shared)).toBe(SKILL(shared));
    }
  });

  it("separates restored and skipped outcomes so a sweep log counts only restorations", () => {
    const name = unique("sweep-mixed");
    const bots = [botA, botB].map((id) => ({ id, assignedSkills: undefined as string[] | undefined }));
    for (const bot of bots) {
      skills.installSkill(bot.id, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
      skills.setSkillEnabled(bot.id, name, true);
      migration.migrateBotSkillsToLibrary(bot.id);
    }
    migration.runSkillsLibraryBootSweep({
      bots,
      patch: (botId, assignedSkills) => {
        const index = bots.findIndex((bot) => bot.id === botId);
        bots[index] = { id: botId, assignedSkills };
      },
    });

    const report = migration.runSkillsLibraryRollbackSweep({
      bots: [{ id: botA, assignedSkills: [name] }, { id: botB, assignedSkills: [] }],
    });
    expect(report.outcomes.filter((outcome) => outcome.outcome === "restored").map((outcome) => outcome.botId)).toEqual([botA]);
    expect(report.outcomes.filter((outcome) => outcome.outcome === "skipped").map((outcome) => outcome.botId)).toEqual([botB]);
  });

  it("a sweep puts back only copies a migration archived, so an assigned library skill stays off", () => {
    const name = unique("sweep-unarchived");
    library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" });

    const report = migration.runSkillsLibraryRollbackSweep({ bots: [{ id: botA, assignedSkills: [name] }] });

    expect(report.outcomes).toEqual([]);
    expect(skills.readSkillFile(botA, name)).toBeNull();
  });
});
