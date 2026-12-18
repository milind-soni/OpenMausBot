// The folder writer and the package gate must judge a path's segments the same way. They used to have two copies of
// that judgement — the same character set, the same Windows device names, the same generated folders — written out
// twice, so the two could drift: the gate refused a segment over 120 bytes and the writer allowed 255, and the gate
// was six levels deep where the writer allowed eight.
//
// The two rules are not the same rule on purpose: the gate is stricter, refusing a file named `SKILL.md` or like a
// credential store, because a file that travels beside SKILL.md may not be either. What must be the same is the
// judgement of a path's segments, so a segment the gate refuses is refused everywhere.
//
// This test asks both about the same segments, so a segment one refuses and the other allows is a failure here
// rather than a surprise in a skill folder.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { unsafeFileNameProblem, unsafeStoredFileNameProblem } from "../../electron/skill-folder-plan.mjs";
import { skillFolderDigest } from "../../server/skill-folder.ts";
import { unsafeConversationFileNameProblem as executorPathProblem } from "../../electron/skill-folder-plan.mjs";
import { createExecutors } from "../../server/skill-burger/executors.ts";
import { skillFilePathProblem as gateRule } from "../../shared/skill-files.ts";

/** The path segments a skill's files may take. */
const SEGMENTS = [
  "reference.md",
  "scripts",
  "run.sh",
  "with space.txt",
  "trailing.",
  "trailing ",
  "bad:name.txt",
  'quote"name',
  "pipe|name",
  "star*name",
  "question?name",
  "CON",
  "nul.txt",
  "com1",
  "lpt9",
  ".",
  "..",
  "",
  "x".repeat(300),
  "x".repeat(120),
  "x".repeat(121),
  "x".repeat(200),
  "x".repeat(255),
  "x".repeat(256),
];

/** The writer's own judgement of one segment. */
function writerRefuses(part: string): boolean {
  return unsafeFileNameProblem(part) !== null;
}

/** The gate's judgement of a path made of that one segment. */
function gateRefuses(part: string): boolean {
  return gateRule(part) !== null;
}

const temporaryFolders: string[] = [];
const temporaryFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "skill-path-rule-"));
  temporaryFolders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("the two skill-file path rules", () => {
  it("judge a path's segments the same way", () => {
    const different = SEGMENTS.filter((part) => writerRefuses(part) !== gateRefuses(part));
    expect(different).toEqual([]);
  });

  it("both refuse a segment that climbs out or is a Windows device name", () => {
    for (const part of ["..", ".", "CON", "nul.txt"]) {
      expect(writerRefuses(part), part).toBe(true);
      expect(gateRefuses(part), part).toBe(true);
    }
    expect(executorPathProblem("nul.txt")).toBe("name");
    expect(unsafeStoredFileNameProblem("nul.txt")).toBe("name");
  });

  it("keeps hashing an unchanged skill file admitted by the former 255-byte limit", () => {
    const folder = join(temporaryFolder(), "skill");
    const legacyPath = `${"x".repeat(121)}.txt`;
    mkdirSync(folder);
    writeFileSync(join(folder, "SKILL.md"), "---\\nname: sample\\ndescription: sample\\n---\\n");
    writeFileSync(join(folder, legacyPath), "old file");
    const before = skillFolderDigest(folder, [legacyPath]);
    expect(before).toMatch(/^[a-f0-9]{64}$/);
    expect(skillFolderDigest(folder, [legacyPath])).toBe(before);
    expect(writerRefuses(legacyPath)).toBe(true);
    expect(gateRefuses(legacyPath)).toBe(true);
  });

  it("uses the shared filename check without a Buffer global", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
    try {
      Object.defineProperty(globalThis, "Buffer", { configurable: true, value: undefined });
      expect(gateRefuses("scripts/run.py")).toBe(false);
      expect(gateRefuses("x".repeat(121))).toBe(true);
      expect(gateRefuses("😀".repeat(30))).toBe(false);
      expect(gateRefuses("😀".repeat(31))).toBe(true);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "Buffer", descriptor);
      else Reflect.deleteProperty(globalThis, "Buffer");
    }
  });

  it("keeps ordinary conversation file writes at the general filename limit", async () => {
    const cwd = temporaryFolder();
    const exec = createExecutors({ botId: "b", cwd, internal: async () => ({ ok: false, body: {} }) });
    const legacyName = `${"x".repeat(121)}.txt`;
    await expect(exec.file({ path: legacyName, content: "ordinary file", signal: new AbortController().signal })).resolves.toMatchObject({ ok: true });
    expect(readFileSync(join(cwd, legacyName), "utf8")).toBe("ordinary file");
    expect(executorPathProblem(legacyName)).toBeNull();
  });

  it("both accept a plain name", () => {
    expect(writerRefuses("reference.md")).toBe(false);
    expect(gateRefuses("reference.md")).toBe(false);
  });
});
