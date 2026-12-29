import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { Store } from "./store.ts";
import { installLibrarySkill, librarySkillDirectory, listLibrarySkills, readLibrarySkillFile, readSkillLibraryIndex, recoverLibrarySkillRename, renameLibrarySkill } from "./skill-library.ts";
import { skillRenameRecoveryPending, writeSkillRenameRecovery } from "./skill-rename-recovery.ts";
import { runSkillsLibraryBootSweep } from "./skills-library-migration.ts";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omb-rename-recovery-"));
  roots.push(root);
  const text = "---\nname: old-name\ndescription: Review a change.\n---\n# old-name\nReview it.\n";
  const skill = installLibrarySkill({ name: "old-name", instructions: text, source: "learn:test", reviewState: "approved", root });
  if ("error" in skill) throw new Error(skill.error);
  const bots = [{ id: "bot-a", createdAt: 10, assignedSkills: ["old-name"] }, { id: "bot-b", createdAt: 20, assignedSkills: ["old-name"] }];
  const dataDir = join(root, "data");
  const pending = join(root, "pending-assignments.json");
  writeFileSync(pending, JSON.stringify({ "bot-a": ["old-name"] }));
  const args = { from: "old-name", to: "new-name", expectSha256: skill.sha256, root, dataDir, bots };
  const intentPath = join(root, "rename-recovery", "intent.json");
  return { root, text, bots, args, pending, intentPath };
}

function interruptRename(f: ReturnType<typeof fixture>, rollbackFails: boolean) {
  const write = atomic.writeFileAtomic;
  vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
    if (rollbackFails && path === join(f.root, "index.json") && String(data).includes('"old-name":')) throw new Error("index rollback failed");
    return write(path, data, options);
  });
  const result = renameLibrarySkill({ ...f.args, patchAssigned: () => { throw new Error("assignment save failed"); } });
  expect(result).toEqual({ error: expect.stringContaining("assignment save failed") });
  vi.restoreAllMocks();
  expect(skillRenameRecoveryPending(f.root)).toBe(true);
}

describe("durable skill rename recovery", () => {
  it.each([false, true])("retries the committed side after assignment and rollback failures (forward: %s)", (forward) => {
    const f = fixture();
    interruptRename(f, forward);
    expect(listLibrarySkills(f.root)).toEqual([]);
    expect(readSkillLibraryIndex(f.root)).toEqual({});
    expect(readLibrarySkillFile(forward ? "new-name" : "old-name", f.root)).toBeNull();
    expect(() => runSkillsLibraryBootSweep({ root: f.root, bots: f.bots })).toThrow(/recovery/);
    expect(installLibrarySkill({ name: "other", instructions: f.text.replaceAll("old-name", "other"), source: "test", root: f.root })).toEqual({ error: expect.stringContaining("recovery") });
    const committed = JSON.parse(readFileSync(join(f.root, "index.json"), "utf8"));
    expect(Object.keys(committed)).toEqual([forward ? "new-name" : "old-name"]);
    const patch = vi.fn((id: string, assignedSkills: string[]) => { f.bots.find((bot) => bot.id === id)!.assignedSkills = assignedSkills; });
    let failed = false;
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: (id, names) => {
      if (id === "bot-b" && !failed) { failed = true; throw new Error("still read-only"); }
      patch(id, names);
    } })).toEqual({ error: expect.stringContaining("still read-only") });
    expect(skillRenameRecoveryPending(f.root)).toBe(true);
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: patch })).toEqual({ recovered: true });
    expect(f.bots.map((bot) => bot.assignedSkills)).toEqual([[forward ? "new-name" : "old-name"], [forward ? "new-name" : "old-name"]]);
    expect(JSON.parse(readFileSync(f.pending, "utf8"))).toEqual({ "bot-a": [forward ? "new-name" : "old-name"] });
    expect(readLibrarySkillFile(forward ? "new-name" : "old-name", f.root)).toBeTruthy();
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: patch })).toEqual({ recovered: false });
    expect(patch).toHaveBeenCalledTimes(3);
  });

  it("waits for a readable bot roster instead of replaying against an empty one", () => {
    const f = fixture();
    interruptRename(f, false);
    const patch = vi.fn();
    expect(recoverLibrarySkillRename({ root: f.root, dataDir: f.args.dataDir, bots: [], botsLoaded: false, patchAssigned: patch })).toEqual({ recovered: false });
    expect(patch).not.toHaveBeenCalled();
    expect(skillRenameRecoveryPending(f.root), "the record is kept for a later start").toBe(true);
    expect(recoverLibrarySkillRename({ ...f.args, botsLoaded: true, patchAssigned: (id, names) => {
      f.bots.find((bot) => bot.id === id)!.assignedSkills = names;
    } })).toEqual({ recovered: true });
    expect(f.bots.map((bot) => bot.assignedSkills)).toEqual([["old-name"], ["old-name"]]);
  });

  it("a rename retry waits for a readable bot roster and keeps the pending recovery", () => {
    const f = fixture();
    interruptRename(f, false);
    const patch = vi.fn();
    expect(renameLibrarySkill({ ...f.args, bots: [], botsLoaded: false, patchAssigned: patch }))
      .toEqual({ error: expect.stringContaining("bot roster could not be read") });
    expect(patch).not.toHaveBeenCalled();
    expect(skillRenameRecoveryPending(f.root), "the record is kept for a later start").toBe(true);
  });

  it("persists assignments even when a failed save already changed memory", () => {
    const f = fixture();
    interruptRename(f, false);
    const disk = join(f.root, "bots.json");
    writeFileSync(disk, JSON.stringify(f.bots.map((bot) => ({ ...bot, assignedSkills: ["new-name"] }))));
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: () => { throw new Error("disk still unavailable"); } })).toEqual({ error: expect.stringContaining("disk still unavailable") });
    expect(skillRenameRecoveryPending(f.root)).toBe(true);
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: (id, names) => {
      f.bots.find((bot) => bot.id === id)!.assignedSkills = names;
      writeFileSync(disk, JSON.stringify(f.bots));
    } })).toEqual({ recovered: true });
    expect(JSON.parse(readFileSync(disk, "utf8")).map((bot: { assignedSkills: string[] }) => bot.assignedSkills)).toEqual([["old-name"], ["old-name"]]);
  });

  it("retains the committed new folder when index writing throws after committing", () => {
    const f = fixture();
    const write = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
      write(path, data, options);
      if (path === join(f.root, "index.json")) throw new Error("post-commit failure");
    });
    expect(renameLibrarySkill({ ...f.args, patchAssigned: (id, names) => { f.bots.find((bot) => bot.id === id)!.assignedSkills = names; } })).toEqual({ error: expect.stringContaining("post-commit failure") });
    expect(readLibrarySkillFile("new-name", f.root)).toBeTruthy();
    expect(existsSync(librarySkillDirectory(f.root, "new-name"))).toBe(true);
    expect(f.bots.every((bot) => bot.assignedSkills.includes("new-name"))).toBe(true);
  });

  it("honors a rollback that committed before its writer threw", () => {
    const f = fixture();
    const write = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
      write(path, data, options);
      if (path === join(f.root, "index.json") && String(data).includes('"old-name":')) throw new Error("rollback post-commit failure");
    });
    let first = true;
    expect(renameLibrarySkill({ ...f.args, patchAssigned: (id, names) => {
      if (first) { first = false; throw new Error("assignment failed"); }
      f.bots.find((bot) => bot.id === id)!.assignedSkills = names;
    } })).toEqual({ error: "the rename could not be completed: assignment failed" });
    expect(readLibrarySkillFile("old-name", f.root)).toBe(f.text);
    expect(readLibrarySkillFile("new-name", f.root)).toBeNull();
    expect(f.bots.every((bot) => bot.assignedSkills.includes("old-name"))).toBe(true);
    expect(skillRenameRecoveryPending(f.root)).toBe(false);
  });

  it("repairs the real registry after failed saves mutated memory, including another failed replay", () => {
    const f = fixture();
    const selection = () => ({ instanceId: "claude", model: "fixture" });
    const store = new Store(selection);
    const bot = store.createBot({ name: "Recovery fixture" });
    store.patchBot(bot.id, { assignedSkills: ["old-name"] });
    const botsFile = join(DATA_DIR, "bots.json");
    const write = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
      if (path === join(f.root, "index.json") && String(data).includes('"old-name":')) throw new Error("disk unavailable");
      write(path, data, options);
    });
    const save = atomic.OwnedFile.prototype.write;
    vi.spyOn(atomic.OwnedFile.prototype, "write").mockImplementation(function (this: atomic.OwnedFile, text) {
      if (this.path === botsFile) throw new Error("disk unavailable");
      return save.call(this, text);
    });
    const args = { ...f.args, bots: store.bots, patchAssigned: (id: string, assignedSkills: string[]) => { store.patchBot(id, { assignedSkills }); } };
    expect(renameLibrarySkill(args)).toEqual({ error: expect.stringContaining("disk unavailable") });
    expect(bot.assignedSkills).toEqual(["new-name"]);
    expect(JSON.parse(readFileSync(botsFile, "utf8")).find((saved: { id: string }) => saved.id === bot.id).assignedSkills).toEqual(["old-name"]);
    expect(recoverLibrarySkillRename(args)).toEqual({ error: expect.stringContaining("disk unavailable") });
    expect(skillRenameRecoveryPending(f.root)).toBe(true);
    vi.restoreAllMocks();
    expect(recoverLibrarySkillRename(args)).toEqual({ recovered: true });
    expect(new Store(selection).bot(bot.id)?.assignedSkills).toEqual(["new-name"]);
  });

  it.skipIf(process.platform === "win32")("does not roll back committed assignments when intent deletion fails", () => {
    const f = fixture();
    const directory = join(f.root, "rename-recovery");
    try {
      expect(renameLibrarySkill({ ...f.args, patchAssigned: (id, names) => {
        f.bots.find((bot) => bot.id === id)!.assignedSkills = names;
        chmodSync(directory, 0o500);
      } })).toMatchObject({ error: expect.stringContaining("recovery"), saved: true });
    } finally { chmodSync(directory, 0o700); }
    expect(Object.keys(JSON.parse(readFileSync(join(f.root, "index.json"), "utf8")))).toEqual(["new-name"]);
    expect(f.bots.every((bot) => bot.assignedSkills.includes("new-name"))).toBe(true);
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: () => {} })).toEqual({ recovered: true });
  });

  it("keeps the record when reference repair fails again, then retries", () => {
    const f = fixture();
    interruptRename(f, true);
    writeFileSync(f.pending, JSON.stringify({ "bot-a": ["old-name"] }));
    const write = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
      if (path === f.pending) throw new Error("reference save failed");
      write(path, data, options);
    });
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: () => {} })).toEqual({ error: expect.stringContaining("reference save failed") });
    expect(skillRenameRecoveryPending(f.root)).toBe(true);
    vi.restoreAllMocks();
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: () => {} })).toEqual({ recovered: true });
  });

  it.each(["bot", "assignments", "references", "index"])("refuses stale %s without overwriting independent edits", (changed) => {
    const f = fixture();
    interruptRename(f, true);
    if (changed === "bot") f.bots[0]!.createdAt++;
    if (changed === "assignments") f.bots[0]!.assignedSkills = ["unrelated"];
    if (changed === "references") writeFileSync(f.pending, '{"bot-a":["unrelated"]}');
    if (changed === "index") {
      const path = join(f.root, "index.json");
      const index = JSON.parse(readFileSync(path, "utf8"));
      index["new-name"].description = "independent edit";
      writeFileSync(path, JSON.stringify(index));
    }
    const before = readFileSync(f.pending, "utf8");
    const patch = vi.fn();
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: patch })).toEqual({ error: expect.stringContaining("changed") });
    expect(readFileSync(f.pending, "utf8")).toBe(before);
    expect(patch).not.toHaveBeenCalled();
    expect(skillRenameRecoveryPending(f.root)).toBe(true);
  });

  it.each(["path", "transition", "duplicate"])("refuses a malformed recovery %s", (kind) => {
    const f = fixture();
    interruptRename(f, true);
    const record = JSON.parse(readFileSync(f.intentPath, "utf8"));
    if (kind === "path") record.references[0].botId = "../../outside";
    if (kind === "transition") record.references[0].after = '{"bot-a":["unrelated"]}';
    if (kind === "duplicate") record.assignments.push(record.assignments[0]);
    writeFileSync(f.intentPath, JSON.stringify(record));
    const before = readFileSync(f.pending, "utf8");
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: () => {} })).toEqual({ error: expect.stringContaining("recovery") });
    expect(readFileSync(f.pending, "utf8")).toBe(before);
    expect(() => writeSkillRenameRecovery(f.root, record)).toThrow();
  });

  it.skipIf(process.platform === "win32")("refuses linked reference and journal paths", () => {
    const f = fixture();
    interruptRename(f, true);
    const outside = join(f.root, "outside.json");
    writeFileSync(outside, readFileSync(f.pending));
    rmSync(f.pending);
    symlinkSync(outside, f.pending);
    const before = readFileSync(outside, "utf8");
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: () => {} })).toEqual({ error: expect.stringContaining("unsafe") });
    expect(readFileSync(outside, "utf8")).toBe(before);
    rmSync(f.pending);
    writeFileSync(f.pending, before);
    const directory = join(f.root, "outside");
    mkdirSync(directory);
    writeFileSync(join(directory, "intent.json"), readFileSync(f.intentPath));
    rmSync(join(f.root, "rename-recovery"), { recursive: true });
    symlinkSync(directory, join(f.root, "rename-recovery"));
    expect(recoverLibrarySkillRename({ ...f.args, patchAssigned: () => {} })).toEqual({ error: expect.stringContaining("unsafe") });
  });

  it("does not replace an outstanding intent with another rename", () => {
    const f = fixture();
    interruptRename(f, true);
    const record = JSON.parse(readFileSync(f.intentPath, "utf8"));
    expect(() => writeSkillRenameRecovery(f.root, record)).toThrow(/earlier/);
    expect(JSON.parse(readFileSync(f.intentPath, "utf8"))).toEqual(record);
  });

  it("ignores optional version metadata in rename journal identities and skips indented name lines inside description blocks", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-rename-version-"));
    roots.push(root);
    const text = [
      "---",
      "description: |",
      "  Keep this example intact:",
      "  name: decoy-inside-description",
      "metadata:",
      '  version: "1.2.3"',
      "name: old-name",
      "---",
      "# old-name",
      "Body.",
    ].join("\n");
    const skill = installLibrarySkill({ name: "old-name", instructions: text, source: "local-import", reviewState: "approved", root });
    expect("error" in skill).toBe(false);
    if ("error" in skill) return;
    const bots = [{ id: "bot-a", createdAt: 10, assignedSkills: ["old-name"] }];
    const dataDir = join(root, "data");
    const write = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
      if (path === join(root, "index.json") && String(data).includes('"old-name":')) throw new Error("rollback fail");
      return write(path, data, options);
    });
    const failed = renameLibrarySkill({ from: "old-name", to: "new-name", expectSha256: skill.sha256, root, dataDir, bots, patchAssigned: () => { throw new Error("save fail"); } });
    expect(failed).toEqual({ error: expect.stringContaining("save fail") });
    vi.restoreAllMocks();

    const intent = JSON.parse(readFileSync(join(root, "rename-recovery", "intent.json"), "utf8"));
    expect(JSON.parse(intent.beforeIdentity)).not.toHaveProperty("version");
    expect(JSON.parse(intent.afterIdentity)).not.toHaveProperty("version");

    // Simulate an older build stripping `version` from index.json before recovery runs.
    const indexPath = join(root, "index.json");
    const idx = JSON.parse(readFileSync(indexPath, "utf8"));
    delete idx["new-name"].version;
    writeFileSync(indexPath, JSON.stringify(idx));

    expect(recoverLibrarySkillRename({ root, dataDir, bots, patchAssigned: (id, names) => { bots.find((b) => b.id === id)!.assignedSkills = names; } })).toEqual({ recovered: true });
    const rewritten = readLibrarySkillFile("new-name", root);
    expect(rewritten).toContain("name: new-name");
    expect(rewritten).toContain("  name: decoy-inside-description");
  });
});
