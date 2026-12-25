import { describe, expect, it } from "vitest";

import { codexSpawnContract } from "./codex-warm.ts";
import { withSkillBox, withSkillReads } from "./skill-reads.ts";

const ROOTS = ["/data/skills-library/skills/standup"];

describe("a turn's shared skill folders in the bot box", () => {
  it("adds them to a launch's read-only lines and leaves a launch without them as it was", () => {
    const launch = { command: "engine", ro: ["/data/hook-tokens/t"] };
    expect(withSkillReads(launch, ROOTS)).toEqual({ command: "engine", ro: ["/data/hook-tokens/t", ...ROOTS] });
    expect(withSkillReads({ command: "engine" }, ROOTS)).toEqual({ command: "engine", ro: ROOTS });
    expect(withSkillReads(launch, undefined)).toBe(launch);
    expect(withSkillReads(launch, [])).toBe(launch);
  });

  it("keeps Codex's admitted custom environment beside them", () => {
    expect(withSkillBox({ box: { allowEnv: ["WOO_KEY"] } }, ROOTS)).toEqual({ box: { allowEnv: ["WOO_KEY"], ro: ROOTS } });
    expect(withSkillBox({}, ROOTS)).toEqual({ box: { allowEnv: [], ro: ROOTS } });
    const custom = { box: { allowEnv: ["WOO_KEY"] } };
    expect(withSkillBox(custom, undefined)).toBe(custom);
    expect(withSkillBox({}, [])).toEqual({});
  });

  it("changes a kept Codex process's contract, so a skill taken away is not left readable", () => {
    const contract = (box: unknown) => codexSpawnContract({ cli: "codex-not-installed", args: [], env: { PATH: "/nowhere", CODEX_HOME: "/nowhere" }, cwd: "/work", box, thread: {}, login: null });
    expect(contract(withSkillBox({}, ROOTS).box)).not.toBe(contract(withSkillBox({}, []).box));
    expect(contract(withSkillBox({}, ROOTS).box)).not.toBe(contract(withSkillBox({}, [...ROOTS, "/data/skills-library/skills/other"]).box));
  });
});
