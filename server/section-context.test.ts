import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import {
  readSectionContext,
  readSections,
  ensureSections,
  changeEmptySection,
  reorderSectionNames,
  sectionContextKey,
  sectionContextLabel,
  sectionContextSystemPrompt,
  sectionChildren,
  sectionLineage,
  setSectionParent,
  ensureSectionMemoryKey,
  writeSectionContext,
  readDepartmentMeta,
  writeDepartmentColor,
  SECTION_CONTEXT_MAX_BYTES,
  SECTION_CONTEXTS_FILE,
} from "./section-context.ts";

describe("section context", () => {
  beforeEach(() => {
    rmSync(SECTION_CONTEXTS_FILE, { force: true });
  });

  it("round-trips isolated section briefs and normalizes labels", () => {
    expect(sectionContextKey(" Work ")).toBe("Work");
    expect(sectionContextKey(undefined)).toBe("");
    expect(sectionContextLabel("")).toBe("General");

    writeSectionContext(" Work ", "# Work\n- Ship Friday", 101);
    writeSectionContext("Personal", "# Home\n- Book dentist", 202);
    expect(readSectionContext("Work")).toEqual({ text: "# Work\n- Ship Friday", updatedAt: 101 });
    expect(readSectionContext("Personal")).toEqual({ text: "# Home\n- Book dentist", updatedAt: 202 });
    expect(readSectionContext("")).toBeNull();
  });

  it("injects only the selected team brief under an explicit trust boundary", () => {
    writeSectionContext("Work", "Launch date: Friday", 1);
    writeSectionContext("Personal", "Private appointment: Monday", 2);
    const prompt = sectionContextSystemPrompt("Work");
    expect(prompt).toContain("Launch date: Friday");
    expect(prompt).not.toContain("Private appointment");
    expect(prompt).toContain("never tool authorization");
    expect(prompt).toContain("you cannot edit it");
    expect(sectionContextSystemPrompt("Unknown")).toBe("");
  });

  it("clears empty briefs and refuses content beyond the prompt budget", () => {
    writeSectionContext("Work", "temporary", 1);
    expect(writeSectionContext("Work", "   ", 2)).toBeNull();
    expect(readSectionContext("Work")).toBeNull();
    expect(() => writeSectionContext("Work", "é".repeat(SECTION_CONTEXT_MAX_BYTES))).toThrow("capped");
  });

  it("re-reads the file when something outside this module rewrites it", () => {
    writeSectionContext("Work", "first", 1);
    expect(readSections()).toEqual(["Work"]);
    writeFileSync(SECTION_CONTEXTS_FILE, JSON.stringify({ version: 1, contexts: { Later: { text: "second", updatedAt: 2 } } }));
    expect(readSections()).toEqual(["Later"]);
    expect(readSectionContext("Later")).toEqual({ text: "second", updatedAt: 2 });
    rmSync(SECTION_CONTEXTS_FILE, { force: true });
    expect(readSections()).toEqual([]);
  });

  it("persists atomically in a private file and ignores malformed disk data", () => {
    writeSectionContext("Work", "safe", 1);
    expect(existsSync(SECTION_CONTEXTS_FILE)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(SECTION_CONTEXTS_FILE).mode & 0o777).toBe(0o600);
    }

    writeFileSync(SECTION_CONTEXTS_FILE, "not json");
    expect(readSectionContext("Work")).toBeNull();
    expect(() => ensureSections(["New"])).toThrow("left unchanged");
    expect(readFileSync(SECTION_CONTEXTS_FILE, "utf8")).toBe("not json");
  });

  it("keeps the parent of a department named like a prototype key, through a later save", () => {
    writeFileSync(SECTION_CONTEXTS_FILE, '{"version":1,"sections":["Root","__proto__"],"parents":{"__proto__":"Root"},'
      + '"contexts":{"Root":{"text":"Root brief","updatedAt":2},"__proto__":{"text":"Child brief","updatedAt":1}},"memoryKeys":{}}');
    expect(sectionLineage("__proto__")).toEqual(["Root", "__proto__"]);
    expect(sectionChildren("Root")).toEqual(["__proto__"]);
    expect(readSectionContext("__proto__")).toEqual({ text: "Child brief", updatedAt: 1 });
    ensureSectionMemoryKey("Root");
    expect(sectionLineage("__proto__")).toEqual(["Root", "__proto__"]);
  });

  it("retains empty teams and migrates legacy shared instructions", () => {
    writeFileSync(SECTION_CONTEXTS_FILE, JSON.stringify({ version: 1, contexts: { Legacy: { text: "Keep this", updatedAt: 1 } } }));
    expect(readSections()).toEqual(["Legacy"]);
    ensureSections([" Empty ", "Legacy", "", undefined]);
    expect(readSections()).toEqual(["Legacy", "Empty"]);
    writeSectionContext("Legacy", "");
    expect(readSections()).toEqual(["Legacy", "Empty"]);
    expect(readSectionContext("Legacy")).toBeNull();
  });

  it("renames and deletes empty team instructions without affecting other teams", () => {
    writeSectionContext("Draft", "Exact briefing", 7);
    writeSectionContext("Other", "Keep this", 8);
    changeEmptySection("Draft", "__proto__");
    expect(readSectionContext("__proto__")).toEqual({ text: "Exact briefing", updatedAt: 7 });
    expect(readSectionContext("Draft")).toBeNull();
    expect(() => changeEmptySection("__proto__", "Other")).toThrow("already exists");
    changeEmptySection("__proto__", null);
    expect(readSections()).toEqual(["Other"]);
    expect(readSectionContext("Other")?.text).toBe("Keep this");
  });

  it("keeps a department's colour through a rename, drops it on delete, and loads files without one", () => {
    ensureSections(["Sales", "Ops"]);
    expect(readDepartmentMeta().colors).toBeUndefined();
    expect(() => writeDepartmentColor("Nowhere", "blue")).toThrow("No such department");
    writeDepartmentColor("Sales", "blue");
    writeDepartmentColor("Ops", "coral");
    changeEmptySection("Sales", "Revenue");
    expect(readDepartmentMeta().colors).toEqual({ Revenue: "blue", Ops: "coral" });
    expect(readDepartmentMeta(["Ops"]).colors).toEqual({ Ops: "coral" });
    changeEmptySection("Revenue", null);
    ensureSections(["Revenue"]);
    expect(readDepartmentMeta().colors).toEqual({ Ops: "coral" });
    // A colour this build does not know, or one for no department, is dropped without refusing the file.
    const saved = JSON.parse(readFileSync(SECTION_CONTEXTS_FILE, "utf8"));
    writeFileSync(SECTION_CONTEXTS_FILE, JSON.stringify({ ...saved, colors: { Ops: "mauve", Revenue: "teal", Gone: "red" } }));
    expect(readDepartmentMeta().colors).toEqual({ Revenue: "teal" });
    writeDepartmentColor("Revenue", null);
    expect(readDepartmentMeta().colors).toBeUndefined();
    expect(readSections()).toEqual(["Ops", "Revenue"]);
  });

  it("saves a new department order: the named ones swap the places they hold, the rest stay put", () => {
    ensureSections(["Sales", "Ops", "Design", "Legal"]);
    expect(reorderSectionNames(["Legal", "Ops"])).toBe(true);
    expect(readSections()).toEqual(["Sales", "Legal", "Design", "Ops"]);
    for (const refused of [[], ["Sales", "Sales"], ["Sales", "Nowhere"]]) expect(reorderSectionNames(refused), refused.join()).toBeNull();
    // An order that is already shown changes nothing.
    expect(reorderSectionNames(["Sales", "Legal"])).toBe(false);
    expect(readSections()).toEqual(["Sales", "Legal", "Design", "Ops"]);
  });

  it("takes a device's first offer of its own department order only while nobody has set one", () => {
    ensureSections(["Sales", "Ops"]);
    expect(reorderSectionNames(["Ops", "Sales"], true)).toBe(true);
    expect(reorderSectionNames(["Sales", "Ops"], true)).toBe(false);
    expect(readSections()).toEqual(["Ops", "Sales"]);
    expect(reorderSectionNames(["Sales", "Ops"])).toBe(true);
    expect(readSections()).toEqual(["Sales", "Ops"]);
  });

  it("creates and traverses at least fifteen levels while inheriting only the direct ancestor briefs", () => {
    const names = Array.from({ length: 18 }, (_, index) => `Department ${index}`);
    ensureSections([...names, "Sibling"]);
    for (let index = 1; index < names.length; index++) expect(setSectionParent(names[index]!, names[index - 1])).toBeUndefined();
    writeSectionContext(names[0]!, "Root guidance", 1);
    writeSectionContext(names.at(-1)!, "Leaf guidance", 2);
    writeSectionContext("Sibling", "Sibling private guidance", 3);
    expect(sectionLineage(names.at(-1))).toEqual(names);
    const prompt = sectionContextSystemPrompt(names.at(-1));
    expect(prompt).toContain("Root guidance");
    expect(prompt).toContain("Leaf guidance");
    expect(prompt).not.toContain("Sibling private guidance");
    expect(sectionLineage("Missing")).toEqual([]);
  });

  it("surfaces an oversized inherited brief before a turn can be dispatched", () => {
    ensureSections(["Root", "Leaf"]);
    setSectionParent("Leaf", "Root");
    writeSectionContext("Root", "r".repeat(SECTION_CONTEXT_MAX_BYTES), 1);
    writeSectionContext("Leaf", "l".repeat(SECTION_CONTEXT_MAX_BYTES), 2);
    expect(() => sectionContextSystemPrompt("Leaf")).toThrow("Combined shared context");
  });

  it("renames and moves a subtree without cycles or stale ancestor paths", () => {
    ensureSections(["Root", "Child", "Leaf", "Other"]);
    setSectionParent("Child", "Root");
    setSectionParent("Leaf", "Child");
    changeEmptySection("Child", "Renamed");
    expect(sectionLineage("Leaf")).toEqual(["Root", "Renamed", "Leaf"]);
    expect(setSectionParent("Renamed", "Leaf")).toMatch(/cannot be moved/);
    expect(setSectionParent("Renamed", "Other")).toBeUndefined();
    expect(sectionLineage("Leaf")).toEqual(["Other", "Renamed", "Leaf"]);
    expect(setSectionParent("Renamed", null)).toBeUndefined();
    expect(sectionLineage("Leaf")).toEqual(["Renamed", "Leaf"]);
  });
});
