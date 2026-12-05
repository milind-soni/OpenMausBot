import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DOCS_INDEX, docsPageMarkdown, guideRoutes, routePage, selfHelpAbout } from "./self-help.ts";

describe("app_settings about", () => {
  it("leads with this version's docs and carries the built-in guide", () => {
    const text = selfHelpAbout("0.1.195", "---\nname: openmausbot-docs\n---\n# OpenMausBot, documented\n\nRead `~/.openmausbot/config.json`.\n\n## Where a question goes\n\n| Asks about | Page |\n| --- | --- |\n| Memory | `memory.md` |\n\n## Rules that hold everywhere\n\n- Read the file back.");
    expect(text.split("\n")[0]).toBe("This is OpenMausBot 0.1.195.");
    expect(text).toContain("https://github.com/milind-soni/OpenMausBot/tree/v0.1.195/docs");
    expect(text).toContain(DOCS_INDEX);
    expect(text).toContain("## Where a question goes\n\n| Asks about | Page |");
    expect(text).not.toContain("~/.openmausbot");
    expect(text).not.toContain("Read the file back");
  });

  it("still answers without the guide", () => {
    expect(selfHelpAbout("0.1.195", null)).not.toContain("undefined");
  });
});

describe("a feature's one line in about", () => {
  it("comes after the docs and before the guide", () => {
    const text = selfHelpAbout("0.1.195", "## Where a question goes\n| a | b |", ["Skills library: one shared store."]);
    expect(text.indexOf("Turned on here:")).toBeGreaterThan(text.indexOf("app_settings doctor"));
    expect(text.indexOf("- Skills library: one shared store.")).toBeLessThan(text.indexOf("## Where a question goes"));
  });
});

describe("about never sends a bot to the data folder's files", () => {
  const shipped = readFileSync(join(import.meta.dirname, "..", "skills", "openmausbot-docs", "SKILL.md"), "utf8");

  it("keeps only the shipped guide's table of which page answers what", () => {
    const routes = guideRoutes(shipped)!;
    expect(routes.startsWith("## Where a question goes")).toBe(true);
    expect(routes).toContain("`approval-levels.md`");
    expect(routes).not.toMatch(/^## (?!Where a question goes)/m);
  });

  it("says to name a missing setting as not available, and never to open config.json, whatever the guide says", () => {
    const text = selfHelpAbout("0.1.195", shipped);
    expect(text).not.toMatch(/~\/\.openmausbot|read what you need|edited by hand|OMB_DATA_DIR/);
    expect(text.match(/config\.json/g)).toEqual(["config.json"]);
    expect(text).toContain("A setting they do not have is not available to you: say so and name the docs page. Never open config.json or another file in the data folder; they hold saved keys.");
  });

  it("has no guide to give when the routes table is missing", () => {
    expect(guideRoutes("# Only a heading")).toBeNull();
    expect(guideRoutes(null)).toBeNull();
  });
});

describe("a docs page as Markdown", () => {
  it("is addressed the way apps/docs serves it, with content.md after the slug", () => {
    expect(docsPageMarkdown("providers/troubleshooting")).toBe("https://docs.openmausbot.com/llms.mdx/docs/providers/troubleshooting/content.md");
    const route = readFileSync(join(import.meta.dirname, "..", "apps", "docs", "app", "llms.mdx", "docs", "[[...slug]]", "route.ts"), "utf8");
    expect(route).toContain("slug?.slice(0, -1)");
    expect(readFileSync(join(import.meta.dirname, "..", "apps", "docs", "lib", "source.ts"), "utf8")).toContain("[...page.slugs, 'content.md']");
  });

  it("is the address about gives", () => {
    expect(selfHelpAbout("0.1.195", null)).toContain("https://docs.openmausbot.com/llms.mdx/docs/<page>/content.md is one page as Markdown");
  });
});

describe("about with a topic", () => {
  const shipped = readFileSync(join(import.meta.dirname, "..", "skills", "openmausbot-docs", "SKILL.md"), "utf8");
  const routes = guideRoutes(shipped);

  it("finds the page the shipped guide routes the topic to", () => {
    expect(routePage(routes, "How do approval levels work here?")).toBe("approval-levels.md");
    expect(routePage(routes, "where does my bot keep what it remembers? memory")).toBe("memory.md");
    expect(routePage(routes, "What's the capital of Australia?")).toBeNull();
    expect(routePage(null, "approval")).toBeNull();
  });

  it("leads with this version's page when the install has it, and its address when it does not", () => {
    const withPage = selfHelpAbout("0.1.195", shipped, [], { name: "approval-levels.md", text: "# Approval levels\nSends follow Sending on your behalf." });
    expect(withPage.startsWith("This version's page approval-levels.md; answer from it:\n\n# Approval levels")).toBe(true);
    const without = selfHelpAbout("0.1.195", shipped, [], { name: "approval-levels.md", text: null });
    expect(without.split("\n")[0]).toBe("The page for this is approval-levels.md: https://github.com/milind-soni/OpenMausBot/blob/v0.1.195/docs/approval-levels.md for this version. Read it before answering.");
    expect(without).not.toContain("/blob/main/");
  });
});
