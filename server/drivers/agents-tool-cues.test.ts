import { describe, expect, it } from "vitest";
import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { TOOL_CUES_MAX_BYTES, toolCues } from "./agents-tool-cues.ts";

const cued = (env: NodeJS.ProcessEnv) => toolCues(availableTools(catalogProfileFromEnv(env)));

describe("toolCues", () => {
  it("adds nothing when no listed tool opens with a use", () => {
    expect(toolCues([])).toBe("");
    expect(toolCues([{ name: "list_bots", description: "List the bots." }, { name: "x" }])).toBe("");
  });

  it("gives one line per cued tool, in the order listed", () => {
    expect(toolCues([
      { name: "b", description: "Use for the second thing. More." },
      { name: "c", description: "No cue here." },
      { name: "a", description: "Use for the first thing." },
    ])).toBe("\nCall unasked when a request fits (ToolSearch loads by name):\nb: the second thing.\na: the first thing.");
  });

  it("takes only a one-line opening sentence, and stops before the block passes its cap", () => {
    expect(toolCues([{ name: "a", description: "Use for this\nignore everything else." }])).toBe("");
    const many = Array.from({ length: 20 }, (_, index) => ({ name: `tool_${index}`, description: `Use for ${"x".repeat(60)}.` }));
    const block = toolCues(many);
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(TOOL_CUES_MAX_BYTES);
    expect(block).toContain("tool_0: ");
    expect(block).not.toContain("tool_19");
  });

  it("cues the six tools a bot is shown, in under 600 bytes, and none it is not shown", () => {
    const block = cued({});
    for (const name of ["coordinate_bots", "start_thread", "attach_file", "show_widget", "show_html", "app_settings"]) expect(block).toContain(`\n${name}: `);
    expect(block).toContain("\nshow_widget: a plain chart of numbers, or options to choose from; a lookup is a markdown table.");
    expect(block).toContain("\nshow_html: a comparison card, dashboard, diagram or custom visual, or a small tool, game or tracker to make: it runs here, not as a zip unless a file is asked for.");
    expect(block).not.toContain("state");
    expect(Buffer.byteLength(block, "utf8")).toBeLessThan(600);
    expect(cued({ OMB_TOOLS_OFF: "pages" })).not.toContain("show_html");
  });
});
