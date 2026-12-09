import { expect, it } from "vitest";

import { toolScopeRefusal } from "../../shared/tool-scope-support.ts";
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

it("refuses exactly the selections the settings card refuses", () => {
  for (const scope of [{ deny: ["native:Bash(git status)"] }, { allow: ["native:*"], deny: ["native:Read, Write"] }]) {
    expect(toolScopeRefusal("claudeAgent", scope), JSON.stringify(scope)).toBe("native-rule");
    expect(() => claudeNativeDenies(scope), JSON.stringify(scope)).toThrow(/is not a tool name/);
  }
  for (const scope of [undefined, {}, { deny: ["mcp:notes:read"] }, { allow: ["native:*"], deny: ["native:GenerateImage"] }]) {
    expect(toolScopeRefusal("claudeAgent", scope), JSON.stringify(scope)).toBeUndefined();
    expect(() => claudeNativeDenies(scope), JSON.stringify(scope)).not.toThrow();
  }
});
