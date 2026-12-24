import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { ensureSections } from "./section-context.ts";
import { setLibrarySkillDepartments, setLibrarySkillEveryBot, setLibrarySkillReviewState, installLibrarySkill, setLibraryChiefChoice, skillsLibraryRoot } from "./skill-library.ts";
import { skillReferencesSha256 } from "./skill-storage.ts";
import {
  SKILLS_DB,
  SKILLS_DB_FILES,
  SKILLS_DB_VERSION,
  SkillsDbVersionError,
  damagedSkillsDb,
  makeSkillDbId,
  makeSkillRevisionId,
  moveDamagedSkillsDb,
  openSkillsDb,
  quickCheckSkillsDb,
  removeSkillsDb,
  skillsDbPath,
} from "./skills-db.ts";
import {
  resolveEffectiveBotSkillsFromJson,
  syncSkillsDbFromJsonStores,
  trySyncSkillsDbFromJsonStores,
  verifySkillsDbParity,
  type SkillsDbBotInput,
} from "./skills-db-parity.ts";
import { SKILLS_DB_ENV, skillsDbShadowRequested, skillsDbSwitch } from "./skills-db-switch.ts";
import { createWorkspaceSkill, updateWorkspaceSkill } from "./workspace-skills.ts";

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omb-skills-db-test-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const skillMd = (name: string, description: string, body = "Follow steps.") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

function seedPrivateSkill(dataDir: string, botId: string, name: string, opts: {
  enabled: boolean;
  description?: string;
  body?: string;
  tamperBody?: string;
}) {
  const content = skillMd(name, opts.description ?? `Private ${name}`, opts.body ?? "Private instructions.");
  const dir = join(dataDir, "workspaces", botId, "skills", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "SKILL.md"), opts.tamperBody ?? content, { mode: 0o600 });

  const stateDir = join(dataDir, "skill-state", botId);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const manifestFile = join(stateDir, "skills.json");
  const current = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown> : {};
  current[name] = {
    description: opts.description ?? `Private ${name}`,
    enabled: opts.enabled,
    source: "imported:local",
    sha256: sha256(content),
    importedAt: "2026-12-24T00:00:00.000Z",
    warnings: [],
    skippedFiles: [],
  };
  writeFileSync(manifestFile, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  return { content, sha256: sha256(content), file: join(dir, "SKILL.md") };
}

function seedLibraryOptOut(dataDir: string, botId: string, names: string[]) {
  const stateDir = join(dataDir, "skill-state", botId);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, "library-opt-out.json"), `${JSON.stringify(names, null, 2)}\n`, { mode: 0o600 });
}

describe("skillsDbSwitch", () => {
  it("defaults to off in stage (a), honors explicit env values, and refuses off on flipped folders", () => {
    const warnings: string[] = [];
    expect(skillsDbSwitch({ env: {} })).toEqual({ mode: "off", source: "release default" });
    expect(skillsDbShadowRequested({})).toBe(false);
    expect(skillsDbSwitch({ env: { [SKILLS_DB_ENV]: "shadow" } })).toEqual({ mode: "shadow", source: "environment" });
    expect(skillsDbShadowRequested({ [SKILLS_DB_ENV]: "shadow" })).toBe(true);
    expect(skillsDbSwitch({ env: { [SKILLS_DB_ENV]: "invalid" }, log: (l) => warnings.push(l) }))
      .toEqual({ mode: "off", source: "release default" });
    expect(warnings).toHaveLength(1);

    const flippedWarnings: string[] = [];
    expect(skillsDbSwitch({ env: { [SKILLS_DB_ENV]: "off" }, flipped: true, log: (l) => flippedWarnings.push(l) }))
      .toEqual({ mode: "shadow", source: "flipped folder" });
    expect(flippedWarnings).toHaveLength(1);
  });
});

describe("openSkillsDb and lifecycle guards", () => {
  it("creates owner-only WAL database at user_version 1 and leaves newer versions untouched", () => {
    const dir = makeTempDir();
    const db = openSkillsDb(dir);
    try {
      expect(quickCheckSkillsDb(db)).toBe("ok");
      expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SKILLS_DB_VERSION);
      expect(String((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase()).toBe("wal");
      if (process.platform !== "win32") {
        expect(statSync(skillsDbPath(dir)).mode & 0o777).toBe(0o600);
      }
      db.exec(`PRAGMA user_version = ${SKILLS_DB_VERSION + 2}`);
      db.exec("PRAGMA journal_mode = DELETE");
    } finally {
      db.close();
    }

    expect(() => openSkillsDb(dir)).toThrow(SkillsDbVersionError);
    const untouched = new DatabaseSync(skillsDbPath(dir), { readOnly: true });
    try {
      expect((untouched.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SKILLS_DB_VERSION + 2);
      expect(String((untouched.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase()).toBe("delete");
    } finally {
      untouched.close();
    }

    removeSkillsDb(dir);
    for (const file of SKILLS_DB_FILES) expect(existsSync(join(dir, file))).toBe(false);
  });

  it("detects corrupt skills.db files and moves them aside safely", () => {
    const dir = makeTempDir();
    writeFileSync(skillsDbPath(dir), "not a valid sqlite database");
    let caught: unknown;
    try {
      openSkillsDb(dir);
    } catch (error) {
      caught = error;
    }
    expect(damagedSkillsDb(caught)).toBe(true);

    const moved = moveDamagedSkillsDb(dir, () => 1700000000000);
    expect(moved).toBe(join(dir, `${SKILLS_DB}.damaged-1700000000000`));
    expect(existsSync(moved!)).toBe(true);
    expect(existsSync(skillsDbPath(dir))).toBe(false);
  });
});

describe("skills.db stage (a) projection and per-bot execution parity", () => {
  it("resolves disabled workspace skill shadowed by an enabled private copy (and vice versa) with full parity", () => {
    const dir = makeTempDir();
    const bots: SkillsDbBotInput[] = [
      { id: "bot-alpha", section: "Ops", assignedSkills: [], deviceIds: ["local"] },
      { id: "bot-beta", section: "Ops", assignedSkills: [], deviceIds: ["local"] },
    ];

    // Case A: disabled workspace skill "deploy-check" shadowed by enabled private copy on bot-alpha.
    const wsA = createWorkspaceSkill({
      name: "deploy-check",
      description: "Workspace deploy check",
      instructions: skillMd("deploy-check", "Workspace deploy check", "Workspace copy."),
      scope: { allBots: true, departments: [], bots: [] },
      dataDir: dir,
    });
    expect("error" in wsA).toBe(false);
    updateWorkspaceSkill("deploy-check", { enabled: false }, dir);
    const privA = seedPrivateSkill(dir, "bot-alpha", "deploy-check", { enabled: true, body: "Private enabled copy." });

    // Case B (vice versa): enabled workspace skill "release-gate" shadowed by DISABLED private copy on bot-alpha.
    const wsB = createWorkspaceSkill({
      name: "release-gate",
      description: "Workspace release gate",
      instructions: skillMd("release-gate", "Workspace release gate", "Workspace enabled copy."),
      scope: { allBots: true, departments: [], bots: [] },
      dataDir: dir,
    });
    expect("error" in wsB).toBe(false);
    const privB = seedPrivateSkill(dir, "bot-alpha", "release-gate", { enabled: false, body: "Private disabled copy." });

    const counts = syncSkillsDbFromJsonStores(dir, bots);
    expect(counts.privateSkills).toBe(2);
    expect(counts.workspaceSkills).toBe(2);

    const parity = verifySkillsDbParity(dir, bots);
    expect(parity).toEqual({ ok: true, botsChecked: 2, skillsCompared: 4, mismatches: [] });

    const alpha = resolveEffectiveBotSkillsFromJson(dir, bots[0]!);
    expect(alpha).toEqual([
      {
        skillName: "deploy-check",
        winningSource: "private",
        revisionId: makeSkillRevisionId("private", privA.sha256, null, "bot-alpha"),
        skillMdSha256: privA.sha256,
        filesSha256: null,
        effectiveEnabled: true,
        reviewState: "private-enabled",
        resolvedFilePath: privA.file,
      },
      {
        skillName: "release-gate",
        winningSource: "private",
        revisionId: makeSkillRevisionId("private", privB.sha256, null, "bot-alpha"),
        skillMdSha256: privB.sha256,
        filesSha256: null,
        effectiveEnabled: false,
        reviewState: "private-disabled",
        resolvedFilePath: privB.file,
      },
    ]);

    // bot-beta has no private copies, so it sees the workspace entries directly.
    const beta = resolveEffectiveBotSkillsFromJson(dir, bots[1]!);
    expect(beta.map((s) => [s.skillName, s.winningSource, s.effectiveEnabled, s.reviewState])).toEqual([
      ["deploy-check", "workspace", false, "workspace-disabled"],
      ["release-gate", "workspace", true, "workspace-enabled"],
    ]);
  });

  it("binds review_state strictly to (origin_kind, sha256, files_sha256) so library approval never carries over to a private copy", () => {
    const dir = makeTempDir();
    const libRoot = skillsLibraryRoot(dir);
    const identicalContent = skillMd("audit-helper", "Audit helper", "Identical bytes in library and private.");
    const installed = installLibrarySkill({
      name: "audit-helper",
      instructions: identicalContent,
      source: "imported:local",
      reviewState: "disabled",
      root: libRoot,
    });
    expect("error" in installed).toBe(false);
    expect("error" in setLibrarySkillReviewState("audit-helper", "approved", libRoot)).toBe(false);
    expect("error" in setLibrarySkillEveryBot("audit-helper", true, libRoot)).toBe(false);

    // Same-named private copy with the EXACT same SKILL.md bytes, still disabled locally.
    const priv = seedPrivateSkill(dir, "bot-private", "audit-helper", {
      enabled: false,
      description: "Audit helper",
      body: "Identical bytes in library and private.",
    });
    expect(priv.sha256).toBe(sha256(identicalContent));

    const bots: SkillsDbBotInput[] = [
      { id: "bot-private", section: "Audit", assignedSkills: [] },
      { id: "bot-library", section: "Audit", assignedSkills: [] },
    ];
    syncSkillsDbFromJsonStores(dir, bots);

    const db = openSkillsDb(dir);
    try {
      const revs = db.prepare("SELECT revision_id, origin_kind, review_state FROM skill_revisions ORDER BY origin_kind ASC").all() as Array<{
        revision_id: string;
        origin_kind: string;
        review_state: string;
      }>;
      expect(revs).toHaveLength(2);
      expect(revs[0]!.revision_id).not.toBe(revs[1]!.revision_id);
      expect(revs).toEqual([
        { revision_id: makeSkillRevisionId("library", priv.sha256, null), origin_kind: "library", review_state: "approved" },
        { revision_id: makeSkillRevisionId("private", priv.sha256, null, "bot-private"), origin_kind: "private", review_state: "private-disabled" },
      ]);
    } finally {
      db.close();
    }

    const parity = verifySkillsDbParity(dir, bots);
    expect(parity.ok).toBe(true);

    const privateBotRes = resolveEffectiveBotSkillsFromJson(dir, bots[0]!)[0]!;
    const libraryBotRes = resolveEffectiveBotSkillsFromJson(dir, bots[1]!)[0]!;
    expect(privateBotRes.winningSource).toBe("private");
    expect(privateBotRes.effectiveEnabled).toBe(false);
    expect(privateBotRes.reviewState).toBe("private-disabled");
    expect(libraryBotRes.winningSource).toBe("library");
    expect(libraryBotRes.effectiveEnabled).toBe(true);
    expect(libraryBotRes.reviewState).toBe("approved");
  });

  it("matches library grants, opt-outs, chief overrides, tampered copies, and workspace botOff/devices without mutating JSON", () => {
    const dir = makeTempDir();
    const libRoot = skillsLibraryRoot(dir);

    ensureSections(["Ops", "Docs"]);
    installLibrarySkill({ name: "ops-runbook", instructions: skillMd("ops-runbook", "Ops runbook"), source: "local", reviewState: "approved", root: libRoot });
    expect("error" in setLibrarySkillDepartments("ops-runbook", ["Ops"], libRoot)).toBe(false);

    installLibrarySkill({ name: "global-style", instructions: skillMd("global-style", "Global style"), source: "local", reviewState: "approved", root: libRoot });
    setLibrarySkillEveryBot("global-style", true, libRoot);

    // Tampered library skill after approval: must resolve as tampered / effectiveEnabled=false and still shadow workspace.
    installLibrarySkill({ name: "tampered-lib", instructions: skillMd("tampered-lib", "Tampered"), source: "local", reviewState: "approved", root: libRoot });
    setLibrarySkillEveryBot("tampered-lib", true, libRoot);
    writeFileSync(join(libRoot, "skills", "tampered-lib", "SKILL.md"), skillMd("tampered-lib", "Tampered", "Modified on disk!"), { mode: 0o600 });

    createWorkspaceSkill({ name: "tampered-lib", description: "Workspace fallback", instructions: skillMd("tampered-lib", "Workspace fallback"), scope: { allBots: true, departments: [], bots: [] }, dataDir: dir });
    createWorkspaceSkill({ name: "cloud-only", description: "Cloud helper", instructions: skillMd("cloud-only", "Cloud helper"), scope: { allBots: false, departments: [], bots: [], devices: ["cloud"] }, dataDir: dir });
    updateWorkspaceSkill("cloud-only", { botToggle: { botId: "bot-ops", enabled: false } }, dir);

    seedLibraryOptOut(dir, "bot-ops", ["global-style"]);
    setLibraryChiefChoice({ id: "bot-docs", section: "Docs" }, "ops-runbook", true, dir);

    const bots: SkillsDbBotInput[] = [
      { id: "bot-ops", section: "Ops", assignedSkills: [], deviceIds: ["cloud"] },
      { id: "bot-docs", section: "Docs", assignedSkills: ["global-style"], deviceIds: ["cloud"] },
    ];

    const trackedJson = [
      join(libRoot, "index.json"),
      join(dir, "workspace-skills", "index.json"),
      join(dir, "skill-state", "bot-ops", "library-opt-out.json"),
    ];
    const beforeHashes = trackedJson.map((p) => sha256(readFileSync(p, "utf8")));

    const syncRes = trySyncSkillsDbFromJsonStores(dir, bots);
    expect(syncRes.ok).toBe(true);
    const parity = verifySkillsDbParity(dir, bots);
    expect(parity.ok).toBe(true);
    expect(parity.mismatches).toEqual([]);

    // Tampered library skill wins name precedence over workspace fallback and remains disabled.
    const opsResolved = resolveEffectiveBotSkillsFromJson(dir, bots[0]!);
    expect(opsResolved.find((s) => s.skillName === "ops-runbook")).toMatchObject({
      winningSource: "library",
      effectiveEnabled: true,
      reviewState: "approved",
    });
    expect(opsResolved.find((s) => s.skillName === "tampered-lib")).toMatchObject({
      winningSource: "library",
      effectiveEnabled: false,
      reviewState: "tampered",
    });
    expect(opsResolved.find((s) => s.skillName === "global-style")).toBeUndefined();
    expect(opsResolved.find((s) => s.skillName === "cloud-only")).toMatchObject({
      winningSource: "workspace",
      effectiveEnabled: false,
    });

    // Zero mutation of existing JSON files.
    const afterHashes = trackedJson.map((p) => sha256(readFileSync(p, "utf8")));
    expect(afterHashes).toEqual(beforeHashes);
  });

  it("flags per-bot execution divergence even when table row counts match", () => {
    const dir = makeTempDir();
    const bots: SkillsDbBotInput[] = [{ id: "bot-one", section: "Ops", assignedSkills: [] }];
    createWorkspaceSkill({
      name: "lint-check",
      description: "Lint check",
      instructions: skillMd("lint-check", "Lint check"),
      scope: { allBots: true, departments: [], bots: [] },
      dataDir: dir,
    });
    syncSkillsDbFromJsonStores(dir, bots);
    expect(verifySkillsDbParity(dir, bots).ok).toBe(true);

    // Flip enabled bit in SQLite without changing row counts.
    const db = openSkillsDb(dir);
    try {
      db.prepare("UPDATE skills SET enabled = 0 WHERE skill_id = ?").run(makeSkillDbId("workspace", "lint-check"));
    } finally {
      db.close();
    }

    const report = verifySkillsDbParity(dir, bots);
    expect(report.ok).toBe(false);
    expect(report.mismatches).toHaveLength(1);
    expect(report.mismatches[0]).toMatchObject({
      botId: "bot-one",
      skillName: "lint-check",
      reason: "field-mismatch",
      differingFields: ["effectiveEnabled"],
    });
  });

  it("never throws from trySyncSkillsDbFromJsonStores when skills.db has a newer schema version", () => {
    const dir = makeTempDir();
    const db = openSkillsDb(dir);
    db.exec(`PRAGMA user_version = ${SKILLS_DB_VERSION + 1}`);
    db.close();

    const result = trySyncSkillsDbFromJsonStores(dir, []);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("newer than");
  });

  it("handles legacy private manifests (forced disabled, read-only), referencesSha256 tampering, and symlinked private directories", () => {
    const dir = makeTempDir();
    const libRoot = skillsLibraryRoot(dir);
    installLibrarySkill({ name: "legacy-skill", instructions: skillMd("legacy-skill", "Library copy"), source: "local", reviewState: "approved", root: libRoot });
    setLibrarySkillEveryBot("legacy-skill", true, libRoot);

    // 1. Legacy workspaces/<bot>/skills/skills.json (no secure manifest): forced disabled and still shadows library without migrating.
    const legacySkillsRoot = join(dir, "workspaces", "bot-legacy", "skills");
    const legacySkillDir = join(legacySkillsRoot, "legacy-skill");
    mkdirSync(legacySkillDir, { recursive: true, mode: 0o700 });
    const legacyContent = skillMd("legacy-skill", "Legacy private copy");
    writeFileSync(join(legacySkillDir, "SKILL.md"), legacyContent, { mode: 0o600 });
    const legacyManifestPath = join(legacySkillsRoot, "skills.json");
    writeFileSync(legacyManifestPath, `${JSON.stringify({
      "legacy-skill": {
        description: "Legacy private copy",
        enabled: true,
        source: "imported:local",
        sha256: sha256(legacyContent),
        importedAt: "2026-12-24T00:00:00.000Z",
        warnings: [],
        skippedFiles: [],
      },
    }, null, 2)}\n`, { mode: 0o600 });

    // 2. Learned skill with referencesSha256 tampered on disk.
    const learnedRefDir = join(dir, "workspaces", "bot-learned", "skills", "learned-ref");
    mkdirSync(join(learnedRefDir, "references"), { recursive: true, mode: 0o700 });
    const learnedMd = skillMd("learned-ref", "Learned ref skill");
    writeFileSync(join(learnedRefDir, "SKILL.md"), learnedMd, { mode: 0o600 });
    const expectedRefHash = skillReferencesSha256([{ path: "SKILL.md", content: learnedMd }, { path: "references/guide.md", content: "v1\n" }]);
    writeFileSync(join(learnedRefDir, "references", "guide.md"), "tampered v2\n", { mode: 0o600 });
    const learnedStateDir = join(dir, "skill-state", "bot-learned");
    mkdirSync(learnedStateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(learnedStateDir, "skills.json"), `${JSON.stringify({
      "learned-ref": {
        description: "Learned ref skill",
        enabled: true,
        source: "learned:conversation",
        sha256: sha256(learnedMd),
        referencesSha256: expectedRefHash,
        importedAt: "2026-12-24T00:00:00.000Z",
        warnings: [],
        skippedFiles: [],
      },
    }, null, 2)}\n`, { mode: 0o600 });

    // 3. Symlinked private skill directory on POSIX/Windows (junction/dir symlink).
    const realExternal = join(dir, "outside-skill");
    mkdirSync(realExternal, { recursive: true, mode: 0o700 });
    const symContent = skillMd("sym-skill", "Symlinked skill");
    writeFileSync(join(realExternal, "SKILL.md"), symContent, { mode: 0o600 });
    const symSkillsRoot = join(dir, "workspaces", "bot-sym", "skills");
    mkdirSync(symSkillsRoot, { recursive: true, mode: 0o700 });
    symlinkSync(realExternal, join(symSkillsRoot, "sym-skill"), process.platform === "win32" ? "junction" : "dir");
    const symStateDir = join(dir, "skill-state", "bot-sym");
    mkdirSync(symStateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(symStateDir, "skills.json"), `${JSON.stringify({
      "sym-skill": {
        description: "Symlinked skill",
        enabled: true,
        source: "imported:local",
        sha256: sha256(symContent),
        importedAt: "2026-12-24T00:00:00.000Z",
        warnings: [],
        skippedFiles: [],
      },
    }, null, 2)}\n`, { mode: 0o600 });

    const bots: SkillsDbBotInput[] = [
      { id: "bot-legacy", assignedSkills: [] },
      { id: "bot-learned", assignedSkills: [] },
      { id: "bot-sym", assignedSkills: [] },
    ];
    syncSkillsDbFromJsonStores(dir, bots);
    expect(verifySkillsDbParity(dir, bots)).toEqual({ ok: true, botsChecked: 3, skillsCompared: 5, mismatches: [] });

    // Legacy manifest stayed untouched on disk and shadowed approved library skill while forced disabled.
    expect(existsSync(legacyManifestPath)).toBe(true);
    expect(existsSync(join(dir, "skill-state", "bot-legacy", "skills.json"))).toBe(false);
    expect(resolveEffectiveBotSkillsFromJson(dir, bots[0]!).find((s) => s.skillName === "legacy-skill")).toMatchObject({
      winningSource: "private",
      effectiveEnabled: false,
      reviewState: "private-disabled",
    });

    // Tampered referencesSha256 and symlinked directory both resolve as tampered / disabled.
    expect(resolveEffectiveBotSkillsFromJson(dir, bots[1]!).find((s) => s.skillName === "learned-ref")).toMatchObject({
      winningSource: "private",
      effectiveEnabled: false,
      reviewState: "tampered",
    });
    expect(resolveEffectiveBotSkillsFromJson(dir, bots[2]!).find((s) => s.skillName === "sym-skill")).toMatchObject({
      winningSource: "private",
      effectiveEnabled: false,
      reviewState: "tampered",
    });
  });
});
