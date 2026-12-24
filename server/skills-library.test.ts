import { createHash } from "node:crypto";
import { describe, expect, it, beforeEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "./config.ts";

// config.ts resolves DATA_DIR at import time, so point this suite at a scratch dir before any module loads.
process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "omb-skills-library-"));

const library = await import("./skill-library.ts");
const skills = await import("./skills.ts");
const { skillsSystemPrompt } = await import("./skills-index.ts");
const config = await import("./config.ts");

const SKILL = (name: string, body = "Do the thing.") =>
  `---\nname: ${name}\ndescription: Reviews a PR the way this team reviews PRs.\n---\n\n# ${name}\n\n${body}\n`;
const TAGGED = (name: string, tags: string) =>
  `---\nname: ${name}\ndescription: Browsing tags on chip rows.\ntags: ${tags}\n---\n\n# ${name}\n\nDo the thing.\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

let bot: string;
beforeEach(() => {
  bot = `lib-bot-${Math.random().toString(36).slice(2, 10)}`;
});

describe("skills library store", () => {
  it("installs a skill: bytes on disk, entry in the index, listing, invalidation event", () => {
    const events: Array<{ kind: string; name: string }> = [];
    library.skillLibraryEvents.on("invalidate", (event) => events.push(event));
    const listing = library.installLibrarySkill({
      name: "code-review",
      instructions: SKILL("code-review"),
      source: "https://example.com/skills",
      reviewState: "approved",
    });
    expect("error" in listing).toBe(false);
    if ("error" in listing) return;
    expect(listing).toMatchObject({ name: "code-review", enabled: true, editable: false, source: "https://example.com/skills" });
    expect(existsSync(join(library.skillsLibraryRoot(), "skills", "code-review", "SKILL.md"))).toBe(true);
    const index = library.readSkillLibraryIndex();
    expect(index["code-review"]).toMatchObject({ sha256: sha256(SKILL("code-review")), reviewState: "approved" });
    expect(events).toContainEqual({ kind: "install", name: "code-review" });
    expect(library.readLibrarySkillFile("code-review")).toBe(SKILL("code-review"));
  });

  it("is idempotent for identical bytes and refuses a different skill under the same name", () => {
    // Fresh root: this suite shares one scratch DATA_DIR, and this test asserts the exact index contents.
    const root = mkdtempSync(join(tmpdir(), "omb-skills-library-"));
    const first = library.installLibrarySkill({ name: "deploy", instructions: SKILL("deploy"), source: "a", root });
    expect("error" in first).toBe(false);
    const again = library.installLibrarySkill({ name: "deploy", instructions: SKILL("deploy"), source: "b", root });
    expect("error" in again).toBe(false);
    if ("error" in again) return;
    expect(again.source).toBe("a");
    const clash = library.installLibrarySkill({ name: "deploy", instructions: SKILL("deploy", "Different body."), source: "c", root });
    expect(clash).toEqual({ error: 'a skill named "deploy" is already in the library — choose a different name' });
    expect(Object.keys(library.readSkillLibraryIndex(root))).toEqual(["deploy"]);
  });

  it("refuses to install over an unreadable or invalid index instead of resetting it", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-skills-library-"));
    writeFileSync(join(root, "index.json"), "{not json");
    const unreadable = library.installLibrarySkill({ name: "deploy", instructions: SKILL("deploy"), source: "a", root });
    expect(unreadable).toEqual({ error: "the skills library index could not be read" });
    expect(readFileSync(join(root, "index.json"), "utf8")).toBe("{not json");
    expect(existsSync(join(root, "skills", "deploy"))).toBe(false);

    writeFileSync(join(root, "index.json"), JSON.stringify({ deploy: { not: "an entry" } }));
    const invalid = library.installLibrarySkill({ name: "deploy", instructions: SKILL("deploy"), source: "a", root });
    expect(invalid).toEqual({ error: "the skills library index is invalid" });
    expect(JSON.parse(readFileSync(join(root, "index.json"), "utf8"))).toEqual({ deploy: { not: "an entry" } });
  });

  it("stores frontmatter tags when the caller passes none, and prefers explicit tags", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-skills-library-"));
    const parsed = library.installLibrarySkill({ name: "tag-me", instructions: TAGGED("tag-me", "deploy, ops"), source: "a", root });
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed.tags).toEqual(["deploy", "ops"]);
    expect(library.readSkillLibraryIndex(root)["tag-me"]?.tags).toEqual(["deploy", "ops"]);

    const explicit = library.installLibrarySkill({ name: "tag-override", instructions: TAGGED("tag-override", "deploy"), source: "a", root, tags: ["custom"] });
    expect("error" in explicit).toBe(false);
    if ("error" in explicit) return;
    expect(explicit.tags).toEqual(["custom"]);
  });

  it("persists block-scalar descriptions and metadata.version, preferring package.release when present", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-skills-library-"));
    const blockMd = [
      "---",
      "name: block-versioned",
      "description: >-",
      "  Reviews database migrations",
      "  for safe index creation.",
      "metadata:",
      '  version: "1.7.0"',
      "---",
      "",
      "# Block Versioned",
    ].join("\n");
    const installed = library.installLibrarySkill({ name: "block-versioned", instructions: blockMd, source: "local-import", root });
    expect("error" in installed).toBe(false);
    if ("error" in installed) return;
    expect(installed.description).toBe("Reviews database migrations for safe index creation.");
    expect(installed.version).toBe("1.7.0");
    expect(library.readSkillLibraryIndex(root)["block-versioned"]?.version).toBe("1.7.0");

    const updatedMd = blockMd.replace('"1.7.0"', '"1.8.0"');
    const updated = library.updateLibrarySkill({
      name: "block-versioned",
      instructions: updatedMd,
      expectSha256: installed.sha256,
      root,
    });
    expect("error" in updated || "stale" in updated).toBe(false);
    if ("error" in updated || "stale" in updated) return;
    expect(updated.version).toBe("1.8.0");

    const packaged = library.installLibrarySkill({
      name: "org-versioned",
      instructions: blockMd.replace("block-versioned", "org-versioned"),
      source: "org:acme/skills",
      package: { installId: "a".repeat(32), key: "org-versioned", release: "2.4.0", r: "b".repeat(64), w: "c".repeat(64) },
      root,
    });
    expect("error" in packaged).toBe(false);
    if (!("error" in packaged)) expect(packaged.version).toBe("2.4.0");
  });

  it("fails closed on tampered bytes: listing disabled with a warning, reads return null", () => {
    library.installLibrarySkill({ name: "audit", instructions: SKILL("audit"), source: "a", reviewState: "approved" });
    writeFileSync(join(library.skillsLibraryRoot(), "skills", "audit", "SKILL.md"), SKILL("audit", "Tampered."), { mode: 0o600 });
    const [listing] = library.listLibrarySkills().filter((skill) => skill.name === "audit");
    expect(listing.enabled).toBe(false);
    expect(listing.warnings).toContain("stored skill files changed after review — enablement is blocked");
    expect(library.readLibrarySkillFile("audit")).toBeNull();
    const approve = library.setLibrarySkillReviewState("audit", "approved");
    expect(approve).toEqual({ error: "stored skill files changed after review — the library entry cannot be approved" });
  });

  it("stores a whole skill folder, records its GitHub origin and blocks it once a file beside SKILL.md changes", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-skills-library-"));
    const github = { owner: "x", repo: "y", ref: "HEAD", commit: "b".repeat(40), path: "skills/folder-skill" };
    mkdirSync(join(root, "skills", "folder-skill"), { recursive: true });
    writeFileSync(join(root, "skills", "folder-skill", "left-by-a-crash.md"), "unreferenced");
    const listing = library.installLibrarySkill({
      name: "folder-skill",
      instructions: SKILL("folder-skill"),
      source: "github.com/x/y/skills/folder-skill",
      reviewState: "approved",
      files: [
        { path: "references/guide.md", content: "# Guide\n" },
        { path: "scripts/run.sh", content: "#!/bin/sh\necho run\n", executable: true },
      ],
      skippedFiles: ["video.mp4"],
      github,
      root,
    });
    expect(listing).toMatchObject({ name: "folder-skill", enabled: true, skippedFiles: ["video.mp4"], github, warnings: [] });
    const folder = join(root, "skills", "folder-skill");
    expect(readFileSync(join(folder, "references", "guide.md"), "utf8")).toBe("# Guide\n");
    expect(existsSync(join(folder, "left-by-a-crash.md"))).toBe(false);
    expect(library.readSkillLibraryIndex(root)["folder-skill"]).toMatchObject({ filesSha256: expect.stringMatching(/^[a-f0-9]{64}$/), github });

    writeFileSync(join(folder, "scripts", "run.sh"), "#!/bin/sh\necho changed\n");
    const [changed] = library.listLibrarySkills(root);
    expect(changed).toMatchObject({ enabled: false, warnings: ["stored skill files changed after review — enablement is blocked"] });
    expect(library.installLibrarySkill({ name: "escapes", instructions: SKILL("escapes"), source: "a", files: [{ path: "../x.md", content: "x" }], root }))
      .toEqual({ error: expect.stringContaining("outside the skill folder") });
    expect(existsSync(join(root, "skills", "x.md"))).toBe(false);
    expect(library.readSkillLibraryIndex(root)["escapes"]).toBeUndefined();
  });

  it("toggles review state at library scope and emits an invalidation event", () => {
    library.installLibrarySkill({ name: "triage", instructions: SKILL("triage"), source: "a", reviewState: "approved" });
    const events: Array<{ kind: string; name: string }> = [];
    library.skillLibraryEvents.on("invalidate", (event) => events.push(event));
    const disabled = library.setLibrarySkillReviewState("triage", "disabled");
    expect("error" in disabled).toBe(false);
    if (!("error" in disabled)) expect(disabled.enabled).toBe(false);
    expect(library.readSkillLibraryIndex()["triage"]?.reviewState).toBe("disabled");
    expect(events).toContainEqual({ kind: "review-state", name: "triage" });
  });

  it("makes a reviewed library skill available to every bot, including bots without an assignment", () => {
    const name = `universal-${Math.random().toString(36).slice(2, 10)}`;
    const universal = library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" });
    expect("error" in universal).toBe(false);
    expect(library.setLibrarySkillEveryBot(name, true)).toMatchObject({ everyBot: true });
    try {
      expect(skills.resolveBotSkills({ id: `universal-${Math.random()}` }, [])).toEqual(expect.arrayContaining([
        expect.objectContaining({ name, enabled: true }),
      ]));
      // No assignment list means the library is off: an every-bot skill stays out too.
      expect(skills.resolveBotSkills({ id: `universal-${Math.random()}` }, undefined).map((skill) => skill.name)).not.toContain(name);
      // The bot's Skills page lists it as the bot's own library skill, not as one still to assign.
      const page = skills.listBotSkillsWithOrigin({ id: `universal-${Math.random()}` }, undefined);
      expect(page.skills.map((skill) => skill.name)).toContain(name);
      expect(page.library.map((skill) => skill.name)).not.toContain(name);
    } finally {
      expect(library.setLibrarySkillEveryBot(name, false)).toMatchObject({ everyBot: false });
    }
  });

  it("lists an every-bot skill in the turn index of a bot with no assignments, only while the library is on", async () => {
    const { createSkillsLibraryHost } = await import("./host/skills-library.ts");
    const name = `everyone-${Math.random().toString(36).slice(2, 10)}`;
    library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" });
    library.setLibrarySkillEveryBot(name, true);
    try {
      const record = { id: bot, threadId: "main" } as import("./store.ts").BotRecord;
      const hostWith = (cfg: AppConfig) => createSkillsLibraryHost({
        store: { bot: () => record, messagesFor: () => [], taskByThread: () => undefined } as unknown as import("./store.ts").Store,
        cfg,
        appendSkillRequestCard: () => ({ requestId: "", summary: "" }),
      });
      const on = hostWith({ features: { skillsLibrary: true } } as AppConfig);
      expect(on.skillsIndex(record, "main")).toContain(name);
      expect(on.skillsIndex(record, undefined)).toContain(name);
      expect(on.expandSkillCommand(record, "main", `/${name}`, undefined, [], true)).toContain(`ran your ${name} skill`);
      const off = hostWith({} as AppConfig);
      expect(off.skillsIndex(record, "main")).not.toContain(name);
      expect(off.expandSkillCommand(record, "main", `/${name}`, undefined, [], true)).toBe(`/${name}`);
    } finally {
      library.setLibrarySkillEveryBot(name, false);
    }
  });

  it("defaults the feature flag off and switches on only via features.skillsLibrary", () => {
    expect(library.skillsLibraryEnabled({} as AppConfig)).toBe(false);
    expect(library.skillsLibraryEnabled({ features: {} } as AppConfig)).toBe(false);
    expect(library.skillsLibraryEnabled({ features: { skillsLibrary: true } } as AppConfig)).toBe(true);
  });

  it("parseStoredConfig keeps features.skillsLibrary while stripping genuinely unknown keys", () => {
    const stored = config.parseStoredConfig({ features: { skillsLibrary: true, browser: true } });
    expect(stored).toEqual({ features: { skillsLibrary: true, browser: true } });
    expect(library.skillsLibraryEnabled(stored)).toBe(true);
    expect(library.skillsLibraryEnabled(config.parseStoredConfig({ features: { browser: true } }))).toBe(false);
    expect(config.parseStoredConfig({ features: { skillsLibrary: true, teleport: true } })).toEqual({
      features: { skillsLibrary: true },
    });
  });
});

describe("assignment resolution", () => {
  it("adds assigned library skills beside private ones, private winning name collisions", () => {
    skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: SKILL("shared-name", "Private copy.") }]);
    skills.setSkillEnabled(bot, "shared-name", true);
    library.installLibrarySkill({ name: "shared-name", instructions: SKILL("shared-name", "Library copy."), source: "lib", reviewState: "approved" });
    library.installLibrarySkill({ name: "library-only", instructions: SKILL("library-only"), source: "lib", reviewState: "approved" });

    const resolved = skills.resolveBotSkills({ id: bot }, ["shared-name", "library-only"]);
    expect(resolved.map((skill) => skill.name).sort()).toEqual(["library-only", "shared-name"]);
    const shared = resolved.find((skill) => skill.name === "shared-name")!;
    expect(shared.source).toBe("private:test");
    const only = resolved.find((skill) => skill.name === "library-only")!;
    expect(only.source).toBe("lib");
    expect(only.editable).toBe(false);
  });

  it("takes a shared skill off one bot and leaves the library copy and every other bot", () => {
    const name = `shared-${Math.random().toString(36).slice(2, 10)}`;
    const other = `lib-bot-${Math.random().toString(36).slice(2, 10)}`;
    const instructions = SKILL(name, "Shared steps.");
    expect("error" in library.installLibrarySkill({ name, instructions, source: "lib", reviewState: "approved" })).toBe(false);
    library.setLibrarySkillEveryBot(name, true);
    try {
      expect(skills.resolveBotSkills({ id: bot }, []).map((skill) => skill.name)).toContain(name);
      expect(skills.resolveBotSkills({ id: other }, []).map((skill) => skill.name)).toContain(name);
      expect(library.unassignLibrarySkill({ id: bot }, name, ["kept", name])).toEqual({ unassigned: true, assignedSkills: ["kept"] });
      expect(skills.resolveBotSkills({ id: bot }, ["kept"]).map((skill) => skill.name)).not.toContain(name);
      expect(skills.resolveBotSkills({ id: other }, []).map((skill) => skill.name)).toContain(name);
      expect(library.readLibrarySkillFile(name)).toBe(instructions);
      const page = skills.listBotSkillsWithOrigin({ id: bot }, ["kept"]);
      expect(page.skills.map((skill) => skill.name)).not.toContain(name);
      expect(page.library.map((skill) => skill.name)).toContain(name);
      expect(skills.resolveBotSkills({ id: bot }, [name]).map((skill) => skill.name)).toContain(name);
    } finally {
      expect(library.setLibrarySkillEveryBot(name, false)).toMatchObject({ everyBot: false });
    }
  });

  it("without assignments, resolution is exactly listSkills (the flag-off contract)", () => {
    skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: SKILL("solo") }]);
    library.installLibrarySkill({ name: "library-only", instructions: SKILL("library-only"), source: "lib", reviewState: "approved" });
    expect(skills.resolveBotSkills({ id: bot }, undefined)).toEqual(skills.listSkills(bot));
    expect(skills.resolveBotSkills({ id: bot }, [])).toEqual(skills.listSkills(bot));
  });

  it("renders assigned library skills into the prompt index with the library path", () => {
    skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: SKILL("own-skill") }]);
    skills.setSkillEnabled(bot, "own-skill", true);
    library.installLibrarySkill({ name: "library-skill", instructions: SKILL("library-skill"), source: "lib", reviewState: "approved" });

    const without = skillsSystemPrompt({ id: bot });
    expect(without).not.toContain("library-skill");
    const withLibrary = skillsSystemPrompt({ id: bot }, ["library-skill"]);
    expect(withLibrary).toContain("library-skill");
    expect(withLibrary).toContain(JSON.stringify(join(library.skillsLibraryRoot(), "skills", "library-skill", "SKILL.md")));
    expect(withLibrary).toContain("own-skill");
  });

  it("does not persist a hidden opt-out when unassigning a direct-only assigned library skill, while keeping opt-outs for wider grants", () => {
    const name = `direct-unassign-${Math.random().toString(36).slice(2, 10)}`;
    const installed = library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" });
    expect("error" in installed).toBe(false);

    try {
      // Unassigning a direct-only assignment removes it from assignedSkills without writing an opt-out.
      const directBot = { id: bot, section: "" };
      const removed = library.unassignLibrarySkill(directBot, name, [name]);
      expect(removed).toEqual({ unassigned: true, assignedSkills: [] });

      // Later turning everyBot on still grants the skill to this bot because no stale opt-out was recorded.
      expect(library.setLibrarySkillEveryBot(name, true)).toMatchObject({ everyBot: true });
      const listing = library.listLibrarySkills().find((entry) => entry.name === name)!;
      expect(library.libraryGrantFor(directBot, [])(listing)).toBe("everyBot");

      // Unassigning while everyBot applies DOES record a per-bot opt-out so this bot stays opted out.
      expect(library.unassignLibrarySkill(directBot, name, [])).toEqual({ unassigned: true });
      expect(library.libraryGrantFor(directBot, [])(listing)).toBeNull();
    } finally {
      library.setLibrarySkillOptOut(bot, name, false);
      library.setLibrarySkillEveryBot(name, false);
    }
  });
});

describe("renaming a shared skill's audience", () => {
  it("counts an every-bot holder as an audience and lets an opted-out bot go", async () => {
    const { createSkillsLibraryHost } = await import("./host/skills-library.ts");
    const name = `rename-wider-${Math.random().toString(36).slice(2, 10)}`;
    const to = `${name}-renamed`;
    const installed = library.installLibrarySkill({ name, instructions: SKILL(name), source: "learn:conversation", reviewState: "approved" });
    if ("error" in installed) throw new Error(installed.error);
    expect(library.setLibrarySkillEveryBot(name, true)).toMatchObject({ everyBot: true });
    const author = { id: `author-${Math.random().toString(36).slice(2, 10)}`, name: "Author", threadId: "thread", section: "", assignedSkills: [name], visibility: { people: ["author@example.com"] } };
    const company = { id: `company-${Math.random().toString(36).slice(2, 10)}`, name: "Company", threadId: "thread-company", section: "", visibility: "everyone" as const };
    const bots = [author, company];
    const store = {
      bots,
      bot: (id: string) => bots.find((bot) => bot.id === id),
      groupByThread: () => undefined,
      patchBot: (id: string, patch: { assignedSkills?: string[] }) => Object.assign(bots.find((bot) => bot.id === id)!, patch),
    } as unknown as import("./store.ts").Store;
    const host = createSkillsLibraryHost({
      store,
      cfg: { features: { skillsLibrary: true } } as AppConfig,
      appendSkillRequestCard: () => ({ requestId: "receipt", summary: "Renamed." }),
    });
    const from = author as unknown as import("./store.ts").BotRecord;
    try {
      const refused = host.harnessRename(from, "thread", name, to, installed.sha256, "full-access");
      expect(refused[0]).toBe(422);
      expect(String(refused[1].error)).toContain("Company");
      expect(library.readLibrarySkillFile(name)).not.toBeNull();

      library.setLibrarySkillOptOut(company.id, name, true);
      const applied = host.harnessRename(from, "thread", name, to, installed.sha256, "full-access");
      expect(applied[0]).toBe(201);
      expect(library.readLibrarySkillFile(to)).toContain("\n# " + to + "\n");
      // Undo moves the same skill, so it refuses the wider audience the forward rename refused.
      library.setLibrarySkillOptOut(company.id, to, false);
      const renamedSha = library.readSkillLibraryIndex()[to]!.sha256;
      const undone = host.undoRename(author.id, "thread", { id: "card-message", card: {} } as never, { action: "rename", name: to, from: name, sha256: renamedSha } as never);
      expect(undone).toMatchObject({ state: "invalid", status: 409 });
      expect(String((undone as { error?: string }).error)).toContain("Company");
      expect(library.readLibrarySkillFile(to)).not.toBeNull();
    } finally {
      library.setLibrarySkillOptOut(company.id, name, false);
      library.setLibrarySkillEveryBot(to, false);
      library.setLibrarySkillEveryBot(name, false);
    }
  });
});
