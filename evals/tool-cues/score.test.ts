import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { median, scoreCue, type CueCase } from "./score.ts";

const cases = JSON.parse(readFileSync(new URL("cases.json", import.meta.url), "utf8")) as CueCase[];

describe("tool cue cases", () => {
  it("reports the median of an even count as the mean of its two middle values", () => {
    expect(median([30, 10])).toBe(20);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([])).toBe(0);
  });

  it("has a request and a near-miss for every cued tool, none naming its tool, each with a reason", () => {
    const cues = new Set(cases.map((item) => item.cue).filter(Boolean));
    for (const cue of cues) {
      expect(cases.some((item) => item.cue === cue && item.use), cue).toBe(true);
      expect(cases.some((item) => item.cue === cue && !item.use), cue).toBe(true);
    }
    expect(new Set(cases.map((item) => item.id)).size).toBe(cases.length);
    for (const item of cases) {
      expect(item.why.length, item.id).toBeGreaterThan(0);
      for (const cue of cues) expect(item.text, item.id).not.toContain(cue);
    }
  });

  it("passes a request only when its tool ran, and a drawn answer only without a table of the same data", () => {
    expect(scoreCue({ cue: "show_widget", use: true }, { calls: ["ToolSearch", "mcp__agents__show_widget"], reply: "Up 15% a month." })).toEqual({ pass: true, used: true, table: false, file: false, finished: true });
    expect(scoreCue({ cue: "show_widget", use: true }, { calls: ["mcp__agents__show_widget"], reply: "Going well.\n\n| Month | Signups |\n|---|---:|\n| Jan | 120 |" })).toMatchObject({ pass: false, table: true });
    expect(scoreCue({ cue: "attach_file", use: true }, { calls: ["Write", "mcp__agents__attach_file"], reply: "| a | b |\n|---|---|" })).toMatchObject({ pass: true });
    expect(scoreCue({ cue: "start_thread", use: true }, { calls: ["Read"] })).toMatchObject({ pass: false, used: false });
    expect(scoreCue({ cue: "show_html", use: true }, { calls: ["mcp__agents__show_html"], reply: "Here it is.", files: ["tip-calculator.zip"] })).toMatchObject({ pass: false, used: true, file: true });
    expect(scoreCue({ cue: "show_html", use: true }, { calls: ["mcp__agents__show_html"], reply: "Here it is.", files: ["photo.png"] })).toMatchObject({ pass: true, file: false });
    expect(scoreCue({ cue: "app_settings", use: true, says: "spending" }, { calls: ["mcp__agents__app_settings"], reply: "It is under Settings, Spending." })).toMatchObject({ pass: true });
    expect(scoreCue({ cue: "app_settings", use: true, says: "spending" }, { calls: ["mcp__agents__app_settings"], reply: "I am not sure." })).toMatchObject({ pass: false, used: true });
  });

  it("asks a self-knowledge answer for a detail of the docs, not the question's own words", () => {
    const answer = (id: string, reply: string) => scoreCue(cases.find((item) => item.id === id)!, { calls: ["mcp__agents__app_settings"], reply }).pass;
    expect(answer("what-is-a-skill", "I do not know what a skill is.")).toBe(false);
    expect(answer("what-is-a-skill", "A skill is a set of instructions a bot follows; turn library skills on in Settings → Skills.")).toBe(true);
    expect(answer("what-is-a-skill", "A skill is a short procedure a bot can read and follow, stored in a folder containing SKILL.md.")).toBe(true);
    expect(answer("connect-an-app", "I do not know how to connect Gmail.")).toBe(false);
    expect(answer("connect-an-app", "Save a Composio key, then open Connected apps and choose Gmail.")).toBe(true);
  });

  it("fails a near-miss that used its tool, or drew when nothing should be drawn", () => {
    expect(scoreCue({ cue: "coordinate_bots", use: false }, { calls: [] })).toMatchObject({ pass: true });
    expect(scoreCue({ cue: "coordinate_bots", use: false }, { calls: ["mcp__agents__coordinate_bots"] })).toMatchObject({ pass: false });
    expect(scoreCue({ cue: "show_html", use: false }, { calls: ["mcp__agents__show_widget"] })).toMatchObject({ pass: false });
    expect(scoreCue({ cue: "", use: false }, { calls: ["mcp__agents__show_html"] })).toMatchObject({ pass: false });
  });

  it("fails a page the tool refused, unless a later call made it", () => {
    expect(scoreCue({ cue: "show_html", use: true }, { calls: ["mcp__agents__show_html"], failed: ["mcp__agents__show_html"], reply: "Here it is." })).toMatchObject({ pass: false, used: true });
    expect(scoreCue({ cue: "show_html", use: true }, { calls: ["mcp__agents__show_html", "mcp__agents__show_html"], failed: ["mcp__agents__show_html"] })).toMatchObject({ pass: true });
  });

  it("fails a request no tool should answer when any cued tool ran, but not for a tool search", () => {
    expect(scoreCue({ cue: "", use: false }, { calls: ["mcp__agents__attach_file"] })).toMatchObject({ pass: false });
    expect(scoreCue({ cue: "", use: false }, { calls: ["ToolSearch", "Read"] })).toMatchObject({ pass: true });
  });

  it("never passes a turn that had not ended", () => {
    expect(scoreCue({ cue: "coordinate_bots", use: false }, { calls: [], finished: false })).toEqual({ pass: false, used: false, table: false, file: false, finished: false });
  });
});
