import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { boundRuns } from "../shared/app-frame/bindings.ts";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";
import { parseWorkflow } from "./page-workflows/workflow.ts";
import { parseSkillMd, scanSkillText } from "./skills.ts";

describe("app-remotes skill guide", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const guide = skills.find((entry) => entry.manifest.id === "app-remotes")?.instructions ?? "";
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((entry) => entry.manifest.id);

  it("is a valid skill that the scanner has nothing to say about", () => {
    expect(parseSkillMd(guide)).toMatchObject({ name: "app-remotes" });
    expect(scanSkillText(guide)).toEqual([]);
  });

  it("mounts when someone wants an easier way to use an app, and not for a page or a chart", () => {
    for (const text of ["make me a simpler Blender", "build an easier interface for my accounting app"]) expect(ids(text), text).toContain("app-remotes");
    for (const text of ["make a dashboard of last month's sales", "summarise this report", "publish this page"]) expect(ids(text), text).not.toContain("app-remotes");
  });

  it("teaches a workflow the server can read, and markup that binds it", () => {
    expect(parseWorkflow(/````markdown\n([\s\S]*?)````/.exec(guide)![1]!)).toMatchObject({ computer: "Studio Mac", source: expect.stringContaining("computer.check") });
    expect(boundRuns(guide)).toContain("draw-room");
  });
});
