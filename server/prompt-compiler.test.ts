import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import {
  applyPromptBudget,
  compilePromptRecords,
  mountPromptReferences,
  parseTurnCheckpoint,
  promptManifest,
  serializeTurnCheckpoint,
  type PromptRecord,
  type TurnCheckpoint,
} from "./prompt-compiler.ts";

const record = (overrides: Partial<PromptRecord> & Pick<PromptRecord, "id" | "text">): PromptRecord => ({
  version: 1,
  source: "test",
  scope: ["system"],
  priority: "required",
  active: true,
  ...overrides,
});

describe("compilePromptRecords", () => {
  it("matches the golden compiled-record fixture", () => {
    const fixture = JSON.parse(readFileSync(new URL("./testing/fixtures/prompt-compiler-golden.json", import.meta.url), "utf8")) as {
      records: PromptRecord[];
      compiled: unknown;
    };
    expect(compilePromptRecords(fixture.records)).toEqual(fixture.compiled);
  });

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

  it("preserves similar records with different canonical identities", () => {
    const compiled = compilePromptRecords([
      record({ id: "safety-one", text: "Never send credentials." }),
      record({ id: "safety-two", text: "Never send credentials to another site." }),
    ]);
    expect(compiled.map(({ id }) => id)).toEqual(["safety-one", "safety-two"]);
  });
});

describe("applyPromptBudget", () => {
  it("sheds optional records in the fixed class order", () => {
    const compiled = compilePromptRecords([
      record({ id: "core", text: "core", priority: "protected" }),
      record({ id: "recent", text: "recent", priority: "optional", shedClass: "older-recent-work" }),
      record({ id: "stale", text: "stale", priority: "optional", shedClass: "stale-history" }),
      record({ id: "reference", text: "reference", priority: "optional", shedClass: "optional-reference" }),
      record({ id: "resolved", text: "resolved", priority: "optional", shedClass: "resolved-state" }),
    ]);
    const result = applyPromptBudget(compiled, 10);
    expect(result.records.map(({ id }) => id)).toEqual(["core", "recent"]);
    expect(result.omitted.map(({ id }) => id)).toEqual(["stale", "reference", "resolved"]);
    expect(result.bytes).toBe(10);
  });

  it("never sheds protected or required records", () => {
    const compiled = compilePromptRecords([
      record({ id: "protected", text: "safe", priority: "protected" }),
      record({ id: "required", text: "needed" }),
      record({ id: "optional", text: "extra", priority: "optional" }),
    ]);
    expect(() => applyPromptBudget(compiled, 9)).toThrow("cannot contain 10 protected and required bytes");
    expect(applyPromptBudget(compiled, 10).records.map(({ id }) => id)).toEqual(["protected", "required"]);
  });
});

describe("mountPromptReferences", () => {
  it("mounts references only for explicit capabilities", () => {
    const references = [
      { ...record({ id: "trade", text: "Trade reference" }), capability: "trade" },
      { ...record({ id: "design", text: "Design reference" }), capability: "design" },
    ];
    expect(mountPromptReferences(references, new Set(["design"]))).toEqual([
      record({ id: "design", text: "Design reference" }),
    ]);
  });
});

describe("turn checkpoints", () => {
  it("round-trips every required and optional field deterministically", () => {
    const checkpoint: TurnCheckpoint = {
      objective: "Compile prompts",
      status: "active",
      constraints: ["No production changes"],
      blocker: "None",
      owner: "MausBot",
      nextAction: "Verify",
      links: ["docs/verification/README.md"],
    };
    const serialized = serializeTurnCheckpoint(checkpoint);
    expect(serializeTurnCheckpoint(checkpoint)).toBe(serialized);
    expect(parseTurnCheckpoint(serialized)).toEqual(checkpoint);
  });

  it("rejects incomplete checkpoints", () => {
    expect(() => parseTurnCheckpoint('{"objective":"missing fields"}')).toThrow("Invalid turn checkpoint");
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
