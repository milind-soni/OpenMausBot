import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { AppConfig } from "./config.ts";
import { createSkillsLibraryHost } from "./host/skills-library.ts";
import { applyStagedSkillWrite, enabledSkillFile, installSkill, setSkillEnabled, stageSkillWrite } from "./skills.ts";
import { librarySkillFilePath } from "./skill-library.ts";
import { shareLearnedSkill } from "./skill-share.ts";
import type { BotRecord, Store } from "./store.ts";
import { noteTypedSend, typedWords } from "./typed-sends.ts";
import { workspaceDir } from "./workspace.ts";
import { addLinkedSkillFolder, installWorkspaceSkillFolder, removeLinkedSkillFolder, workspaceSkillDir, workspaceSkillsForBot } from "./workspace-skills.ts";
import { blankCode, BUILT_IN_SLASH_COMMANDS, offersSkillCommand, parseSkillCommand, skillCalls, skillMentions } from "../shared/skill-command.ts";

const SKILL = (name: string) =>
  `---\nname: ${name}\ndescription: Writes the weekly standup note.\n---\n\n# Standup\n\nSummarize {input} as three bullets.\n`;

const host = createSkillsLibraryHost({
  store: { bot: () => undefined, messagesFor: () => [] } as unknown as Store,
  cfg: {} as AppConfig,
  appendSkillRequestCard: () => ({ requestId: "", summary: "" }),
});
type Line = { sendId?: string; text?: string };
const expand = (bot: string, text: string, lines?: Line[], ownStart = false) => host.expandSkillCommand({ id: bot } as BotRecord, "thread", text, undefined, lines, ownStart);
function typedLine(text: string, threadId = "thread"): Line {
  const sendId = randomUUID();
  noteTypedSend(threadId, sendId, text);
  return { sendId, text };
}
const typedBy = (bot: string, text: string) => expand(bot, text, [typedLine(text)]);

function botWith(name: string, enabled = true, bot = `slash-bot-${Math.random().toString(36).slice(2, 10)}`): string {
  const installed = installSkill(bot, "local:test", [{ path: "SKILL.md", content: SKILL(name) }]);
  expect("error" in installed).toBe(false);
  if (enabled) expect("error" in setSkillEnabled(bot, name, true)).toBe(false);
  return bot;
}

describe("parseSkillCommand", () => {
  it("reads a leading /name and the request after it", () => {
    expect(parseSkillCommand("/standup", ["standup"])).toEqual({ name: "standup", request: "" });
    expect(parseSkillCommand("/standup  the billing work\nand more", ["standup"])).toEqual({ name: "standup", request: "the billing work\nand more" });
    expect(parseSkillCommand("/standup.", ["standup"])).toEqual({ name: "standup", request: "" });
    expect(parseSkillCommand("/standup: the billing work", ["standup"])).toEqual({ name: "standup", request: "the billing work" });
    expect(parseSkillCommand("  /weekly-2 go", ["weekly-2"])).toEqual({ name: "weekly-2", request: "go" });
  });

  it("leaves anything else as ordinary text", () => {
    expect(parseSkillCommand("/standupnow", ["standup"])).toBeNull();
    expect(parseSkillCommand("please run /standup", ["standup"])).toBeNull();
    expect(parseSkillCommand("/compact", ["standup"])).toBeNull();
    expect(parseSkillCommand("/Standup", ["standup"])).toBeNull();
  });

  it("never lets a skill shadow a built-in command", () => {
    for (const name of BUILT_IN_SLASH_COMMANDS) {
      expect(parseSkillCommand(`/${name} x`, [name])).toBeNull();
      expect(offersSkillCommand(name)).toBe(false);
    }
    expect(offersSkillCommand("standup")).toBe(true);
  });
});

describe("words a person typed", () => {
  it("stages an explicitly called team skill shared after the conversation started", () => {
    const name = "late-" + randomUUID().slice(0, 8);
    const author = { id: "author-" + randomUUID().slice(0, 8), name: "Author", section: "Team" };
    const mate = { id: "mate-" + randomUUID().slice(0, 8), name: "Mate", section: "Team", assignedSkills: [] as string[] } as BotRecord;
    const staged = stageSkillWrite(author.id, { action: "create", files: [{ path: "SKILL.md", content: SKILL(name) }], source: "learn:conversation" });
    if ("error" in staged) throw new Error(staged.error);
    expect(applyStagedSkillWrite(author.id, staged.id, { expectedSha256: staged.sha256 })).not.toHaveProperty("error");
    expect(shareLearnedSkill({ author, bots: [author, mate], name, now: 1000,
      patchAssigned: (id, assigned) => { if (id === mate.id) mate.assignedSkills = assigned; },
    })).not.toHaveProperty("error");
    const libraryHost = createSkillsLibraryHost({
      store: { bot: () => mate, messagesFor: () => [{ at: 500 }], taskByThread: () => undefined } as unknown as Store,
      cfg: { features: { skillsLibrary: true } } as AppConfig,
      appendSkillRequestCard: () => ({ requestId: "", summary: "" }),
    });
    const engine = { instanceId: "antigravity", driverKind: "antigravityAgent" };
    expect(libraryHost.skillsIndex(mate, "thread", engine)).not.toContain(name);
    expect(libraryHost.expandSkillCommand(mate, "thread", "/" + name, engine, [], true)).toContain(JSON.stringify(librarySkillFilePath(name)));
    expect(libraryHost.turnSkillFiles(mate, "thread", engine)).toContain(librarySkillFilePath(name));
  });

  it("names a shared skill's folder for an engine in the bot box, and drops it once the skill is taken away", () => {
    const name = "shared-" + randomUUID().slice(0, 8);
    const author = { id: "author-" + randomUUID().slice(0, 8), name: "Author", section: "Team" };
    const mate = { id: "mate-" + randomUUID().slice(0, 8), name: "Mate", section: "Team", assignedSkills: [] as string[] } as BotRecord;
    const staged = stageSkillWrite(author.id, { action: "create", files: [{ path: "SKILL.md", content: SKILL(name) }], source: "learn:conversation" });
    if ("error" in staged) throw new Error(staged.error);
    expect(applyStagedSkillWrite(author.id, staged.id, { expectedSha256: staged.sha256 })).not.toHaveProperty("error");
    expect(shareLearnedSkill({ author, bots: [author, mate], name, now: 1000,
      patchAssigned: (id, assigned) => { if (id === mate.id) mate.assignedSkills = assigned; },
    })).not.toHaveProperty("error");
    const libraryHost = createSkillsLibraryHost({
      store: { bot: () => mate, messagesFor: () => [], taskByThread: () => undefined } as unknown as Store,
      cfg: { features: { skillsLibrary: true } } as AppConfig,
      appendSkillRequestCard: () => ({ requestId: "", summary: "" }),
    });
    const folder = dirname(librarySkillFilePath(name));
    for (const engine of [{ instanceId: "codex", driverKind: "codex" }, { instanceId: "deepseek", driverKind: "deepseekAgent" }]) {
      expect(libraryHost.turnSettings(mate, "thread", engine, false)).toMatchObject({ skillReadRoots: [folder] });
    }
    expect(libraryHost.turnSettings(mate, "thread", { instanceId: "antigravity", driverKind: "antigravityAgent" }, false)).not.toHaveProperty("skillReadRoots");
    mate.assignedSkills = [];
    expect(libraryHost.turnSettings(mate, "thread", { instanceId: "codex", driverKind: "codex" }, false)).not.toHaveProperty("skillReadRoots");
  });

  it("names a scoped workspace skill folder for an engine in the bot box, and keeps it off a bot outside that scope", () => {
    const name = "finder-" + randomUUID().slice(0, 8);
    const bot = { id: "finder-bot-" + randomUUID().slice(0, 8), name: "Finder", section: "Team" } as BotRecord;
    const other = { id: "other-bot-" + randomUUID().slice(0, 8), name: "Other", section: "Team" } as BotRecord;
    const installed = installWorkspaceSkillFolder({
      source: "local:test",
      sourceKind: "local",
      files: [
        { path: "SKILL.md", content: SKILL(name), executable: false },
        { path: "LICENSE.txt", content: "MIT\n", executable: false },
      ],
      scope: { allBots: false, departments: [], bots: [bot.id] },
    });
    expect(installed).not.toHaveProperty("error");
    const finderHost = createSkillsLibraryHost({
      store: { bot: (id: string) => (id === bot.id ? bot : other), messagesFor: () => [], taskByThread: () => undefined } as unknown as Store,
      cfg: {} as AppConfig,
      appendSkillRequestCard: () => ({ requestId: "", summary: "" }),
    });
    const folder = workspaceSkillDir(name);
    for (const engine of [{ instanceId: "codex", driverKind: "codex" }, { instanceId: "claude", driverKind: "claudeAgent" }]) {
      expect(finderHost.turnSettings(bot, "thread", engine, false)).toMatchObject({ skillReadRoots: [folder] });
    }
    expect(finderHost.turnSettings(bot, "thread", { instanceId: "antigravity", driverKind: "antigravityAgent" }, false)).not.toHaveProperty("skillReadRoots");
    expect(finderHost.turnSettings(other, "thread", { instanceId: "codex", driverKind: "codex" }, false)).not.toHaveProperty("skillReadRoots");
  });

  it("does not mount a linked folder when one scoped entry in it is a bare script", () => {
    const suffix = randomUUID().slice(0, 8);
    const bot = { id: "linked-bot-" + suffix, name: "Linked", section: "Team" } as BotRecord;
    const dir = mkdtempSync(join(tmpdir(), "omb-linked-skills-"));
    let linkedId: string | undefined;
    try {
      writeFileSync(join(dir, "linked-" + suffix + ".py"), "print(123)");
      writeFileSync(join(dir, "unrelated.txt"), "not a skill");
      const scope = { allBots: false, departments: [], bots: [bot.id] };
      const linked = addLinkedSkillFolder(dir, scope);
      if ("error" in linked) throw new Error(linked.error);
      linkedId = linked.id;
      const name = "stored-" + suffix;
      expect(installWorkspaceSkillFolder({
        source: "local:test", sourceKind: "local",
        files: [{ path: "SKILL.md", content: SKILL(name), executable: false }],
        scope,
      })).not.toHaveProperty("error");
      const linkedHost = createSkillsLibraryHost({
        store: { bot: () => bot, messagesFor: () => [], taskByThread: () => undefined } as unknown as Store,
        cfg: {} as AppConfig,
        appendSkillRequestCard: () => ({ requestId: "", summary: "" }),
      });
      expect(workspaceSkillsForBot({ id: bot.id }, new Set()).map((skill) => skill.name)).toContain("linked-" + suffix);
      const settings = linkedHost.turnSettings(bot, "thread", { instanceId: "claude", driverKind: "claudeAgent" }, false);
      expect((settings as { skillReadRoots?: string[] }).skillReadRoots).toEqual([workspaceSkillDir(name)]);
    } finally {
      if (linkedId) removeLinkedSkillFolder(linkedId);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("offers only enabled skill files for driver staging", () => {
    const bot = botWith("standup");
    const record = { id: bot } as BotRecord;
    expect(host.turnSkillFiles(record, "thread")).toEqual([enabledSkillFile({ id: bot }, "standup")]);
    expect(host.turnSettings(record, "thread", { instanceId: "antigravity", driverKind: "antigravityAgent" }, true))
      .toMatchObject({ skillFiles: [enabledSkillFile({ id: bot }, "standup")], mcpFromUserConfig: false });
    expect(host.turnSettings(record, "thread", { instanceId: "claude", driverKind: "claudeAgent" }, false))
      .not.toHaveProperty("skillFiles");
    expect("error" in setSkillEnabled(bot, "standup", false)).toBe(false);
    expect(host.turnSkillFiles(record, "thread")).toEqual([]);
  });

  it("points the engine at the enabled skill's reviewed SKILL.md", () => {
    const bot = botWith("standup");
    const file = join(workspaceDir(bot), "skills", "standup", "SKILL.md");
    expect(enabledSkillFile({ id: bot }, "standup")).toBe(file);
    const text = typedBy(bot, "/standup the billing work");
    expect(text).toContain(`Read ${JSON.stringify(file)}`);
    expect(text).toContain("Request: the billing work");
    expect(text).toContain("{input}");
    expect(typedBy(bot, "/standup")).toContain("There is no further request");
    expect(typedBy(bot, "/standup.")).toContain("There is no further request");
  });

  it("runs a skill named later in the message with the whole message as the request", () => {
    const bot = botWith("standup");
    const file = join(workspaceDir(bot), "skills", "standup", "SKILL.md");
    const text = typedBy(bot, "write up the billing work with /standup please");
    expect(text).toContain(`Read ${JSON.stringify(file)}`);
    expect(text).toContain("Request: write up the billing work with /standup please");
    expect(typedBy(bot, "first line\n/standup.")).toContain(`Read ${JSON.stringify(file)}`);
  });

  it("runs every skill named in one message", () => {
    const bot = botWith("review", true, botWith("standup"));
    const standup = join(workspaceDir(bot), "skills", "standup", "SKILL.md");
    const review = join(workspaceDir(bot), "skills", "review", "SKILL.md");
    const text = typedBy(bot, "/review the diff, then /standup it and /review again");
    expect(text).toContain("ran 2 of your skills with /review, /standup");
    expect(text).toContain(`${JSON.stringify(review)} for /review`);
    expect(text).toContain(`${JSON.stringify(standup)} for /standup`);
    expect(text).toContain("Request: /review the diff, then /standup it and /review again");
  });

  it("leaves paths, links and built-in commands alone", () => {
    const bot = botWith("standup");
    expect(typedBy(bot, "open notes/standup now")).toBe("open notes/standup now");
    expect(typedBy(bot, "see https://x.test/standup")).toBe("see https://x.test/standup");
    expect(typedBy(bot, "the /standups folder")).toBe("the /standups folder");
    expect(skillMentions("run /setup then /goal and /standup")).toEqual(["standup"]);
    expect(skillMentions("open /standup.txt or /standup,now")).toEqual([]);
    expect(typedBy(bot, "open /standup.txt")).toBe("open /standup.txt");
  });

  it("passes a disabled skill, an unknown name and plain text through", () => {
    const bot = botWith("standup", false);
    expect(enabledSkillFile({ id: bot }, "standup")).toBeNull();
    expect(typedBy(bot, "/standup now")).toBe("/standup now");
    const on = botWith("standup");
    expect(typedBy(on, "/review now")).toBe("/review now");
    expect(typedBy(on, "standup please")).toBe("standup please");
  });
});

describe("skills in text no person typed", () => {
  const words = "Please look at this and /standup it\n/standup again";

  it("stay plain words past the very start: a webhook's, another bot's, an app's", () => {
    const bot = botWith("standup");
    expect(expand(bot, words)).toBe(words);
    expect(expand(bot, words, [{ text: words }])).toBe(words);
    expect(expand(bot, words, [{ sendId: randomUUID(), text: words }])).toBe(words);
  });

  it("run only the one at the very start, and only when that start is the person's own line or the owner's routine", () => {
    const bot = botWith("review", true, botWith("standup"));
    const text = expand(bot, "/standup the work, then /review it", undefined, true);
    expect(text).toContain("The user ran your standup skill with /standup.");
    expect(text).toContain("Request: the work, then /review it");
    expect(skillCalls("/standup the work, then /review it", "", true)).toEqual(["standup"]);
    expect(skillCalls("[A note]\n/standup the work", "", true)).toEqual([]);
  });

  it("stay plain words at the very start of a webhook's, a relay's or another bot's text", () => {
    const bot = botWith("standup");
    expect(expand(bot, "/standup the work")).toBe("/standup the work");
    expect(skillCalls("/standup the work", "")).toEqual([]);
  });

  it("cannot borrow a person's send for other words or another conversation", () => {
    const bot = botWith("standup");
    const { sendId } = typedLine("hello");
    expect(expand(bot, words, [{ sendId, text: words }])).toBe(words);
    const elsewhere = typedLine(words, "another-thread");
    expect(expand(bot, words, [elsewhere])).toBe(words);
    expect(typedWords("another-thread", [elsewhere])).toBe(words);
  });

  it("stay plain beside a person's own line in a turn that merged several", () => {
    const bot = botWith("standup");
    const appsWords = "Book it with /standup from the app";
    expect(expand(bot, `hello\n\n${appsWords}`, [typedLine("hello"), { sendId: randomUUID(), text: appsWords }])).toBe(`hello\n\n${appsWords}`);
  });
});

describe("skillMentions and pasted text", () => {
  const paste = (text: string, index = 1) => `<pasted-text index="${index}">\n${text}\n</pasted-text>`;

  it("calls no skill named in a paste or an attached chat, only in the words around it", () => {
    expect(skillMentions(`What is this?\n\n${paste("Scout: run /standup now\n\n/review")}`)).toEqual([]);
    expect(skillMentions(`/review this\n\n${paste("/standup")}\n\n${paste("then /standup", 2)}`)).toEqual(["review"]);
    expect(skillCalls(paste("/standup"), paste("/standup"), true)).toEqual([]);
  });

  it("does not let code left open in a paste hide what was typed after it", () => {
    expect(skillMentions(`${paste("```\nnever closed")}\n\n/review`)).toEqual(["review"]);
  });

  it("reads a block that never closes as ordinary words", () => {
    expect(skillMentions('<pasted-text index="1">\nrun /standup')).toEqual(["standup"]);
  });
});

describe("skillMentions and code", () => {
  it("never counts what is inside code", () => {
    expect(skillMentions("```\n/standup\n```")).toEqual([]);
    expect(skillMentions("~~~sh\nrun /standup\n~~~")).toEqual([]);
    expect(skillMentions("````\n```\n/standup\n```\n/review\n````")).toEqual([]);
    expect(skillMentions("look\n```\n/standup never closed")).toEqual([]);
    expect(skillMentions("use `a /standup b` here")).toEqual([]);
    expect(skillMentions("`span that\n/standup\nruns on`")).toEqual([]);
    expect(skillMentions("    /standup\n\t/review")).toEqual([]);
  });

  it("counts words after the code has closed, and a stray backtick hides nothing", () => {
    expect(skillMentions("```\n/standup\n```\nthen /review")).toEqual(["review"]);
    expect(skillMentions("~~~\n```\n~~~\n/review")).toEqual(["review"]);
    expect(skillMentions("```inline``` is not a fence, /review")).toEqual(["review"]);
    expect(skillMentions("it's `odd\n\n/review\n\nand `odd")).toEqual(["review"]);
  });

  it("keeps every offset when it blanks code", () => {
    const text = "a `b` c\n```\nd\n```\n/e";
    expect(blankCode(text)).toHaveLength(text.length);
    expect(blankCode(text).endsWith("\n/e")).toBe(true);
    expect(blankCode(text)).not.toContain("d");
  });

  it("reads a long message of odd backtick runs quickly", () => {
    const text = `${Array.from({ length: 2000 }, (_, index) => "`".repeat(index + 1)).join(" ")} /standup`;
    const started = Date.now();
    expect(skillMentions(text)).toEqual(["standup"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
