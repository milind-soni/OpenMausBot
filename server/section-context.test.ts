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
  writeSectionContext,
  readDepartmentMeta,
  writeDepartmentColor,
  SECTION_CONTEXT_MAX_BYTES,
  SECTION_CONTEXTS_FILE,
  readNoteReview,
  writeNoteReview,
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

  it("keeps whether a team reviews bot notes through a rename, and not for a new team of the same name", () => {
    ensureSections(["Dev"]);
    expect(readNoteReview("Dev")).toBe(false);
    expect(writeNoteReview("Dev", true)).toBe(true);
    expect(readNoteReview("Dev")).toBe(true);
    changeEmptySection("Dev", "Engineering");
    expect(readNoteReview("Engineering")).toBe(true);
    changeEmptySection("Engineering", null);
    ensureSections(["Engineering"]);
    expect(readNoteReview("Engineering")).toBe(false);
  });

  it("stores the note review setting for General too, and turns it off again", () => {
    writeNoteReview("", true);
    expect(readNoteReview("")).toBe(true);
    writeNoteReview("", false);
    expect(readNoteReview("")).toBe(false);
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
});
