import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { parseShowHtmlInput } from "../shared/app.ts";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";
import { expandDesignTurnText } from "./turn-commands.ts";

describe("design-canvas skill guide", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((skill) => skill.manifest.id);
  const guide = readFileSync(join(process.cwd(), "skills/design-canvas/SKILL.md"), "utf8");

  it("comes with /design, a design request and a design to build, and stays out of other work", () => {
    for (const text of [expandDesignTurnText("/design a login screen"), expandDesignTurnText("/design"), "Design a settings screen for a bank", "redesign the header", "show me layout options", "Make a clickable prototype of the sign-up", "1. <section>; the design Calm, chosen to be built"]) {
      expect(ids(text), text).toContain("design-canvas");
    }
    for (const text of ["fix the login bug", "What did the designer say?", "Summarise the design doc", "reply to Ada"]) expect(ids(text), text).not.toContain("design-canvas");
  });

  it("shows an example the page tool takes, and stays short", () => {
    const example = /```html\n([\s\S]*?)```/.exec(guide)![1]!;
    expect(parseShowHtmlInput({ title: "Plans", html: example }).ok).toBe(true);
    expect(example).toContain('data-artboard="Calm"');
    const tweaks = JSON.parse(/<script type="application\/json" data-tweaks>([\s\S]*?)<\/script>/.exec(guide)![1]!) as Array<{ var: string }>;
    for (const { var: name } of tweaks) expect(guide).toContain(`${name}: `);
    expect(guide).toContain("A new page has no `app_id`");
    expect(guide.split("\n").length).toBeLessThanOrEqual(110);
  });
});
