import { readFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { OptionCardData } from "../../shared/wire.ts";
import type { BotRecord } from "../store.ts";
import { flushDecisionLog } from "../decision-log.ts";
import { installWorkspaceSkillFolder, readWorkspaceIndex } from "../workspace-skills.ts";
import { installLibrarySkill, readSkillLibraryIndex, setLibrarySkillEveryBot, skillsLibraryRoot } from "../skill-library.ts";
import { createSkillCatalogHost } from "./skill-catalog-host.ts";

const SKILL = (name: string, body = "Use the folder.") =>
  `---\nname: ${name}\ndescription: Does ${name} work.\n---\n\n# ${name}\n\n${body}\n`;

const dirs: string[] = [];

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "skill-catalog-host-"));
  dirs.push(dataDir);
  const bot = { id: "b1", name: "Bot", color: "blue", threadId: "t1", assignedSkills: [] as string[] } as BotRecord;
  const messages: Array<{ id: string; card: OptionCardData }> = [];
  const store = {
    bot: (id: string) => id === bot.id ? bot : undefined,
    bots: [bot],
    patchBot: (id: string, patch: { assignedSkills?: string[] }) => {
      if (id === bot.id && patch.assignedSkills) bot.assignedSkills = patch.assignedSkills;
    },
    appendMessage: ((_threadId: string, message: { card: OptionCardData }) => {
      messages.push({ id: `m${messages.length}`, card: message.card });
    }) as never,
    patchMessage: ((_threadId: string, id: string, patch: { card: OptionCardData }) => {
      const found = messages.find((message) => message.id === id);
      if (found) found.card = patch.card;
    }) as never,
    messagesFor: () => messages,
    groupByThread: () => undefined,
  };
  const host = createSkillCatalogHost({
    store: store as never,
    dataDir,
    libraryEnabled: () => true,
    visible: () => true,
    noteSkillChange: vi.fn(),
  });
  const shown = () => messages.at(-1)!;
  const approve = () => {
    const message = shown();
    const request = message.card.skillRequest!;
    return host.resolve({
      botId: bot.id,
      threadId: "t1",
      requestId: request.requestId,
      behavior: "allow",
      reviewedSha256: request.sha256,
    }, message.id, message.card, request);
  };
  return { dataDir, bot, host, store, messages, shown, approve };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await flushDecisionLog(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("skill catalog consent changes", () => {
  it("stages a complete workspace folder, shows its tree and diff, applies on approval, and undoes exactly", async () => {
    const { dataDir, bot, host, shown, approve } = setup();
    const created = installWorkspaceSkillFolder({
      source: "local",
      sourceKind: "local",
      files: [
        { path: "SKILL.md", content: SKILL("folder-skill", "Old body.") },
        { path: "scripts/run.sh", content: "echo old\n", executable: true },
      ],
      dataDir,
    });
    expect("error" in created).toBe(false);

    const staged = await host.stage(bot, "t1", {
      action: "update",
      skill_name: "folder-skill",
      skill_md: SKILL("folder-skill", "New body."),
      files: [
        { path: "scripts/run.sh", content: "echo new\n", executable: true },
        { path: "templates/report.md", content: "# Report\n" },
      ],
      gist: "Update two files",
    }, null);
    expect(staged).toMatchObject({ status: 201, body: { state: "pending", catalog: "update" } });
    expect(shown().card.skillRequest).toMatchObject({
      fileTree: [
        expect.objectContaining({ path: "SKILL.md" }),
        expect.objectContaining({ path: "scripts/run.sh", executable: true }),
        expect.objectContaining({ path: "templates/report.md" }),
      ],
      diff: expect.stringContaining("-Old body."),
      catalog: { operation: "update", kind: "workspace" },
    });
    expect(readFileSync(join(dataDir, "workspace-skills", "skills", "folder-skill", "scripts", "run.sh"), "utf8")).toBe("echo old\n");

    expect(approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(readFileSync(join(dataDir, "workspace-skills", "skills", "folder-skill", "scripts", "run.sh"), "utf8")).toBe("echo new\n");
    expect(readFileSync(join(dataDir, "workspace-skills", "skills", "folder-skill", "templates", "report.md"), "utf8")).toBe("# Report\n");

    const card = shown();
    expect(host.undo(bot.id, "t1", card.id, card.card.skillRequest!)).toEqual({ claimed: true, state: "undone" });
    expect(readFileSync(join(dataDir, "workspace-skills", "skills", "folder-skill", "scripts", "run.sh"), "utf8")).toBe("echo old\n");
    expect(() => readFileSync(join(dataDir, "workspace-skills", "skills", "folder-skill", "templates", "report.md"), "utf8")).toThrow();
  });

  it("applies workspace scope changes through the same consent card", async () => {
    const { dataDir, bot, host, approve } = setup();
    installWorkspaceSkillFolder({
      source: "local",
      sourceKind: "local",
      files: [{ path: "SKILL.md", content: SKILL("scoped-skill") }],
      dataDir,
    });
    expect(await host.stage(bot, "t1", {
      action: "scope",
      skill_name: "scoped-skill",
      departments: ["Engineering"],
      bots: ["b1"],
      devices: ["local"],
    }, null)).toMatchObject({ status: 201, body: { state: "pending", catalog: "scope" } });
    expect(approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(readWorkspaceIndex(dataDir)["scoped-skill"]!.scope).toMatchObject({
      allBots: false,
      departments: ["Engineering"],
      bots: ["b1"],
      devices: ["local"],
    });
  });

  it("applies directly with a one-click Undo where the bot's own changes apply directly", async () => {
    const { dataDir, bot, host, shown } = setup();
    installWorkspaceSkillFolder({
      source: "local",
      sourceKind: "local",
      files: [{ path: "SKILL.md", content: SKILL("direct-skill", "Before.") }],
      dataDir,
    });
    const result = await host.stage(bot, "t1", {
      action: "update",
      skill_name: "direct-skill",
      skill_md: SKILL("direct-skill", "After."),
    }, "full-access");
    expect(result).toMatchObject({ status: 201, body: { state: "applied", catalog: "update" } });
    expect(shown().card).toMatchObject({ autoApplied: true, answered: "allow", options: [] });
    expect(shown().card.skillRequest?.previous?.preview).toContain("Before.");
    expect(host.undo(bot.id, "t1", shown().id, shown().card.skillRequest!)).toEqual({ claimed: true, state: "undone" });
    expect(readFileSync(join(dataDir, "workspace-skills", "skills", "direct-skill", "SKILL.md"), "utf8")).toContain("Before.");
  });

  it("archives a workspace skill with Undo and restores it by rollback", async () => {
    const { dataDir, bot, host, approve } = setup();
    installWorkspaceSkillFolder({
      source: "local",
      sourceKind: "local",
      files: [{ path: "SKILL.md", content: SKILL("archived-skill") }],
      dataDir,
    });
    expect(await host.stage(bot, "t1", { action: "archive", skill_name: "archived-skill" }, null))
      .toMatchObject({ status: 201, body: { state: "pending", catalog: "archive" } });
    expect(approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(readWorkspaceIndex(dataDir)["archived-skill"]).toBeUndefined();

    expect(await host.stage(bot, "t1", { action: "rollback", skill_name: "archived-skill" }, null))
      .toMatchObject({ status: 201, body: { state: "pending", catalog: "rollback" } });
    expect(approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(readWorkspaceIndex(dataDir)["archived-skill"]).toBeDefined();
  });

  it("updates a shared library folder while keeping its every-bot flag and assignments", async () => {
    const { dataDir, bot, host, approve, shown } = setup();
    bot.assignedSkills = ["library-skill"];
    const root = skillsLibraryRoot(dataDir);
    installLibrarySkill({
      name: "library-skill",
      instructions: SKILL("library-skill", "Library old."),
      files: [{ path: "references/guide.md", content: "# Old guide\n" }],
      source: "test",
      reviewState: "approved",
      root,
    });
    expect(setLibrarySkillEveryBot("library-skill", true, root)).not.toHaveProperty("error");
    expect(await host.stage(bot, "t1", {
      action: "update",
      skill_name: "library-skill",
      skill_md: SKILL("library-skill", "Library new."),
      files: [{ path: "scripts/run.py", content: "print('ok')\n", executable: true }],
    }, null)).toMatchObject({ status: 201, body: { state: "pending" } });
    expect(approve()).toEqual({ claimed: true, outcome: "allowed-once" });
    expect(readSkillLibraryIndex(root)["library-skill"]).toMatchObject({
      everyBot: true,
      files: ["references/guide.md", "scripts/run.py"],
    });
    expect(readFileSync(join(root, "skills", "library-skill", "scripts", "run.py"), "utf8")).toBe("print('ok')\n");
    expect(bot.assignedSkills).toContain("library-skill");
    const card = shown();
    expect(host.undo(bot.id, "t1", card.id, card.card.skillRequest!)).toEqual({ claimed: true, state: "undone" });
    expect(readSkillLibraryIndex(root)["library-skill"]).toMatchObject({ files: ["references/guide.md"] });
  });
});
