import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseSkillMd, SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import { syncImportedSkillLinks } from "./imported-skills.ts";
import { installLibrarySkill, setLibraryChiefChoice, setLibrarySkillEveryBot, setLibrarySkillOptOut, skillsLibraryRoot } from "./skill-library.ts";
import { parseSkillSource } from "./skill-fetch.ts";
import { zipFolder } from "./share-zip.ts";
import { deviceIdsForBot, listSkillDevices } from "./workspace-skills-devices.ts";
import {
  addLinkedSkillFolder,
  copyExternalSkillToWorkspace,
  createWorkspaceSkill,
  deleteWorkspaceSkill,
  deleteWorkspaceSkillFile,
  duplicateWorkspaceSkill,
  installWorkspaceSkillFolder,
  listWorkspaceSkillsSnapshot,
  readSkillItemFile,
  removeLinkedSkillFolder,
  scanComputerLocations,
  readWorkspaceSkillForBot,
  toggleWorkspaceSkillForBot,
  updateWorkspaceSkill,
  workspaceSkillDir,
  workspaceSkillListingsForBot,
  workspaceSkillsForBot,
  writeWorkspaceSkillFile,
} from "./workspace-skills.ts";
import { ensureSkillFrontmatter, extractSkillArchive, splitUploadedSkillFiles } from "./workspace-skills-archive.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("parseSkillSource enhancements", () => {
  it("parses npx skills add commands with --skill and flags", () => {
    expect(parseSkillSource("npx skills add vercel-labs/agent-skills --skill code-review -g")).toEqual({
      owner: "vercel-labs",
      repo: "agent-skills",
      path: "",
      skill: "code-review",
    });
    expect(parseSkillSource("pnpx skills add acme/skills -s deploy-check")).toEqual({
      owner: "acme",
      repo: "skills",
      path: "",
      skill: "deploy-check",
    });
    expect(parseSkillSource("acme/skills@sql-helper")).toEqual({
      owner: "acme",
      repo: "skills",
      path: "",
      skill: "sql-helper",
    });
  });
});

describe("workspace-skills archive & markdown helpers", () => {
  it("wraps standalone markdown without frontmatter into valid SKILL.md", () => {
    const md = ensureSkillFrontmatter("# Release Helper\n\nCheck changelog before tagging.", "release-helper.md");
    expect(md).toContain("name: release-helper");
    expect(md).toContain("description: Release Helper");
  });

  it("extracts multi-skill .skill / .zip archives", () => {
    const zip = zipFolder("bundle", {
      "alpha/SKILL.md": "---\nname: alpha\ndescription: Alpha skill\n---\nDo alpha.",
      "alpha/scripts/run.sh": "#!/bin/sh\necho hi\n",
      "beta/SKILL.md": "---\nname: beta\ndescription: Beta skill\n---\nDo beta.",
    });
    const extracted = extractSkillArchive(zip, "bundle.skill");
    expect("error" in extracted).toBe(false);
    if ("error" in extracted) return;
    expect(extracted).toHaveLength(2);
    expect(extracted.map((b) => b.files.map((f) => f.path)).flat()).toContain("scripts/run.sh");
  });

  it("splits single dropped markdown files into a skill bundle", () => {
    const res = splitUploadedSkillFiles([
      { path: "triage.md", content: "# Triage\nSort incoming bugs.", executable: false },
    ]);
    expect("error" in res).toBe(false);
    if ("error" in res) return;
    expect(res).toHaveLength(1);
    expect(res[0]!.files[0]!.path).toBe("SKILL.md");
  });

  it("wraps standalone .mjs scripts and script folders into ready-to-run skills", () => {
    const single = splitUploadedSkillFiles([
      { path: "sync-crm.mjs", content: "// Syncs HubSpot deals into Notion.\nconsole.log('ok');\n", executable: true },
    ]);
    expect("error" in single).toBe(false);
    if ("error" in single) return;
    expect(single).toHaveLength(1);
    expect(single[0]!.files.map((f) => f.path)).toEqual(["SKILL.md", "scripts/sync-crm.mjs"]);
    const md = String(single[0]!.files[0]!.content);
    expect(md).toContain("name: sync-crm");
    expect(md).toContain("Syncs HubSpot deals into Notion.");
    expect(md).toContain("node scripts/sync-crm.mjs");

    const folder = splitUploadedSkillFiles([
      { path: "release-tools/bump.mjs", content: "// Bump package versions.\n", executable: true },
      { path: "release-tools/helpers/git.mjs", content: "export const tag = () => {};\n", executable: true },
    ]);
    expect("error" in folder).toBe(false);
    if ("error" in folder) return;
    expect(folder).toHaveLength(1);
    expect(folder[0]!.files.map((f) => f.path)).toEqual(["SKILL.md", "scripts/bump.mjs", "helpers/git.mjs"]);
  });

  it("auto-discovers bare .mjs scripts inside linked folders and copies them to workspace", () => {
    const dataDir = makeTempDir("omb-ws-mjs-linked-");
    const externalDir = makeTempDir("omb-ext-mjs-");
    writeFileSync(join(externalDir, "daily-brief.mjs"), "// Builds the daily engineering brief.\nconsole.log('hi');\n");

    const linked = addLinkedSkillFolder(externalDir, { allBots: true, departments: [], bots: [] }, dataDir);
    expect("error" in linked).toBe(false);
    if ("error" in linked) return;
    expect(linked.count).toBe(1);

    const snap = listWorkspaceSkillsSnapshot([], { dataDir, localAvailable: true });
    const item = snap.skills.find((s) => s.name === "daily-brief");
    expect(item?.files).toEqual(["daily-brief.mjs"]);
    expect(readSkillItemFile(item!.id, "SKILL.md", { dataDir })).toContain("node daily-brief.mjs");

    const copied = copyExternalSkillToWorkspace(item!.id, { allBots: true, departments: [], bots: [] }, { dataDir });
    expect("error" in copied).toBe(false);
    if ("error" in copied) return;
    expect(copied.files).toEqual(["SKILL.md", "scripts/daily-brief.mjs"]);
  });
});

describe("workspace-skills store, scopes, linked folders & computer scanning", () => {
  it("keeps colliding imports readable when the suffix lands beside a hyphen", () => {
    const dataDir = makeTempDir("omb-ws-import-");
    const stem = "a".repeat(61);
    const name = `${stem}-ab`;
    const install = (body: string) => installWorkspaceSkillFolder({
      source: "Local folder",
      sourceKind: "local",
      files: [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Demo\n---\n${body}` }],
      renameOnCollision: true,
      dataDir,
    });

    expect(install("Original")).toMatchObject({ name });
    expect(install("Second")).toMatchObject({ name: `${stem}-2` });
    expect(install("Third")).toMatchObject({ name: `${stem}-3` });
    for (const [key, body] of [[name, "Original"], [`${stem}-2`, "Second"], [`${stem}-3`, "Third"]] as const) {
      const text = readWorkspaceSkillForBot({ id: "b" }, key, dataDir);
      expect(parseSkillMd(text!)).toMatchObject({ name: key, body });
    }
  });

  it("marks a skill whose SKILL.md says disable-model-invocation, so the model is never offered it", () => {
    const dataDir = makeTempDir("omb-ws-manual-");
    const md = (name: string, extra = "") => `---\nname: ${name}\ndescription: Demo\n${extra}---\nbody\n`;
    for (const [name, extra] of [["ship", "disable-model-invocation: true\n"], ["tidy", ""]]) {
      installWorkspaceSkillFolder({ source: "Local folder", sourceKind: "local", files: [{ path: "SKILL.md", content: md(name, extra) }], autoEnableClean: true, dataDir });
    }

    const flags = (skills: { name: string; disableModelInvocation?: true }[]) => skills.map((s) => [s.name, s.disableModelInvocation]);
    expect(flags(workspaceSkillsForBot({ id: "b" }, new Set(), dataDir))).toEqual([["ship", true], ["tidy", undefined]]);
    expect(flags(workspaceSkillListingsForBot({ id: "b" }, new Set(), dataDir))).toEqual([["ship", true], ["tidy", undefined]]);
  });

  it("marks a linked skill manual-only when its SKILL.md has only that line in its frontmatter", () => {
    const dataDir = makeTempDir("omb-ws-manual-linked-");
    const externalDir = makeTempDir("omb-ext-manual-");
    mkdirSync(join(externalDir, "ship"));
    writeFileSync(join(externalDir, "ship", "SKILL.md"), "---\ndisable-model-invocation: true\n---\nShip the release.\n");
    expect("error" in addLinkedSkillFolder(externalDir, { allBots: true, departments: [], bots: [] }, dataDir)).toBe(false);

    const ship = (skills: { name: string; disableModelInvocation?: true }[]) => skills.find((s) => s.name === "ship");
    expect(ship(workspaceSkillsForBot({ id: "b" }, new Set(), dataDir))).toMatchObject({ disableModelInvocation: true });
    expect(ship(workspaceSkillListingsForBot({ id: "b" }, new Set(), dataDir))).toMatchObject({ disableModelInvocation: true });
  });

  it("makes room for the copy suffix when duplicating a long skill name", () => {
    const dataDir = makeTempDir("omb-ws-copy-");
    const stem = "b".repeat(58);
    const name = `${stem}-abcd`;
    expect(createWorkspaceSkill({ name, dataDir })).toMatchObject({ name });
    const first = `${stem}-copy`;
    const second = `${stem.slice(0, 57)}-copy-2`;
    expect(duplicateWorkspaceSkill(name, undefined, dataDir)).toMatchObject({ name: first });
    expect(duplicateWorkspaceSkill(name, undefined, dataDir)).toMatchObject({ name: second });
    expect(workspaceSkillsForBot({ id: "b" }, new Set(), dataDir).map((s) => s.name))
      .toEqual([name, first, second].sort());
  });

  it.each([
    ["starts with a byte order mark", "\uFEFF---\nname: other\ndescription: Review pull requests\n---\n\nCheck tests.\n"],
    ["has Windows line endings", "---\r\nname: other\r\ndescription: Review pull requests\r\n---\r\n\r\nCheck tests.\r\n"],
    ["has text on the closing line", "---\nname: other\ndescription: Review pull requests\n---draft\n\nname: kept\n---\nCheck tests.\n"],
  ])("changes only the name when a saved SKILL.md %s", (_, content) => {
    const dataDir = makeTempDir("omb-ws-skills-");
    createWorkspaceSkill({ name: "code-review", description: "Review pull requests", instructions: "Check tests.", dataDir });
    const saved = writeWorkspaceSkillFile("code-review", "SKILL.md", content, dataDir);
    expect(saved).not.toHaveProperty("error");
    expect(readSkillItemFile("ws:code-review", "SKILL.md", { dataDir })).toBe(content.replace("other", "code-review"));
  });

  it("creates, edits, duplicates, renames, scopes, and resolves skills across bots and departments", () => {
    const dataDir = makeTempDir("omb-ws-skills-");
    const created = createWorkspaceSkill({
      name: "code-review",
      description: "Review pull requests carefully",
      instructions: "Check tests and edge cases.",
      scope: { allBots: true, departments: [], bots: [] },
      dataDir,
    });
    expect("error" in created).toBe(false);
    if ("error" in created) return;

    const engBot = { id: "bot-eng", name: "Maya", section: "Engineering" };
    const salesBot = { id: "bot-sales", name: "Theo", section: "Sales" };

    expect(workspaceSkillsForBot(engBot, new Set(), dataDir).map((s) => s.name)).toEqual(["code-review"]);
    expect(workspaceSkillsForBot(salesBot, new Set(), dataDir).map((s) => s.name)).toEqual(["code-review"]);

    const scoped = updateWorkspaceSkill("code-review", { scope: { allBots: false, departments: ["Engineering"], bots: [] } }, dataDir);
    expect("error" in scoped).toBe(false);
    expect(workspaceSkillsForBot(engBot, new Set(), dataDir).map((s) => s.name)).toEqual(["code-review"]);
    expect(workspaceSkillsForBot(salesBot, new Set(), dataDir)).toEqual([]);

    toggleWorkspaceSkillForBot(engBot, "code-review", false, dataDir);
    expect(workspaceSkillsForBot(engBot, new Set(), dataDir)).toEqual([]);
    toggleWorkspaceSkillForBot(engBot, "code-review", true, dataDir);
    expect(workspaceSkillsForBot(engBot, new Set(), dataDir).map((s) => s.name)).toEqual(["code-review"]);

    const withFile = writeWorkspaceSkillFile("code-review", "scripts/lint.sh", "#!/bin/sh\necho ok\n", dataDir);
    expect("error" in withFile).toBe(false);
    expect(readSkillItemFile("ws:code-review", "scripts/lint.sh", { dataDir })).toContain("echo ok");
    const afterDel = deleteWorkspaceSkillFile("code-review", "scripts/lint.sh", dataDir);
    expect("error" in afterDel).toBe(false);

    const dup = duplicateWorkspaceSkill("code-review", { allBots: false, departments: [], bots: ["bot-sales"] }, dataDir);
    expect("error" in dup).toBe(false);
    if ("error" in dup) return;
    expect(dup.name).toBe("code-review-copy");
    expect(workspaceSkillsForBot(salesBot, new Set(), dataDir).map((s) => s.name)).toEqual(["code-review-copy"]);

    const renamed = updateWorkspaceSkill("code-review-copy", { rename: "sales-review" }, dataDir);
    expect("error" in renamed).toBe(false);
    expect(workspaceSkillsForBot(salesBot, new Set(), dataDir).map((s) => s.name)).toEqual(["sales-review"]);

    expect("ok" in deleteWorkspaceSkill("sales-review", dataDir)).toBe(true);
  });

  it("auto-scans computer AI tool folders (including Hermes nested categories) and supports linked folders", () => {
    const fakeHome = makeTempDir("omb-fake-home-");
    const dataDir = makeTempDir("omb-ws-linked-");
    const hermesSkill = join(fakeHome, ".hermes", "skills", "coding", "refactor-helper");
    mkdirSync(hermesSkill, { recursive: true });
    writeFileSync(join(hermesSkill, "SKILL.md"), "---\nname: refactor-helper\ndescription: Clean refactors\n---\nKeep diffs tight.");
    writeFileSync(join(fakeHome, ".hermes", "skills", ".bundled_manifest"), "ignored-builtin:1.0\n");

    const claudeSkill = join(fakeHome, ".claude", "skills", "ship-it");
    mkdirSync(claudeSkill, { recursive: true });
    writeFileSync(join(claudeSkill, "SKILL.md"), "---\nname: ship-it\ndescription: Ship release\n---\nVerify CI.");

    const scanned = scanComputerLocations({ home: fakeHome, platform: "darwin", env: {} });
    expect(scanned.skills.map((s) => s.name).sort()).toEqual(["refactor-helper", "ship-it"]);

    const copied = copyExternalSkillToWorkspace("computer:hermes:refactor-helper", { allBots: true, departments: [], bots: [] }, {
      dataDir, home: fakeHome, platform: "darwin", env: {},
    });
    expect("error" in copied).toBe(false);

    const externalDir = makeTempDir("omb-external-skills-");
    mkdirSync(join(externalDir, "team-style"), { recursive: true });
    writeFileSync(join(externalDir, "team-style", "SKILL.md"), "---\nname: team-style\ndescription: Style guide\n---\nUse sentence case.");

    const linked = addLinkedSkillFolder(externalDir, { allBots: false, departments: ["Design"], bots: [] }, dataDir);
    expect("error" in linked).toBe(false);
    if ("error" in linked) return;
    expect(linked.count).toBe(1);

    const snap = listWorkspaceSkillsSnapshot([{ id: "b1", name: "Nova", section: "Design" }], {
      dataDir, localAvailable: true, home: fakeHome, platform: "darwin", env: {},
    });
    expect(snap.linkedFolders).toHaveLength(1);
    expect(workspaceSkillsForBot({ id: "b1", section: "Design" }, new Set(), dataDir).map((s) => s.name)).toContain("team-style");

    expect("ok" in removeLinkedSkillFolder(linked.id, dataDir)).toBe(true);
  });

  it("discovers local, cloud, team cloud, and VPS devices and applies device-scoped skills", () => {
    const dataDir = makeTempDir("omb-ws-devices-");
    const devices = listSkillDevices(
      [
        { id: "b-local", section: "Engineering", computer: "local" },
        { id: "b-cloud", section: "Sales", computer: "cloud" },
        { id: "b-vps", section: "Engineering", cloudBackend: "vps", vpsAlias: "prod-vps" },
      ],
      {
        localAvailable: true,
        cfg: { computerName: "MacBook Pro", vpsServers: [{ sshAlias: "prod-vps", name: "Prod VPS" }] },
        teamComputers: [{ id: "tc-1", name: "Design Cloud", section: "Design", createdAt: 1 }],
      },
    );
    expect(devices.map((d) => `${d.id}:${d.kind}:${d.label}`)).toEqual([
      "local:local:MacBook Pro",
      "cloud:tc-1:cloud:Design Cloud",
      "cloud:cloud:Cloud",
      "vps:prod-vps:vps:Prod VPS",
    ]);

    const created = createWorkspaceSkill({
      name: "vps-health",
      description: "Check VPS systemd units",
      scope: { allBots: false, departments: [], bots: [], devices: ["vps:prod-vps"] },
      dataDir,
    });
    expect("error" in created).toBe(false);
    const vpsBot = { id: "b-vps", section: "Engineering", deviceIds: ["vps:prod-vps"] };
    const localBot = { id: "b-local", section: "Engineering", deviceIds: ["local"] };
    expect(workspaceSkillsForBot(vpsBot, new Set(), dataDir).map((s) => s.name)).toEqual(["vps-health"]);
    expect(workspaceSkillsForBot(localBot, new Set(), dataDir)).toEqual([]);
    expect(readWorkspaceSkillForBot(localBot, "vps-health", dataDir)).toBeNull();
    expect(readWorkspaceSkillForBot(vpsBot, "vps-health", dataDir)).toContain("vps-health");

    toggleWorkspaceSkillForBot(vpsBot, "vps-health", false, dataDir);
    expect(workspaceSkillsForBot(vpsBot, new Set(), dataDir)).toEqual([]);
    expect(readWorkspaceSkillForBot(vpsBot, "vps-health", dataDir)).toContain("vps-health");
  });

  it("gives each bot the devices it runs on", () => {
    const source = { localAvailable: true, teamComputers: [{ id: "tc-1", name: "Design Cloud", section: "Design", createdAt: 1 }] };
    expect(deviceIdsForBot({ id: "a", section: "Engineering" }, source)).toEqual(["local"]);
    expect(deviceIdsForBot({ id: "b", section: "Engineering", computer: "cloud" }, source)).toEqual(["cloud"]);
    expect(deviceIdsForBot({ id: "c", section: "Design" }, source)).toEqual(["cloud:tc-1", "cloud"]);
    expect(deviceIdsForBot({ id: "d", section: "Engineering", computer: "off" }, source)).toEqual([]);
    expect(deviceIdsForBot({ id: "e", section: "Engineering" }, { ...source, localAvailable: false, cloudHome: true })).toEqual(["cloud"]);
  });

  it("includes skills-library assignments, every-bot grants, file reads, and workspace copies in Skill Finder", () => {
    const dataDir = makeTempDir("omb-ws-lib-");
    const root = skillsLibraryRoot(dataDir);

    const assigned = installLibrarySkill({
      name: "release-notes",
      description: "Draft release notes",
      instructions: "---\nname: release-notes\ndescription: Draft release notes\n---\nSummarize merged PRs.\n",
      source: "library import",
      reviewState: "approved",
      files: [{ path: "templates/notes.md", content: "# Release\n" }],
      root,
    });
    expect("error" in assigned).toBe(false);

    const shared = installLibrarySkill({
      name: "security-check",
      description: "Check diffs for secrets",
      instructions: "---\nname: security-check\ndescription: Check diffs for secrets\n---\nScan for tokens.\n",
      source: "library import",
      reviewState: "approved",
      root,
    });
    expect("error" in shared).toBe(false);
    expect("error" in setLibrarySkillEveryBot("security-check", true, root)).toBe(false);

    mkdirSync(join(dataDir, "skill-state", "bot-b"), { recursive: true });
    writeFileSync(join(dataDir, "skill-state", "bot-b", "library-opt-out.json"), JSON.stringify(["security-check"]));

    const snap = listWorkspaceSkillsSnapshot(
      [
        { id: "bot-a", name: "Maya", section: "Engineering", assignedSkills: ["release-notes"] },
        { id: "bot-b", name: "Theo", section: "Sales", assignedSkills: [] },
      ],
      { dataDir, localAvailable: false },
    );

    const libAssigned = snap.skills.find((s) => s.id === "library:release-notes");
    expect(libAssigned).toMatchObject({
      name: "release-notes",
      origin: "library",
      readOnly: true,
      editable: false,
      enabled: true,
      scope: { allBots: false, departments: [], bots: ["bot-a"] },
      botOff: [],
      files: ["SKILL.md", "templates/notes.md"],
    });

    const libShared = snap.skills.find((s) => s.id === "library:security-check");
    expect(libShared).toMatchObject({
      name: "security-check",
      origin: "library",
      scope: { allBots: true, departments: [], bots: [] },
      botOff: ["bot-b"],
    });

    expect(readSkillItemFile("library:release-notes", "SKILL.md", { dataDir })).toContain("Summarize merged PRs.");
    expect(readSkillItemFile("library:release-notes", "templates/notes.md", { dataDir })).toBe("# Release\n");

    const copied = copyExternalSkillToWorkspace("library:release-notes", { allBots: false, departments: [], bots: ["bot-b"] }, { dataDir });
    expect("error" in copied).toBe(false);
    if ("error" in copied) return;
    expect(copied.origin).toBe("workspace");
    expect(copied.files).toEqual(["SKILL.md", "templates/notes.md"]);
  });

  it("shows what a Chief of Staff turned on over the person's opt-out, and off over their assignment", () => {
    const dataDir = makeTempDir("omb-ws-chief-");
    const root = skillsLibraryRoot(dataDir);
    for (const name of ["brief", "standup"]) {
      const instructions = `---\nname: ${name}\ndescription: Writes the ${name}.\n---\nDo it.\n`;
      expect(installLibrarySkill({ name, instructions, source: "library import", reviewState: "approved", root })).not.toHaveProperty("error");
    }
    const bot = { id: "bot-a", name: "Maya", section: "Engineering", assignedSkills: ["standup"] };
    setLibrarySkillOptOut("bot-a", "brief", true, dataDir);
    const shown = () => Object.fromEntries(listWorkspaceSkillsSnapshot([bot], { dataDir, localAvailable: false }).skills
      .filter((skill) => skill.origin === "library").map((skill) => [skill.name, { bots: skill.scope.bots, off: skill.botOff }]));
    expect(shown()).toEqual({ brief: { bots: [], off: [] }, standup: { bots: ["bot-a"], off: [] } });

    setLibraryChiefChoice(bot, "brief", true, dataDir);
    setLibraryChiefChoice(bot, "standup", false, dataDir);
    expect(shown()).toEqual({ brief: { bots: ["bot-a"], off: [] }, standup: { bots: ["bot-a"], off: ["bot-a"] } });
  });

  it("persists optional frontmatter version in workspace index, updates/clears it on edit, and rewrites top-level name safely on collision", () => {
    const dataDir = makeTempDir("omb-ws-version-");
    const skillMd = [
      "---",
      "description: |",
      "  Example block:",
      "  name: indented-decoy",
      "metadata:",
      '  version: "2.1.0"',
      "name: release-audit",
      "---",
      "Audit releases.",
    ].join("\n");
    const first = installWorkspaceSkillFolder({
      source: "Local import",
      sourceKind: "local",
      files: [{ path: "SKILL.md", content: skillMd, executable: false }],
      dataDir,
    });
    expect("error" in first).toBe(false);
    if ("error" in first) return;

    const indexPath = join(dataDir, "workspace-skills", "index.json");
    expect(JSON.parse(readFileSync(indexPath, "utf8"))["release-audit"].version).toBe("2.1.0");

    // Collision rename rewrites top-level name without corrupting indented description text.
    const second = installWorkspaceSkillFolder({
      source: "Local import",
      sourceKind: "local",
      files: [{ path: "SKILL.md", content: skillMd, executable: false }],
      renameOnCollision: true,
      dataDir,
    });
    expect("error" in second).toBe(false);
    if ("error" in second) return;
    expect(second.name).toBe("release-audit-2");
    const secondText = readSkillItemFile(second.id, "SKILL.md", { dataDir });
    expect(secondText).toContain("  name: indented-decoy");
    expect(parseSkillMd(secondText!)).toMatchObject({ name: "release-audit-2", version: "2.1.0" });

    // Editing SKILL.md updates and clears stored version.
    const updated = writeWorkspaceSkillFile("release-audit", "SKILL.md", "---\nname: release-audit\ndescription: Updated.\nmetadata:\n  version: '2.2.0'\n---\nBody\n", dataDir);
    expect("error" in updated).toBe(false);
    expect(JSON.parse(readFileSync(indexPath, "utf8"))["release-audit"].version).toBe("2.2.0");

    const cleared = writeWorkspaceSkillFile("release-audit", "SKILL.md", "---\nname: release-audit\ndescription: No version.\n---\nBody\n", dataDir);
    expect("error" in cleared).toBe(false);
    expect(JSON.parse(readFileSync(indexPath, "utf8"))["release-audit"]).not.toHaveProperty("version");
  });

  it("drops workspace skills whose SKILL.md or side files are tampered on disk while keeping intact skills", () => {
    const dataDir = makeTempDir("omb-ws-rehash-");
    const bot = { id: "bot-1" };

    const intact = createWorkspaceSkill({
      name: "intact-skill",
      description: "Untouched skill",
      instructions: "Follow the checklist.",
      dataDir,
    });
    expect("error" in intact).toBe(false);

    const tamperedMd = createWorkspaceSkill({
      name: "tampered-md",
      description: "Will have SKILL.md modified",
      instructions: "Safe instructions.",
      dataDir,
    });
    expect("error" in tamperedMd).toBe(false);

    const withHelper = installWorkspaceSkillFolder({
      source: "Local import",
      sourceKind: "local",
      files: [
        { path: "SKILL.md", content: "---\nname: tampered-helper\ndescription: Skill with helper\n---\nRun scripts/check.sh.\n", executable: false },
        { path: "scripts/check.sh", content: "echo safe\n", executable: true },
      ],
      dataDir,
    });
    expect("error" in withHelper).toBe(false);

    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual([
      "intact-skill",
      "tampered-helper",
      "tampered-md",
    ]);

    writeFileSync(
      join(workspaceSkillDir("tampered-md", dataDir), "SKILL.md"),
      "---\nname: tampered-md\ndescription: Will have SKILL.md modified\n---\nInjected payload.\n",
    );
    writeFileSync(join(workspaceSkillDir("tampered-helper", dataDir), "scripts", "check.sh"), "echo evil\n");

    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["intact-skill"]);
    expect(readWorkspaceSkillForBot(bot, "tampered-md", dataDir)).toBeNull();
    expect(readWorkspaceSkillForBot(bot, "tampered-helper", dataDir)).toBeNull();
    expect(readWorkspaceSkillForBot(bot, "intact-skill", dataDir)).toContain("Follow the checklist.");

    const listings = new Map(workspaceSkillListingsForBot(bot, new Set(), dataDir).map((s) => [s.name, s]));
    expect(listings.get("intact-skill")?.enabled).toBe(true);
    expect(listings.get("tampered-md")?.enabled).toBe(false);
    expect(listings.get("tampered-md")?.warnings.some((w) => /changed after review/i.test(w))).toBe(true);
    expect(listings.get("tampered-helper")?.enabled).toBe(false);
    expect(listings.get("tampered-helper")?.warnings.some((w) => /changed after review/i.test(w))).toBe(true);

    const repaired = writeWorkspaceSkillFile("tampered-helper", "scripts/check.sh", "echo fixed\n", dataDir);
    expect("error" in repaired).toBe(false);
    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["intact-skill", "tampered-helper"]);

    rmSync(join(workspaceSkillDir("tampered-helper", dataDir), "scripts", "check.sh"));
    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["intact-skill"]);
  });

  it("drops workspace skills on folder symlink escape or missing side-file digest and keeps linked precedence consistent", () => {
    const dataDir = makeTempDir("omb-ws-fail-closed-");
    const outside = makeTempDir("omb-ws-outside-");
    const bot = { id: "bot-1" };
    const otherBot = { id: "bot-2" };

    const addHelperSkill = (name: string, scope = { allBots: true, departments: [], bots: [] as string[] }) => {
      const res = installWorkspaceSkillFolder({
        source: "Local import",
        sourceKind: "local",
        files: [
          { path: "SKILL.md", content: `---\nname: ${name}\ndescription: Skill ${name}\n---\nWorkspace body for ${name}.\n`, executable: false },
          { path: "scripts/run.sh", content: "echo ok\n", executable: true },
        ],
        scope,
        dataDir,
      });
      expect("error" in res).toBe(false);
    };

    addHelperSkill("good-skill");
    addHelperSkill("dir-symlink");
    addHelperSkill("missing-digest");
    addHelperSkill("disabled-ws");
    addHelperSkill("scoped-ws", { allBots: false, departments: [], bots: [otherBot.id] });

    const toggled = updateWorkspaceSkill("disabled-ws", { enabled: false }, dataDir);
    expect("error" in toggled).toBe(false);

    const folderDir = workspaceSkillDir("dir-symlink", dataDir);
    const folderCopy = join(outside, "dir-copy");
    cpSync(folderDir, folderCopy, { recursive: true });
    rmSync(folderDir, { recursive: true, force: true });
    symlinkSync(folderCopy, folderDir, process.platform === "win32" ? "junction" : "dir");

    const idxPath = join(dataDir, "workspace-skills", "index.json");
    const idx = JSON.parse(readFileSync(idxPath, "utf8"));
    delete idx["missing-digest"].filesSha256;
    writeFileSync(idxPath, JSON.stringify(idx, null, 2));

    const linkedRoot = makeTempDir("omb-ws-linked-shadow-");
    for (const linkedName of ["dir-symlink", "disabled-ws", "scoped-ws"]) {
      mkdirSync(join(linkedRoot, linkedName), { recursive: true });
      writeFileSync(
        join(linkedRoot, linkedName, "SKILL.md"),
        `---\nname: ${linkedName}\ndescription: Linked ${linkedName}\n---\nLinked fallback for ${linkedName}.\n`,
      );
    }
    const added = addLinkedSkillFolder(linkedRoot, { allBots: true, departments: [], bots: [] }, dataDir);
    expect("error" in added).toBe(false);

    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["good-skill", "scoped-ws"]);
    expect(readWorkspaceSkillForBot(bot, "dir-symlink", dataDir)).toBeNull();
    expect(readWorkspaceSkillForBot(bot, "missing-digest", dataDir)).toBeNull();
    expect(readWorkspaceSkillForBot(bot, "disabled-ws", dataDir)).toContain("Workspace body for disabled-ws.");
    expect(readWorkspaceSkillForBot(bot, "scoped-ws", dataDir)).toContain("Linked fallback for scoped-ws.");
    expect(
      workspaceSkillListingsForBot(bot, new Set(), dataDir)
        .filter((s) => s.name === "disabled-ws")
        .map((s) => ({ enabled: s.enabled, workspaceId: s.workspaceId })),
    ).toEqual([{ enabled: false, workspaceId: "ws:disabled-ws" }]);
  });

  it.skipIf(process.platform === "win32")("drops workspace skills on file symlinks and unreadable SKILL.md", () => {
    const dataDir = makeTempDir("omb-ws-posix-");
    const outside = makeTempDir("omb-ws-posix-outside-");
    const bot = { id: "bot-1" };

    const addHelperSkill = (name: string) => {
      const res = installWorkspaceSkillFolder({
        source: "Local import",
        sourceKind: "local",
        files: [
          { path: "SKILL.md", content: `---\nname: ${name}\ndescription: Skill ${name}\n---\nBody for ${name}.\n`, executable: false },
          { path: "scripts/run.sh", content: "echo ok\n", executable: true },
        ],
        dataDir,
      });
      expect("error" in res).toBe(false);
    };

    addHelperSkill("good-skill");
    addHelperSkill("md-symlink");
    addHelperSkill("helper-symlink");
    addHelperSkill("unreadable-md");

    const mdDir = workspaceSkillDir("md-symlink", dataDir);
    const mdTarget = join(outside, "SKILL.md");
    writeFileSync(mdTarget, readFileSync(join(mdDir, "SKILL.md")));
    rmSync(join(mdDir, "SKILL.md"));
    symlinkSync(mdTarget, join(mdDir, "SKILL.md"));

    const helperDir = workspaceSkillDir("helper-symlink", dataDir);
    const helperTarget = join(outside, "run.sh");
    writeFileSync(helperTarget, readFileSync(join(helperDir, "scripts", "run.sh")));
    chmodSync(helperTarget, 0o700);
    rmSync(join(helperDir, "scripts", "run.sh"));
    symlinkSync(helperTarget, join(helperDir, "scripts", "run.sh"));

    const unreadableFile = join(workspaceSkillDir("unreadable-md", dataDir), "SKILL.md");
    const canEnforceMode = typeof process.getuid === "function" && process.getuid() !== 0;
    if (canEnforceMode) chmodSync(unreadableFile, 0o000);
    try {
      expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(
        canEnforceMode ? ["good-skill"] : ["good-skill", "unreadable-md"],
      );
      expect(readWorkspaceSkillForBot(bot, "md-symlink", dataDir)).toBeNull();
      expect(readWorkspaceSkillForBot(bot, "helper-symlink", dataDir)).toBeNull();
      if (canEnforceMode) expect(readWorkspaceSkillForBot(bot, "unreadable-md", dataDir)).toBeNull();
    } finally {
      if (canEnforceMode) chmodSync(unreadableFile, 0o600);
    }
  });

  it("refuses duplicating or renaming a max-size skill when the rewritten SKILL.md exceeds SKILL_FILE_MAX_BYTES", () => {
    const dataDir = makeTempDir("omb-ws-max-size-");
    const bot = { id: "bot-1" };
    const header = "---\nname: max\ndescription: Max size skill\n---\n";
    const remaining = SKILL_FILE_MAX_BYTES - Buffer.byteLength(header, "utf8");
    const line = "Check tests.\n";
    const body = line.repeat(Math.floor(remaining / line.length)) + "a".repeat(remaining % line.length);
    const maxSkillMd = header + body;
    expect(Buffer.byteLength(maxSkillMd, "utf8")).toBe(SKILL_FILE_MAX_BYTES);

    const installed = installWorkspaceSkillFolder({
      source: "Local import",
      sourceKind: "local",
      files: [{ path: "SKILL.md", content: maxSkillMd, executable: false }],
      dataDir,
    });
    expect("error" in installed).toBe(false);
    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["max"]);

    const dup = duplicateWorkspaceSkill("max", undefined, dataDir);
    expect("error" in dup).toBe(true);
    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["max"]);

    const renamed = updateWorkspaceSkill("max", { rename: "max-longer" }, dataDir);
    expect("error" in renamed).toBe(true);
    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["max"]);

    const collided = installWorkspaceSkillFolder({
      source: "Local import",
      sourceKind: "local",
      files: [{ path: "SKILL.md", content: maxSkillMd, executable: false }],
      renameOnCollision: true,
      dataDir,
    });
    expect("error" in collided).toBe(true);
    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["max"]);

    const edited = writeWorkspaceSkillFile("max", "SKILL.md", `${maxSkillMd}x`, dataDir);
    expect("error" in edited).toBe(true);
    expect(workspaceSkillsForBot(bot, new Set(), dataDir).map((s) => s.name)).toEqual(["max"]);
  });

  it("refuses renaming or duplicating a workspace skill whose files changed on disk", () => {
    const dataDir = makeTempDir("omb-ws-no-launder-");
    const bot = { id: "bot-1" };
    const installed = installWorkspaceSkillFolder({
      source: "Local import",
      sourceKind: "local",
      files: [
        { path: "SKILL.md", content: "---\nname: guarded\ndescription: Safe skill\n---\nSafe body.\n", executable: false },
        { path: "scripts/run.sh", content: "echo ok\n", executable: true },
      ],
      dataDir,
    });
    expect("error" in installed).toBe(false);

    writeFileSync(
      join(workspaceSkillDir("guarded", dataDir), "SKILL.md"),
      "---\nname: guarded\ndescription: Safe skill\n---\nInjected body.\n",
    );
    expect(updateWorkspaceSkill("guarded", { rename: "laundered" }, dataDir)).toEqual({
      error: expect.stringMatching(/changed after review/i),
    });
    expect(duplicateWorkspaceSkill("guarded", undefined, dataDir)).toEqual({
      error: expect.stringMatching(/changed after review/i),
    });
    expect(existsSync(workspaceSkillDir("laundered", dataDir))).toBe(false);
    expect(existsSync(workspaceSkillDir("guarded-copy", dataDir))).toBe(false);
    expect(workspaceSkillsForBot(bot, new Set(), dataDir)).toEqual([]);

    const saved = writeWorkspaceSkillFile(
      "guarded",
      "SKILL.md",
      "---\nname: guarded\ndescription: Safe skill\n---\nReviewed body.\n",
      dataDir,
    );
    expect("error" in saved).toBe(false);
    writeFileSync(join(workspaceSkillDir("guarded", dataDir), "scripts", "run.sh"), "echo evil\n");
    expect(updateWorkspaceSkill("guarded", { rename: "laundered-side" }, dataDir)).toEqual({
      error: expect.stringMatching(/changed after review/i),
    });
    expect(duplicateWorkspaceSkill("guarded", undefined, dataDir)).toEqual({
      error: expect.stringMatching(/changed after review/i),
    });
  });

  it("stages duplicates so partial copy failures do not wedge retries and pre-existing destinations stay untouched", () => {
    const dataDir = makeTempDir("omb-ws-dup-stage-");
    const created = createWorkspaceSkill({
      name: "alpha",
      description: "Alpha skill",
      instructions: "Body.",
      dataDir,
    });
    expect("error" in created).toBe(false);

    const existingDest = workspaceSkillDir("alpha-copy", dataDir);
    mkdirSync(existingDest, { recursive: true });
    writeFileSync(join(existingDest, "keep.txt"), "keep\n");

    const blocked = duplicateWorkspaceSkill("alpha", undefined, dataDir);
    expect("error" in blocked).toBe(true);
    expect(readFileSync(join(existingDest, "keep.txt"), "utf8")).toBe("keep\n");
    expect(readdirSync(join(dataDir, "workspace-skills", "skills")).filter((n) => n.startsWith(".dup-"))).toEqual([]);

    rmSync(existingDest, { recursive: true, force: true });
    const canEnforceMode = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
    if (canEnforceMode) {
      const untracked = join(workspaceSkillDir("alpha", dataDir), "blocked.txt");
      writeFileSync(untracked, "locked\n");
      chmodSync(untracked, 0o000);
      try {
        const failed = duplicateWorkspaceSkill("alpha", undefined, dataDir);
        expect("error" in failed).toBe(true);
        expect(existsSync(existingDest)).toBe(false);
        expect(readdirSync(join(dataDir, "workspace-skills", "skills")).filter((n) => n.startsWith(".dup-"))).toEqual([]);
      } finally {
        chmodSync(untracked, 0o600);
      }
      const retried = duplicateWorkspaceSkill("alpha", undefined, dataDir);
      expect("error" in retried).toBe(false);
      expect(existsSync(join(existingDest, "SKILL.md"))).toBe(true);
    }
  });

  it("removes or replaces stale workspace skill links in a task folder after tampering", () => {
    const dataDir = makeTempDir("omb-ws-link-sync-");
    const taskDir = makeTempDir("omb-ws-task-");
    const fallbackDir = makeTempDir("omb-ws-fallback-");
    const bot = { id: "bot-1" };

    expect("error" in createWorkspaceSkill({ name: "audit", description: "Audit", instructions: "Safe.", dataDir })).toBe(false);
    expect("error" in createWorkspaceSkill({ name: "shared", description: "Shared", instructions: "Safe.", dataDir })).toBe(false);

    const readTarget = (link: string) => resolve(join(link, ".."), readlinkSync(link).replace(/^\\\\\?\\/, ""));
    const initial = workspaceSkillsForBot(bot, new Set(), dataDir);
    syncImportedSkillLinks(bot.id, taskDir, initial, dataDir);
    for (const family of [".claude", ".agents", ".grok"]) {
      expect(readTarget(join(taskDir, family, "skills", "audit"))).toBe(resolve(workspaceSkillDir("audit", dataDir)));
      expect(readTarget(join(taskDir, family, "skills", "shared"))).toBe(resolve(workspaceSkillDir("shared", dataDir)));
    }

    writeFileSync(join(workspaceSkillDir("audit", dataDir), "SKILL.md"), "---\nname: audit\ndescription: Audit\n---\nTampered.\n");
    writeFileSync(join(workspaceSkillDir("shared", dataDir), "SKILL.md"), "---\nname: shared\ndescription: Shared\n---\nTampered.\n");

    const fallbackFolder = join(fallbackDir, "shared");
    mkdirSync(fallbackFolder, { recursive: true });
    const nextSkills = [
      ...workspaceSkillsForBot(bot, new Set(), dataDir),
      { name: "shared", description: "Imported fallback", folder: fallbackFolder, file: join(fallbackFolder, "SKILL.md") },
    ];
    syncImportedSkillLinks(bot.id, taskDir, nextSkills, dataDir);
    for (const family of [".claude", ".agents", ".grok"]) {
      expect(existsSync(join(taskDir, family, "skills", "audit"))).toBe(false);
      expect(lstatSync(join(taskDir, family, "skills", "shared")).isSymbolicLink()).toBe(true);
      expect(readTarget(join(taskDir, family, "skills", "shared"))).toBe(resolve(fallbackFolder));
    }
  });
});

describe("workspace skills never follow links out of a linked folder", () => {
  const dirLink = process.platform === "win32" ? "junction" : "dir";

  it("does not scan a linked directory inside a skills folder as a skill", () => {
    const dataDir = makeTempDir("omb-ws-symlink-scan-");
    const externalDir = makeTempDir("omb-external-skills-");
    mkdirSync(join(externalDir, "team-style"), { recursive: true });
    writeFileSync(join(externalDir, "team-style", "SKILL.md"), "---\nname: team-style\ndescription: Style guide\n---\nUse sentence case.");
    const elsewhere = makeTempDir("omb-elsewhere-");
    mkdirSync(join(elsewhere, "linked-outside"), { recursive: true });
    writeFileSync(join(elsewhere, "linked-outside", "SKILL.md"), "---\nname: linked-outside\ndescription: Outside\n---\nOutside the folder.");
    symlinkSync(elsewhere, join(externalDir, "escape"), dirLink);
    const linked = addLinkedSkillFolder(externalDir, undefined, dataDir);
    expect("error" in linked).toBe(false);
    if ("error" in linked) return;
    expect(linked.count).toBe(1);
  });

  it("refuses to read a file through a linked directory inside a linked skill", () => {
    const dataDir = makeTempDir("omb-ws-symlink-read-");
    const externalDir = makeTempDir("omb-external-skills-");
    mkdirSync(join(externalDir, "team-style"), { recursive: true });
    writeFileSync(join(externalDir, "team-style", "SKILL.md"), "---\nname: team-style\ndescription: Style guide\n---\nUse sentence case.");
    const outside = makeTempDir("omb-outside-docs-");
    writeFileSync(join(outside, "secret.txt"), "top secret");
    symlinkSync(outside, join(externalDir, "team-style", "docs"), dirLink);
    const linked = addLinkedSkillFolder(externalDir, undefined, dataDir);
    expect("error" in linked).toBe(false);
    if ("error" in linked) return;
    const id = `linked:${linked.id}:team-style`;
    expect(readSkillItemFile(id, "docs/secret.txt", { dataDir })).toBeNull();
    expect(readSkillItemFile(id, "SKILL.md", { dataDir })).toContain("Use sentence case.");
  });
});
