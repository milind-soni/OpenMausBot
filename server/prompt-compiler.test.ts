import { describe, expect, it } from "vitest";

import { compilePromptRecords, promptManifest, type PromptRecord } from "./prompt-compiler.ts";

const record = (overrides: Partial<PromptRecord> & Pick<PromptRecord, "id" | "text">): PromptRecord => ({
  version: 1,
  source: "test",
  scope: ["system"],
  priority: "required",
  active: true,
  ...overrides,
});

describe("compilePromptRecords", () => {
  it("produces byte-identical records across 100 runs", () => {
    const input = [
      record({ id: "reference", text: "optional", priority: "optional" }),
      record({ id: "safety", text: "protected", priority: "protected" }),
      record({ id: "rules", text: "required" }),
    ];
    const golden = JSON.stringify(compilePromptRecords(input));
    for (let run = 0; run < 100; run += 1) expect(JSON.stringify(compilePromptRecords(input))).toBe(golden);
  });

  it("selects the highest active version and preserves its provenance", () => {
    const compiled = compilePromptRecords([
      record({ id: "rules", version: 1, text: "old", source: "defaults" }),
      record({ id: "rules", version: 3, text: "current", source: "SOUL.md", scope: ["bot"] }),
      record({ id: "rules", version: 4, text: "inactive", active: false }),
    ]);
    expect(compiled).toMatchObject([{ id: "rules", version: 3, text: "current", source: "SOUL.md", scope: ["bot"] }]);
    expect(compiled[0]!.bytes).toBe(7);
  });

  it("rejects duplicate active identities", () => {
    expect(() => compilePromptRecords([
      record({ id: "rules", version: 2, text: "one" }),
      record({ id: "rules", version: 2, text: "two" }),
    ])).toThrow("Duplicate active prompt record: rules@2");
  });

  it("omits expired records and orders priority before manifest position", () => {
    const compiled = compilePromptRecords([
      record({ id: "optional", text: "third", priority: "optional" }),
      record({ id: "expired", text: "gone", expiresAt: "2025-01-01T00:00:00.000Z" }),
      record({ id: "required", text: "second" }),
      record({ id: "protected", text: "first", priority: "protected" }),
    ], new Date("2026-01-01T00:00:00.000Z"));
    expect(compiled.map(({ id }) => id)).toEqual(["protected", "required", "optional"]);
  });
});

describe("promptManifest", () => {
  it("pins the current shadow manifest format", () => {
    expect(promptManifest([
      { id: "persona", bytes: 13 },
      { id: "memory", bytes: 8 },
    ], new Set(["memory"]))).toEqual({
      version: 1,
      bytes: 21,
      stableBytes: 13,
      volatileBytes: 8,
      entries: [
        { id: "persona", bytes: 13, position: 0, partition: "stable" },
        { id: "memory", bytes: 8, position: 1, partition: "volatile" },
      ],
    });
  });
});
