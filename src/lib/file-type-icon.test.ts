import { File, FileCode, FileImage, FileSpreadsheet, FileText, FileType, Presentation } from "lucide-react";
import { describe, expect, it } from "vitest";

import { fileKindTone, fileTypeIcon } from "./file-type-icon";

describe("fileTypeIcon", () => {
  it("gives common document kinds their own icon", () => {
    expect(fileTypeIcon("Final report.pdf")).toBe(FileText);
    expect(fileTypeIcon("Letter.DOCX")).toBe(FileType);
    expect(fileTypeIcon("budget.xlsx")).toBe(FileSpreadsheet);
    expect(fileTypeIcon("data.csv")).toBe(FileSpreadsheet);
    expect(fileTypeIcon("deck.pptx")).toBe(Presentation);
    expect(fileTypeIcon("notes.md")).toBe(FileCode);
    expect(fileTypeIcon("photo.jpeg")).toBe(FileImage);
  });

  it("falls back to a plain page for unknown or missing extensions", () => {
    expect(fileTypeIcon("archive.unknownext")).toBe(File);
    expect(fileTypeIcon("Makefile")).toBe(File);
    expect(fileTypeIcon(".env")).toBe(File);
    expect(fileTypeIcon("trailing.")).toBe(File);
    expect(fileTypeIcon("odd.constructor")).toBe(File);
    expect(fileTypeIcon("odd.__proto__")).toBe(File);
  });
});

describe("fileKindTone", () => {
  it.each([
    ["notes.md", "bg-ink-tertiary"], ["chart.PNG", "bg-success"], ["numbers.csv", "bg-warning"],
    ["report.pdf", "bg-danger"], ["chart.py", "bg-accent"], ["notes.txt", "bg-ink-tertiary"], ["README", "bg-ink-tertiary"],
  ])("colours %s by its kind", (name, tone) => {
    expect(fileKindTone(name)).toBe(tone);
  });
});
