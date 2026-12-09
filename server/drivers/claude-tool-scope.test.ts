import { expect, it } from "vitest";

import { claudeNativeDenies } from "./claude-tool-scope.ts";

it("names the built-in tools a selection excludes, and nothing else", () => {
  expect(claudeNativeDenies(undefined)).toEqual([]);
  expect(claudeNativeDenies({})).toEqual([]);
  expect(claudeNativeDenies({ deny: ["mcp:notes:read"] })).toEqual([]);
  expect(claudeNativeDenies({ deny: ["native:GenerateImage", "mcp:notes:read"] })).toEqual(["GenerateImage"]);
  expect(claudeNativeDenies({ allow: ["native:*"], deny: ["native:Read", "native:Write"] })).toEqual(["Read", "Write"]);
  expect(claudeNativeDenies({ allow: ["native:*", "mcp:notes:*"], deny: ["native:propose_skills"] })).toEqual(["propose_skills"]);
});

it("refuses a selector the CLI would read as a rule rather than a tool", () => {
  for (const name of ["Bash(git *)", "Read, Write", "!Bash", "Bash Edit", "Read.Write"]) {
    expect(() => claudeNativeDenies({ deny: [`native:${name}`] }), name).toThrow(/is not a tool name/);
  }
});
