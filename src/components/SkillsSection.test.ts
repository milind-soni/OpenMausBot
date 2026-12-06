import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { setLocale } from "@/lib/i18n";
import { filterLibrarySkills, LibrarySkillMeta, unassignedBots } from "./SkillsSection";
import type { SkillsLibrarySkillWire } from "../../shared/wire";

afterEach(() => setLocale("en"));

const skill = (overrides: Partial<SkillsLibrarySkillWire> = {}): SkillsLibrarySkillWire => ({
  name: "order-audit",
  description: "Audits an order before it ships.",
  source: "local-import",
  enabled: true,
  everyBot: false,
  tags: [],
  version: null,
  importedAt: "2026-09-20T12:00:00.000Z",
  warnings: [],
  assignedBots: [],
  ...overrides,
});

describe("filterLibrarySkills", () => {
  const skills = [
    skill({ name: "order-audit", description: "Audits orders", tags: ["orders", "review"], source: "local-import" }),
    skill({ name: "polite-replies", description: "Keeps the tone friendly", tags: ["tone"], source: "bundled" }),
    skill({ name: "spreadsheet-math", description: "Formula help", tags: ["sheets"], source: "org/upload" }),
  ];

  it("matches the query against name, description, and source", () => {
    expect(filterLibrarySkills(skills, "order", null).map((s) => s.name)).toEqual(["order-audit"]);
    expect(filterLibrarySkills(skills, "FRIENDLY", null).map((s) => s.name)).toEqual(["polite-replies"]);
    expect(filterLibrarySkills(skills, "org/", null).map((s) => s.name)).toEqual(["spreadsheet-math"]);
  });

  it("narrows by tag and combines with the query", () => {
    expect(filterLibrarySkills(skills, "", "review").map((s) => s.name)).toEqual(["order-audit"]);
    expect(filterLibrarySkills(skills, "formula", "sheets").map((s) => s.name)).toEqual(["spreadsheet-math"]);
    expect(filterLibrarySkills(skills, "friendly", "sheets").map((s) => s.name)).toEqual([]);
  });

  it("returns everything for an empty query and no tag", () => {
    expect(filterLibrarySkills(skills, "   ", null)).toHaveLength(3);
  });
});

describe("LibrarySkillMeta", () => {
  it("shows the source, a version when one exists, the import date, and tags", () => {
    const html = renderToStaticMarkup(createElement(LibrarySkillMeta, {
      skill: skill({ tags: ["orders"], version: "2.1.0" }),
    }));
    expect(html).toContain("Source: local-import");
    expect(html).toContain("Version 2.1.0");
    expect(html).toContain("orders");
  });

  it("says there is no version instead of rendering a blank", () => {
    const html = renderToStaticMarkup(createElement(LibrarySkillMeta, { skill: skill() }));
    expect(html).toContain("No version");
    expect(html).not.toContain("Version ");
  });

  it("shows how often the skill was used and by which bot, or that it was not used yet", () => {
    expect(renderToStaticMarkup(createElement(LibrarySkillMeta, { skill: skill() }))).toContain("Not used yet");
    const once = renderToStaticMarkup(createElement(LibrarySkillMeta, { skill: { ...skill(), usage: { uses: 1, lastUsedAt: Date.parse("2026-10-01T09:00:00.000Z") } } }));
    expect(once).toContain("Used once, last ");
    const many = renderToStaticMarkup(createElement(LibrarySkillMeta, { skill: { ...skill(), usage: { uses: 3, lastUsedAt: Date.parse("2026-10-01T09:00:00.000Z"), lastBotId: "b1" } }, botName: "Ada" }));
    expect(many).toContain("Used 3 times, last ");
    expect(many).toContain("by Ada");
  });
});

describe("unassignedBots", () => {
  const bots = [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }];

  it("offers only the bots a skill is not assigned to", () => {
    expect(unassignedBots(skill({ assignedBots: [{ id: "b", name: "B" }] }), bots).map((bot) => bot.id)).toEqual(["a", "c"]);
    expect(unassignedBots(skill({ assignedBots: bots }), bots)).toEqual([]);
  });
});
