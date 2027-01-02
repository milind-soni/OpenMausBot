import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APP_LIMITS } from "../shared/app.ts";
import { JSX_PAGE_LIBRARIES, JSX_PAGE_MODULES } from "../shared/app-frame/jsx-page.ts";
import { BOT_HTML_CDNS } from "../shared/app-frame/csp.ts";
import {
  installLibrarySkill, librarySkillDirectory, librarySkillsForBot, listLibrarySkills, loadBundledSkills, loadUserSkills, mergeSkills, parseSkillManifest,
  readLibrarySkillFile, readSkillLibraryIndex, recoverLibrarySkillRename, renameLibrarySkill, renderSkillInstructions, selectBundledSkills, setLibrarySkillEveryBot,
  skillsLibraryRoot,
  type BundledSkill,
} from "./skill-library.ts";

const instructionsFor = (text: string, capabilities: string[], skills: BundledSkill[], options?: { includeRoot?: boolean }) =>
  renderSkillInstructions(selectBundledSkills(text, capabilities, skills), options);

const phone: BundledSkill = {
  directory: "/skills/phone-harness",
  instructions: "---\nname: phone-harness\ndescription: test\n---\nUse phone tools.",
  manifest: {
    id: "phone-harness",
    name: "Phone Harness",
    version: "0.1.0",
    description: "Control a phone",
    defaultEnabled: true,
    triggerTerms: ["android", "phone"],
    requiredCapabilities: ["phoneMcp"],
  },
};

describe("bundled skill library", () => {
  it("selects a skill only when both its trigger and capability are present", () => {
    const rendered = instructionsFor("Open Uber on my Android", ["phoneMcp"], [phone]);
    expect(rendered).toContain("Use phone tools");
    expect(rendered).not.toContain('root="/skills/phone-harness"');
    expect(instructionsFor("Open Uber on my Android", ["phoneMcp"], [phone], { includeRoot: true }))
      .toContain('root="/skills/phone-harness"');
    expect(instructionsFor("Open Uber on my Android", [], [phone])).toBe("");
    expect(instructionsFor("Write a poem", ["phoneMcp"], [phone])).toBe("");
  });

  it("requires the manifest id to match its isolated folder", () => {
    expect(() => parseSkillManifest({
      ...phone.manifest,
      id: "other-skill",
    }, "/skills/phone-harness")).toThrow(/invalid id/);
  });

  it("loads a user skill without letting a broken sibling disable it", () => {
    const root = mkdtempSync(join(tmpdir(), "openmausbot-skills-"));
    const valid = join(root, "file-expense");
    mkdirSync(valid);
    writeFileSync(join(valid, "manifest.json"), JSON.stringify({
      id: "file-expense", name: "File expense", version: "1.0.0", description: "File expenses",
      defaultEnabled: true, triggerTerms: ["expense"], requiredCapabilities: [],
    }));
    writeFileSync(join(valid, "SKILL.md"), "---\nname: file-expense\ndescription: File expenses\n---\nDo it safely.\n");
    const broken = join(root, "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, "manifest.json"), "not json");
    writeFileSync(join(broken, "SKILL.md"), "broken");

    expect(loadUserSkills(root).map((skill) => skill.manifest.id)).toEqual(["file-expense"]);
  });

  it("does not let a user skill shadow a bundled skill id", () => {
    expect(mergeSkills([phone], [{ ...phone, instructions: "user replacement" }])).toEqual([phone]);
  });

  it("treats a non-directory user skill root as empty", () => {
    const root = mkdtempSync(join(tmpdir(), "openmausbot-skills-root-"));
    const file = join(root, "not-a-directory");
    writeFileSync(file, "nope");
    expect(loadUserSkills(file)).toEqual([]);
  });
});

describe("bundled verification skill", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const instructions = skills.find((skill) => skill.manifest.id === "create-verification-skill")?.instructions ?? "";

  it("ships one reviewed authoring adapter", () => {
    const ids = skills.map((skill) => skill.manifest.id);
    expect(ids).toContain("create-verification-skill");
    expect(ids).not.toContain("maintain-verification-skill");
    expect(instructions).toContain("skill_manage");
    expect(instructions).not.toContain("~/.openmausbot");
    expect(instructions).not.toContain("propose_routine");
  });

  it("requires skill authoring and an explicit creation request", () => {
    for (const text of [
      "/create-verification-skill for my notes app",
      "can you make a verification skill so you can prove changes work",
    ]) {
      expect(selectBundledSkills(text, [], skills)).toEqual([]);
      expect(selectBundledSkills(text, ["skillAuthoring"], skills).map((skill) => skill.manifest.id))
        .toEqual(["create-verification-skill"]);
    }
  });

  it("does not mount for generic verification or maintenance phrasing", () => {
    for (const text of [
      "please verify the numbers in this invoice",
      "maintain the verification skill for atlas",
      "the verification skill is stale",
      "make a control cli",
      "create a feature map for my app",
    ]) {
      expect(selectBundledSkills(text, ["skillAuthoring"], skills)).toEqual([]);
    }
  });
});

describe("bundled data-dashboards skill", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const guide = skills.find((skill) => skill.manifest.id === "data-dashboards")?.instructions ?? "";
  const template = readFileSync(join(process.cwd(), "skills", "data-dashboards", "dashboard.html"), "utf8");
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((skill) => skill.manifest.id);

  it("mounts for dashboards and charts with no capability, and stays out of other turns", () => {
    for (const text of ["Build me a sales dashboard", "Chart revenue by month", "can you visualise this?", "Show our KPIs on a page", "make a graph of signups", "graph it by week"]) {
      expect(ids(text), text).toContain("data-dashboards");
    }
    for (const text of ["Write a paragraph about photography", "fix the typo in my biography", "summarize this email", "book a call for Friday"]) {
      expect(ids(text), text).not.toContain("data-dashboards");
    }
  });

  it("mounts for a page to look at, and its page guide names the shell's own building blocks and versions", () => {
    for (const text of ["Make me a pricing page", "build a landing page for the bake sale", "Can you mock-up a signup form as a page?", "a quick prototype of the settings screen"]) {
      expect(ids(text), text).toContain("data-dashboards");
    }
    for (const module of JSX_PAGE_MODULES.filter((name) => !name.includes("/"))) expect(guide, module).toContain(`\`${module}\``);
    const minor = (version: string) => version.split(".").slice(0, 2).join(".");
    expect(guide).toContain(`\`react\` (${minor(JSX_PAGE_LIBRARIES.react)})`);
    expect(guide).toContain(`\`echarts\` (${minor(JSX_PAGE_LIBRARIES.echarts)})`);
    expect(guide).toContain(`Tailwind classes (${minor(JSX_PAGE_LIBRARIES["@tailwindcss/browser"])})`);
  });

  it("keeps the guide short, in plain words, and pointing at its template", () => {
    expect(guide.split("\n").length).toBeLessThanOrEqual(150);
    expect(guide).not.toMatch(/\b(engines?|servers?)\b/i);
    expect(guide).toContain("dashboard.html");
  });

  it("ships a template that loads exact versions from a CDN a chat page allows, with room left for embedded data", () => {
    const urls = [...template.matchAll(/https:\/\/[^\s"'`)]+/g)].map((match) => match[0]);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(BOT_HTML_CDNS.some((cdn) => url === cdn || url.startsWith(`${cdn}/`)), url).toBe(true);
    for (const url of urls.filter((each) => each.includes("/npm/"))) expect(url, url).toMatch(/\/npm\/(@[\w-]+\/)?[\w.-]+@\d+\.\d+\.\d+\//);
    expect(template).toContain('id="embedded-data"');
    expect(Buffer.byteLength(template)).toBeLessThan(APP_LIMITS.htmlBytes / 4);
  });
});

describe("bundled connected-app-pages skill", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const guide = skills.find((skill) => skill.manifest.id === "connected-app-pages")?.instructions ?? "";
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((skill) => skill.manifest.id);

  it("mounts for a page or mini app over the person's own apps, and stays out of other turns", () => {
    for (const text of ["Make me a mini app for my inbox", "build a page that lists my open GitHub issues", "an app that shows my calendar this week"]) {
      expect(ids(text), text).toContain("connected-app-pages");
    }
    for (const text of ["summarize this email", "book a call for Friday", "Build me a sales dashboard", "fix the typo in my biography"]) {
      expect(ids(text), text).not.toContain("connected-app-pages");
    }
  });

  it("teaches the declaration and the page calls, with one worked example that reads and one button that changes", () => {
    expect(guide).toContain('"gmail:GMAIL_FETCH_EMAILS"');
    expect(guide).toContain('"mcp:notes:search"');
    expect(guide).toContain("mausbot.connectors.list()");
    expect(guide).toContain("mausbot.connectors.call(");
    expect(guide).toContain("a page someone shares never\ncarries an account");
    expect(guide.match(/```html/g)).toHaveLength(1);
  });
});

describe("bundled phone-connection skill", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const guide = skills.find((skill) => skill.manifest.id === "phone-connection")?.instructions ?? "";
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((skill) => skill.manifest.id);

  it("mounts when the phone can't reach the computer, with no capability, and stays out of other turns", () => {
    for (const text of ["My phone stopped connecting when I'm away from Wi-Fi", "the app says No route to your computer at 192.168.1.20",
      "Anywhere, through MausBot doesn't work", "why won't my phone connect on mobile data? my phone won't connect", "how do I pair my phone again?"]) {
      expect(ids(text), text).toContain("phone-connection");
    }
    for (const text of ["call my phone at 5pm", "Write a paragraph about photography", "book a call for Friday", "summarize this email", "check the wifi password in my notes"]) {
      expect(ids(text), text).not.toContain("phone-connection");
    }
  });

  it("recognizes the Wi-Fi pairing error even when the person pastes only the message", () => {
    for (const message of ["Couldn't reach the computer on this Wi-Fi", "Couldn’t reach the computer on this Wi-Fi"]) {
      expect(ids(message)).toContain("phone-connection");
    }
    expect(ids("Which devices are on this Wi-Fi?")).not.toContain("phone-connection");
  });

  it("tells the cause only from the live Phone link line, gives the fix, and rules out what can't help", () => {
    expect(guide).toContain("Same Wi-Fi"); expect(guide).toContain("Anywhere, through MausBot");
    expect(guide).toContain('starts "Phone link:"');
    expect(guide).toContain("update the MausBot app on that phone");
    expect(guide).toMatch(/open it once\s+on the same Wi-Fi as this computer/);
    expect(guide.indexOf("open it once"), "the easy way first").toBeLessThan(guide.indexOf("pair it again"));
    expect(guide).toContain("never say the link ended or that their app is too old");
    for (const futile of ["off and on", "Try reconnecting", "force-quitting", "VPN"]) expect(guide).toContain(futile);
    expect(guide.split("\n").length).toBeLessThanOrEqual(60);
  });

});

describe("bundled animated-avatar skill", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  it("loads GIF generation instructions for animated avatar requests", () => {
    for (const request of ["Make my avatar a GIF", "Create an animated avatar for Juniper", "Animate your avatar"]) {
      const prompt = instructionsFor(request, [], skills);
      expect(prompt, request).toContain('id="animated-avatar"');
      expect(prompt).toContain('"format": "gif"');
      expect(prompt).toContain("attached to the reply");
    }
  });

  it("stays out of static avatar and other image requests", () => {
    for (const request of ["Set bot avatar to this PNG", "Draw a logo for the team", "Make a GIF of a dancing cat"]) {
      expect(instructionsFor(request, [], skills)).not.toContain('id="animated-avatar"');
    }
  });
});

const renameSkillMd = (name: string, body = "Do the thing.") =>
  `---\nname: ${name}\ndescription: Reviews a PR the way this team reviews PRs.\ntags: review, ops\n---\n\n# ${name}\n\n${body}\n`;

const scratchRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "omb-skill-rename-"));
  return { root, dataDir: join(root, "data") };
};

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

describe("renaming a library skill", () => {
  it("refuses an invalid or taken name and same-name renames without moving anything", () => {
    const { root } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    installLibrarySkill({ name: "taken", instructions: renameSkillMd("taken"), source: "learn:test", reviewState: "approved", root });

    expect(renameLibrarySkill({ from: "old-name", to: "taken", expectSha256: installed.sha256, root }))
      .toEqual({ error: 'a skill named "taken" is already in the library — choose a different name' });
    expect(renameLibrarySkill({ from: "old-name", to: "Not A Name", expectSha256: installed.sha256, root }))
      .toEqual({ error: '"Not A Name" is not a valid skill name (lowercase letters, numbers and hyphens, at most 64)' });
    expect(renameLibrarySkill({ from: "old-name", to: "old-name", expectSha256: installed.sha256, root }))
      .toEqual({ error: "the new name is the same as the old one" });
    expect(readLibrarySkillFile("old-name", root)).toBe(renameSkillMd("old-name"));
    expect(readSkillLibraryIndex(root)["new-name"]).toBeUndefined();
  });

  it("rejects a stale revision, including bytes that changed after review", () => {
    const { root } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);

    expect(renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: "0".repeat(64), root })).toEqual({ stale: true });
    writeFileSync(join(librarySkillDirectory(root, "old-name"), "SKILL.md"), renameSkillMd("old-name", "Changed."), { mode: 0o600 });
    expect(renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: installed.sha256, root })).toEqual({ stale: true });
    expect(readSkillLibraryIndex(root)["old-name"]).toBeDefined();
    expect(existsSync(librarySkillDirectory(root, "new-name"))).toBe(false);
  });

  it("moves assignments, opt-outs, share records and a burger's saver to the new name", () => {
    const { root, dataDir } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    expect(setLibrarySkillEveryBot("old-name", true, root)).toMatchObject({ everyBot: true });
    const bots = [
      { id: "bot-a", assignedSkills: ["keep", "old-name"] },
      { id: "bot-b", assignedSkills: ["old-name"] },
      { id: "bot-c" },
    ];
    mkdirSync(join(dataDir, "skill-state", "bot-c"), { recursive: true });
    writeFileSync(join(dataDir, "skill-state", "bot-c", "library-opt-out.json"), JSON.stringify(["old-name", "other"]));
    writeFileSync(join(root, "pending-assignments.json"), JSON.stringify({ "bot-a": ["old-name"] }));
    writeFileSync(join(root, "shared-assignments.json"), JSON.stringify({ "old-name": { "other-skill": 5 }, "bot-b": { "old-name": 1000 } }));
    writeFileSync(join(root, "share-notes.json"), JSON.stringify({ "bot-b": { thread: ["old-name"] } }));
    writeFileSync(join(root, "skill-burger-savers.json"), JSON.stringify({ "old-name": "owner@example.com" }));

    const renamed = renameLibrarySkill({
      from: "old-name",
      to: "new-name",
      expectSha256: installed.sha256,
      root,
      dataDir,
      bots,
      patchAssigned: (botId, assignedSkills) => {
        const bot = bots.find((candidate) => candidate.id === botId)!;
        bot.assignedSkills = assignedSkills;
      },
    });
    if ("error" in renamed) throw new Error(renamed.error);
    expect(renamed).toMatchObject({ name: "new-name", everyBot: true, enabled: true });
    expect(bots.map((bot) => bot.assignedSkills)).toEqual([["keep", "new-name"], ["new-name"], undefined]);
    expect(readJson(join(dataDir, "skill-state", "bot-c", "library-opt-out.json"))).toEqual(["new-name", "other"]);
    expect(readJson(join(root, "pending-assignments.json"))).toEqual({ "bot-a": ["new-name"] });
    expect(readJson(join(root, "shared-assignments.json"))).toEqual({ "old-name": { "other-skill": 5 }, "bot-b": { "new-name": 1000 } });
    expect(readJson(join(root, "share-notes.json"))).toEqual({ "bot-b": { thread: ["new-name"] } });
    expect(readJson(join(root, "skill-burger-savers.json"))).toEqual({ "new-name": "owner@example.com" });
  });

  it("keeps files, digest, tags, package, GitHub origin and review state while rewriting the name and heading", () => {
    const { root } = scratchRoot();
    const github = { owner: "x", repo: "y", ref: "HEAD", commit: "c".repeat(40), path: "skills/old-name" };
    const installed = installLibrarySkill({
      name: "old-name",
      instructions: renameSkillMd("old-name"),
      source: "github.com/x/y/skills/old-name",
      reviewState: "approved",
      files: [
        { path: "references/guide.md", content: "# Guide\n" },
        { path: "scripts/run.sh", content: "#!/bin/sh\necho run\n", executable: true },
      ],
      warnings: ["a warning"],
      skippedFiles: ["video.mp4"],
      package: { installId: "a".repeat(32), key: "k", release: "1.0.0", r: "b".repeat(64), w: "d".repeat(64) },
      github,
      root,
    });
    if ("error" in installed) throw new Error(installed.error);
    const before = readSkillLibraryIndex(root)["old-name"]!;

    const renamed = renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: installed.sha256, root });
    if ("error" in renamed) throw new Error(renamed.error);
    const after = readSkillLibraryIndex(root)["new-name"]!;
    expect(readSkillLibraryIndex(root)["old-name"]).toBeUndefined();
    expect(after).toMatchObject({
      name: "new-name",
      description: before.description,
      tags: before.tags,
      files: before.files,
      filesSha256: before.filesSha256,
      package: before.package,
      github: before.github,
      reviewState: "approved",
      warnings: before.warnings,
      skippedFiles: before.skippedFiles,
    });
    expect(readFileSync(join(librarySkillDirectory(root, "new-name"), "references", "guide.md"), "utf8")).toBe("# Guide\n");
    expect(readFileSync(join(librarySkillDirectory(root, "new-name"), "scripts", "run.sh"), "utf8")).toBe("#!/bin/sh\necho run\n");
    const text = readLibrarySkillFile("new-name", root)!;
    expect(text).toContain("name: new-name");
    expect(text).toContain("# new-name");
    expect(text).not.toContain("name: old-name");
    expect(text).toContain("description: Reviews a PR the way this team reviews PRs.");
    expect(text).toContain("tags: review, ops");
    expect(readLibrarySkillFile("old-name", root)).toBeNull();
    expect(listLibrarySkills(root).map((skill) => skill.name)).toEqual(["new-name"]);
  });

  it("rewrites the heading after the frontmatter grows or shrinks", () => {
    const { root } = scratchRoot();
    const longName = "a-rather-long-skill-name";
    const installed = installLibrarySkill({ name: longName, instructions: renameSkillMd(longName), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);

    const shorter = renameLibrarySkill({ from: longName, to: "x", expectSha256: installed.sha256, root });
    if ("error" in shorter) throw new Error(shorter.error);
    if (!("sha256" in shorter)) throw new Error("the rename did not complete");
    expect(readLibrarySkillFile("x", root)).toContain("\n# x\n");

    const longer = renameLibrarySkill({ from: "x", to: "a-much-longer-skill-name", expectSha256: shorter.sha256, root });
    if ("error" in longer) throw new Error(longer.error);
    expect(readLibrarySkillFile("a-much-longer-skill-name", root)).toContain("\n# a-much-longer-skill-name\n");
  });

  it("renames every name line, since the last one is the skill's name", () => {
    const { root } = scratchRoot();
    const instructions = "---\nname: old-name\ndescription: Reviews a PR.\nmetadata:\n  name: kept\nname: old-name\n---\n\nBody\n";
    const installed = installLibrarySkill({ name: "old-name", instructions, source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    expect(renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: installed.sha256, root })).toMatchObject({ name: "new-name" });
    expect(readLibrarySkillFile("new-name", root)).toBe("---\nname: new-name\ndescription: Reviews a PR.\nmetadata:\n  name: kept\nname: new-name\n---\n\nBody\n");
  });

  it("renames a skill whose file starts with a byte order mark", () => {
    const { root } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: `\uFEFF${renameSkillMd("old-name")}`, source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    expect(renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: installed.sha256, root })).toMatchObject({ name: "new-name" });
    expect(readLibrarySkillFile("new-name", root)).toContain(renameSkillMd("new-name"));
  });

  it("changes no name line after the closing ---, even with text on it", () => {
    const { root } = scratchRoot();
    const instructions = "---\nname: old-name\ndescription: Reviews a PR.\n---draft\n\nname: kept\n---\nBody\n";
    const installed = installLibrarySkill({ name: "old-name", instructions, source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    expect(renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: installed.sha256, root })).toMatchObject({ name: "new-name" });
    expect(readLibrarySkillFile("new-name", root)).toBe(instructions.replace("old-name", "new-name"));
  });

  it.skipIf(process.platform === "win32")("puts the original back when the index cannot be written", () => {
    const { root } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    chmodSync(root, 0o500);
    try {
      const renamed = renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: installed.sha256, root });
      expect(renamed).toEqual({ error: expect.stringContaining("could not update the skills library index") });
    } finally {
      chmodSync(root, 0o700);
    }
    expect(readSkillLibraryIndex(root)["old-name"]?.sha256).toBe(installed.sha256);
    expect(readSkillLibraryIndex(root)["new-name"]).toBeUndefined();
    expect(readLibrarySkillFile("old-name", root)).toBe(renameSkillMd("old-name"));
    expect(readdirSync(join(root, "skills"))).toEqual(["old-name"]);
  });

  it("puts the original back when an assignment cannot be saved", () => {
    const { root } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    const renamed = renameLibrarySkill({
      from: "old-name",
      to: "new-name",
      expectSha256: installed.sha256,
      root,
      bots: [{ id: "bot-a", assignedSkills: ["old-name"] }],
      patchAssigned: () => { throw new Error("store is read-only"); },
    });
    expect(renamed).toEqual({ error: "skill rename recovery is unresolved: store is read-only" });
    expect(readLibrarySkillFile("old-name", root)).toBeNull();
    expect(recoverLibrarySkillRename({ root, bots: [{ id: "bot-a", assignedSkills: ["old-name"] }], patchAssigned: () => {} })).toEqual({ recovered: true });
    expect(readSkillLibraryIndex(root)["old-name"]?.sha256).toBe(installed.sha256);
    expect(readSkillLibraryIndex(root)["new-name"]).toBeUndefined();
    expect(readLibrarySkillFile("old-name", root)).toBe(renameSkillMd("old-name"));
    expect(existsSync(librarySkillDirectory(root, "new-name"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("keeps the old name when an opt-out file cannot be migrated", () => {
    const { root, dataDir } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    const optOutDirectory = join(dataDir, "skill-state", "bot-c");
    mkdirSync(optOutDirectory, { recursive: true });
    const optOut = join(optOutDirectory, "library-opt-out.json");
    writeFileSync(optOut, JSON.stringify(["old-name", "other"]));
    writeFileSync(join(root, "pending-assignments.json"), JSON.stringify({ "bot-a": ["old-name"] }));
    chmodSync(optOutDirectory, 0o500);
    try {
      const renamed = renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: installed.sha256, root, dataDir });
      expect(renamed).toEqual({ error: expect.stringContaining("the rename could not be completed") });
    } finally {
      chmodSync(optOutDirectory, 0o700);
    }
    expect(readSkillLibraryIndex(root)["old-name"]?.sha256).toBe(installed.sha256);
    expect(readSkillLibraryIndex(root)["new-name"]).toBeUndefined();
    expect(readJson(join(root, "pending-assignments.json"))).toEqual({ "bot-a": ["old-name"] });
    expect(readJson(optOut)).toEqual(["old-name", "other"]);
    expect(existsSync(librarySkillDirectory(root, "new-name"))).toBe(false);
  });

  it("puts migrated references back when an assignment cannot be saved", () => {
    const { root, dataDir } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    const optOutDirectory = join(dataDir, "skill-state", "bot-c");
    mkdirSync(optOutDirectory, { recursive: true });
    const optOut = join(optOutDirectory, "library-opt-out.json");
    writeFileSync(optOut, JSON.stringify(["old-name", "other"]));
    writeFileSync(join(root, "pending-assignments.json"), JSON.stringify({ "bot-a": ["old-name"] }));
    writeFileSync(join(root, "shared-assignments.json"), JSON.stringify({ "bot-b": { "old-name": 1000 } }));
    writeFileSync(join(root, "share-notes.json"), JSON.stringify({ "bot-b": { thread: ["old-name"] } }));
    writeFileSync(join(root, "skill-burger-savers.json"), JSON.stringify({ "old-name": "owner@example.com" }));

    const renamed = renameLibrarySkill({
      from: "old-name",
      to: "new-name",
      expectSha256: installed.sha256,
      root,
      dataDir,
      bots: [{ id: "bot-a", assignedSkills: ["old-name"] }],
      patchAssigned: () => { throw new Error("store is read-only"); },
    });
    expect(renamed).toEqual({ error: "skill rename recovery is unresolved: store is read-only" });
    expect(readJson(join(root, "pending-assignments.json"))).toEqual({ "bot-a": ["old-name"] });
    expect(readJson(join(root, "shared-assignments.json"))).toEqual({ "bot-b": { "old-name": 1000 } });
    expect(readJson(join(root, "share-notes.json"))).toEqual({ "bot-b": { thread: ["old-name"] } });
    expect(readJson(join(root, "skill-burger-savers.json"))).toEqual({ "old-name": "owner@example.com" });
    expect(readJson(optOut)).toEqual(["old-name", "other"]);
    expect(readSkillLibraryIndex(root)).toEqual({});
    expect(recoverLibrarySkillRename({ root, dataDir, bots: [{ id: "bot-a", assignedSkills: ["old-name"] }], patchAssigned: () => {} })).toEqual({ recovered: true });
    expect(readSkillLibraryIndex(root)["old-name"]?.sha256).toBe(installed.sha256);
  });

  it.skipIf(process.platform === "win32")("keeps assignments on the committed new name when the index rollback fails", () => {
    const { root } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    const bot = { id: "bot-a", assignedSkills: ["old-name"] };
    let calls = 0;
    let renamed: ReturnType<typeof renameLibrarySkill>;
    try {
      renamed = renameLibrarySkill({
        from: "old-name",
        to: "new-name",
        expectSha256: installed.sha256,
        root,
        bots: [bot],
        patchAssigned: (_botId, assignedSkills) => {
          calls += 1;
          if (calls === 1) {
            chmodSync(root, 0o500);
            throw new Error("store is read-only");
          }
          bot.assignedSkills = assignedSkills;
        },
      });
    } finally {
      chmodSync(root, 0o700);
    }
    expect(renamed!).toMatchObject({ name: "new-name" });
    expect(readSkillLibraryIndex(root)["old-name"]).toBeUndefined();
    expect(readSkillLibraryIndex(root)["new-name"]).toBeDefined();
    expect(bot.assignedSkills).toEqual(["new-name"]);
    expect(calls).toBe(2);
  });

  it.skipIf(process.platform === "win32")("lets an undo reclaim a source folder a failed archive left behind", () => {
    const { root } = scratchRoot();
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    mkdirSync(join(root, "archive"), { recursive: true });
    chmodSync(join(root, "archive"), 0o500);
    let renamed: ReturnType<typeof renameLibrarySkill>;
    try {
      renamed = renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: installed.sha256, root });
    } finally {
      chmodSync(join(root, "archive"), 0o700);
    }
    if (!("sha256" in renamed!)) throw new Error("the rename did not complete");
    expect(existsSync(librarySkillDirectory(root, "old-name"))).toBe(true);
    expect(existsSync(librarySkillDirectory(root, "new-name"))).toBe(true);

    const undone = renameLibrarySkill({ from: "new-name", to: "old-name", expectSha256: renamed!.sha256, root });
    expect(undone).toMatchObject({ name: "old-name" });
    expect(readLibrarySkillFile("old-name", root)).toContain("\n# old-name\n");
    expect(existsSync(librarySkillDirectory(root, "new-name"))).toBe(false);
  });
  it.skipIf(process.platform === "win32").each(["index rollback", "opt-out migration"])("keeps an every-bot skill hidden from a bot whose %s failed", (failure) => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-skill-rename-exposure-"));
    const root = skillsLibraryRoot(dataDir);
    const installed = installLibrarySkill({ name: "old-name", instructions: renameSkillMd("old-name"), source: "learn:test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
    setLibrarySkillEveryBot("old-name", true, root);
    const optOutDirectory = join(dataDir, "skill-state", "bot-c");
    mkdirSync(optOutDirectory, { recursive: true });
    const optOut = join(optOutDirectory, "library-opt-out.json");
    writeFileSync(optOut, `${JSON.stringify(["old-name"])}\n`);
    const bot = { id: "bot-a", assignedSkills: ["old-name"] };
    expect(librarySkillsForBot({ id: "bot-c" }, new Set(), new Set(), dataDir)).toEqual([]);

    let renamed: ReturnType<typeof renameLibrarySkill>;
    try {
      if (failure === "opt-out migration") chmodSync(optOutDirectory, 0o500);
      renamed = renameLibrarySkill({
        from: "old-name",
        to: "new-name",
        expectSha256: installed.sha256,
        root,
        dataDir,
        bots: [bot],
        patchAssigned: () => {
          if (failure === "index rollback") {
            chmodSync(root, 0o500);
            throw new Error("store is read-only");
          }
        },
      });
    } finally {
      chmodSync(root, 0o700);
      chmodSync(optOutDirectory, 0o700);
    }
    if (failure === "opt-out migration") {
      // The index rollback worked, so the skill stays on its old name and the opted-out bot still has nothing.
      expect(renamed!).toEqual({ error: expect.stringContaining("the rename could not be completed") });
      expect(librarySkillsForBot({ id: "bot-c" }, new Set(), new Set(), dataDir)).toEqual([]);
      expect(librarySkillsForBot({ id: "bot-a" }, new Set(), new Set(), dataDir).map((skill) => skill.name)).toEqual(["old-name"]);
      return;
    }
    // The index rollback failed: nothing is exposed until the record is recovered, then the opt-out follows the skill.
    expect(renamed!).toEqual({ error: expect.stringContaining("unresolved") });
    expect(librarySkillsForBot({ id: "bot-a" }, new Set(), new Set(), dataDir)).toEqual([]);
    expect(librarySkillsForBot({ id: "bot-c" }, new Set(), new Set(), dataDir)).toEqual([]);
    expect(recoverLibrarySkillRename({ root, dataDir, bots: [bot], patchAssigned: () => {} })).toEqual({ recovered: true });
    expect(librarySkillsForBot({ id: "bot-c" }, new Set(), new Set(), dataDir)).toEqual([]);
    expect(librarySkillsForBot({ id: "bot-a" }, new Set(), new Set(), dataDir).map((skill) => skill.name)).toEqual(["new-name"]);
  });
});
