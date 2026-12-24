import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ABOUT_PAGE_CHARS, guideRoutes, pageParts, routedPages, routePage, selfHelpAbout, withoutLinks } from "./self-help.ts";

const shipped = readFileSync(join(import.meta.dirname, "..", "skills", "openmausbot-docs", "SKILL.md"), "utf8");
const routes = guideRoutes(shipped);

describe("app_settings about", () => {
  it("names this version, gives no link, and carries the routes table when asked about nothing", () => {
    const text = selfHelpAbout("0.1.195", "---\nname: openmausbot-docs\n---\n# OpenMausBot, documented\n\nRead `~/.openmausbot/config.json`.\n\n## Where a question goes\n\n| Asks about | Page |\n| --- | --- |\n| Memory | `memory.md` |\n\n## Rules that hold everywhere\n\n- Read the file back.");
    expect(text.split("\n")[0]).toBe("This is OpenMausBot 0.1.195.");
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).toContain("## Where a question goes\n\n| Asks about | Page |");
    expect(text).not.toContain("~/.openmausbot");
    expect(text).not.toContain("Read the file back");
  });

  it("still answers without the guide", () => {
    expect(selfHelpAbout("0.1.195", null)).not.toContain("undefined");
  });

  it("puts a feature that is on here after the docs and before the guide", () => {
    const text = selfHelpAbout("0.1.195", "## Where a question goes\n| a | b |", ["Skills library: one shared store."]);
    expect(text.indexOf("Turned on here:")).toBeGreaterThan(text.indexOf("app_settings doctor"));
    expect(text.indexOf("- Skills library: one shared store.")).toBeLessThan(text.indexOf("## Where a question goes"));
  });
});

describe("about never sends a bot to the data folder's files", () => {
  it("keeps only the shipped guide's table of which page answers what", () => {
    expect(routes!.startsWith("## Where a question goes")).toBe(true);
    expect(routes).toContain("`approval-levels.md`");
    expect(routes).not.toMatch(/^## (?!Where a question goes)/m);
  });

  it("names config.json only to forbid it, whatever the guide says", () => {
    const text = selfHelpAbout("0.1.195", shipped);
    expect(text).not.toMatch(/~\/\.openmausbot|read what you need|edited by hand|OMB_DATA_DIR/);
    expect(text.match(/config\.json/g)).toEqual(["config.json"]);
    expect(text).toContain("Never open config.json or another file in the data folder; they hold saved keys.");
  });

  it("has no guide to give when the routes table is missing", () => {
    expect(guideRoutes("# Only a heading")).toBeNull();
    expect(guideRoutes(null)).toBeNull();
  });
});

describe("about with a topic", () => {
  it("finds the page the shipped guide routes the topic to, by whole words", () => {
    expect(routePage(routes, "How do approval levels work here?")).toBe("approval-levels.md");
    expect(routePage(routes, "where does my bot keep what it remembers? memory")).toBe("memory.md");
    expect(routePage(routes, "How do I switch all of my bot's threads to one model?")).toBe("thread-models.md");
    expect(routePage(routes, "my old threads use their own model")).toBe("thread-models.md");
    expect(routePage(routes, "What does Simple mode hide?")).toBeNull();
    expect(routePage(routes, "What's the capital of Australia?")).toBeNull();
    expect(routePage(null, "approval")).toBeNull();
  });

  it("picks the page of a shared row whose name fits the topic, and ships every page a row names", () => {
    expect(routePage(routes, "team incidents")).toBe("team-incidents.md");
    expect(routePage(routes, "image generation")).toBe("image-generation.md");
    expect(routePage(routes, "meeting notes")).toBe("meeting-notes.md");
    expect(routePage(routes, "shared departments")).toBe("team-sharing.md");
    expect(routedPages(routes)).toEqual(expect.arrayContaining(["team-incidents.md", "image-generation.md", "meeting-notes.md", "byo-vps.md"]));
  });

  it("keeps the short names the routes table uses", () => {
    expect(routePage(routes, "VPS")).toBe("deploy-vps.md");
    expect(routePage(routes, "mcp")).toBe("custom-mcp-servers.md");
    expect(routePage(routes, "the CLI")).not.toBeNull();
  });

  it("leaves room for the matching section after an opening longer than the limit", () => {
    const page = `# Approval levels\n${"Opening paragraph about levels.\n\n".repeat(400)}## Provider mappings\nEach engine's levels, side by side.\n\n## Other\nUnrelated.`;
    const text = pageParts(page, "provider mappings");
    expect(text.startsWith("# Approval levels\nOpening paragraph")).toBe(true);
    expect(text).toContain("## Provider mappings\nEach engine's levels, side by side.");
    expect(text).not.toContain("## Other");
    expect(text.length).toBeLessThanOrEqual(ABOUT_PAGE_CHARS);
  });

  it("passes on an opening that answers better than any section up to the limit, a long table row included", () => {
    const rows = Array.from({ length: 16 }, (_, row) => `| Level ${row} | ${row === 11 ? "Sending on your behalf decides it. " : ""}${"Row detail. ".repeat(40)}|`);
    const page = `# Approval levels\n\nApproval levels belong to a bot.\n\n${rows.join("\n")}\n\n## Answering a request\nApprove or deny approval requests.`;
    const text = pageParts(page, "How do approval levels work here?");
    expect(text).toContain("Sending on your behalf");
    expect(text).not.toContain("## Answering a request");
    expect(text.length).toBeLessThanOrEqual(ABOUT_PAGE_CHARS);
  });

  it("gives the same parts whatever line endings the page was checked out with", () => {
    const rows = Array.from({ length: 16 }, (_, row) => `| Level ${row} | ${"Row detail. ".repeat(40)}|`);
    const page = `# Approval levels\n\nApproval levels belong to a bot.\n\n${rows.join("\n")}\n\n## Provider mappings\nEach engine's levels, side by side.\n\n## Other\nUnrelated.`;
    for (const topic of ["How do approval levels work here?", "provider mappings"]) {
      expect(pageParts(page.replace(/\n/g, "\r\n"), topic)).toBe(pageParts(page, topic));
    }
    expect(withoutLinks("a\r\nb\r\n\r\nc")).toBe("a\nb\n\nc");
  });

  it("counts the newline that joins each section in the limit", () => {
    const opening = `# Memory\n${"a".repeat(2_990)}`;
    const text = pageParts(`${opening}\n## Upkeep\n${"b".repeat(2_991)}`, "upkeep");
    expect(text.startsWith(opening)).toBe(true);
    expect(text).toContain("## Upkeep");
    expect(text.length).toBeLessThanOrEqual(ABOUT_PAGE_CHARS);
    const two = pageParts(`${opening}\n## Upkeep\n${"b".repeat(1_490)}\n## Upkeep two\n${"c".repeat(1_490)}`, "upkeep");
    expect(two.length).toBeLessThanOrEqual(ABOUT_PAGE_CHARS);
  });

  it("gives the opening of a matching section too long to pass on whole", () => {
    const page = `# Memory\nIntro.\n\n## Memory upkeep\nUpkeep tidies memory each night.\n\n${"Upkeep detail. ".repeat(600)}\n\n## Other\nUnrelated.`;
    const text = pageParts(page, "memory upkeep");
    expect(text).toContain("## Memory upkeep\nUpkeep tidies memory each night.");
    expect(text.length).toBeLessThanOrEqual(ABOUT_PAGE_CHARS);
  });

  it("passes on a link's words without its address, and leaves code as written", () => {
    expect(withoutLinks("See [the guide](https://example.com/guide) or https://example.com/x.\n\n```sh\ncurl https://example.com/install.sh\n```\nRun `open https://localhost:5173`.")).toBe(
      "See the guide or .\n\n```sh\ncurl https://example.com/install.sh\n```\nRun `open https://localhost:5173`.",
    );
  });

  it("gives the page's parts that answer it, within the limit, then says to answer from them", () => {
    const page = `# Memory\nIntro.\n\n## Where it lives\n${"MEMORY.md on this computer. ".repeat(40)}\n\n## Unrelated\n${"x ".repeat(ABOUT_PAGE_CHARS)}`;
    const text = selfHelpAbout("0.1.195", shipped, [], { topic: "where does memory live", page: { name: "memory.md", text: page }, settings: ["Memory (Bot settings → Memory): what this bot remembers."] });
    expect(text.startsWith("From this version's page memory.md:\n\n# Memory\nIntro.\n\n## Where it lives")).toBe(true);
    expect(text).not.toContain("## Unrelated");
    expect(text).toContain("In Settings:\n- Memory (Bot settings → Memory): what this bot remembers.");
    expect(text).not.toMatch(/https?:\/\/|## Where a question goes/);
    expect(text.endsWith("Answer from this: it is this version's own documentation, so no web page or helper is needed.")).toBe(true);
  });

  it("never passes on more than the limit of a page", () => {
    expect(pageParts(`# Long\n${"word ".repeat(ABOUT_PAGE_CHARS)}`, "anything").length).toBeLessThanOrEqual(ABOUT_PAGE_CHARS);
  });

  it("names a routed page this install does not ship, without a link", () => {
    const text = selfHelpAbout("0.1.195", shipped, [], { topic: "approval levels", unshipped: "approval-levels.md" });
    expect(text.split("\n")[0]).toBe("The docs page for this is approval-levels.md; this install does not ship its docs.");
    expect(text).not.toMatch(/https?:\/\//);
  });

  it("says when nothing matches, with the routes table to try again from", () => {
    const text = selfHelpAbout("0.1.195", shipped, [], { topic: "capital of Australia" });
    expect(text.split("\n")[0]).toBe("Nothing in this version's docs or Settings matches \"capital of Australia\". Call about once more with the words of a row below; if that finds nothing too, say the app's docs do not cover it.");
    expect(text).toContain("## Where a question goes");
    expect(text).not.toMatch(/https?:\/\//);
  });
});
