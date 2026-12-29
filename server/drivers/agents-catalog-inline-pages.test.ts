import { expect, it } from "vitest";

import { INLINE_PAGE_CHECK_GUIDE, INLINE_SHOW_HTML_DESCRIPTION } from "./agents-app-tools.ts";
import { availableTools, fullInputSchema } from "./agents-catalog.ts";
import { catalogProfileFromEnv, type CatalogProfile } from "./agents-catalog-profile.ts";

const PROFILE: CatalogProfile = { skillAuthoring: false, sharedComputers: false, voiceNotes: false, cloudHome: false, chief: false, botId: "bot" };
const PROFILES: Array<Partial<CatalogProfile>> = [
  {}, { chief: true }, { skillAuthoring: true }, { sharedComputers: true }, { voiceNotes: true },
  { chief: true, skillAuthoring: true, sharedComputers: true, voiceNotes: true },
];
const tools = (profile: Partial<CatalogProfile>) => availableTools({ ...PROFILE, ...profile });
const bytes = (profile: Partial<CatalogProfile>) => Buffer.byteLength(JSON.stringify(tools(profile)));
const showHtml = (profile: Partial<CatalogProfile>) => tools(profile).find((tool) => tool.name === "show_html")!;

it("leaves the tool list as it was with the switch off, and swaps only show_html when on", () => {
  expect(JSON.stringify(tools({ inlinePages: false }))).toBe(JSON.stringify(tools({})));
  const off = showHtml({}), on = showHtml({ inlinePages: true });
  expect(off.description).toContain("Theme: --color-text-primary");
  expect(off.description).not.toContain("check: true");
  expect(on.description).toBe(INLINE_SHOW_HTML_DESCRIPTION);
  expect(on.description).toContain("never repeat its content");
  expect(Object.keys(on.inputSchema.properties as object)).toEqual(expect.arrayContaining(["check", "width", "check_id", "height"]));
  for (const unused of ["frameless", "fallback_text"]) expect(Object.keys(on.inputSchema.properties as object)).not.toContain(unused);
  const others = (profile: Partial<CatalogProfile>) => JSON.stringify(tools(profile).filter((tool) => tool.name !== "show_html"));
  expect(others({ inlinePages: true })).toBe(others({}));
});

it("never says markdown table, so a lookup cue cannot pull charts out of the widget", () => {
  for (const profile of PROFILES) {
    for (const tool of tools({ ...profile, inlinePages: true })) expect(JSON.stringify(tool), tool.name).not.toContain("markdown table");
  }
  expect(INLINE_PAGE_CHECK_GUIDE).not.toContain("markdown table");
});

it("costs no more per turn with the switch on than off, for every profile", () => {
  for (const profile of PROFILES) expect(bytes({ ...profile, inlinePages: true }), JSON.stringify(profile)).toBeLessThanOrEqual(bytes(profile));
});

it("reads the switch from the harness, and holds a call to the schema its bot was shown", () => {
  expect(catalogProfileFromEnv({ OMB_INLINE_PAGES: "1" }).inlinePages).toBe(true);
  expect(catalogProfileFromEnv({}).inlinePages).toBe(false);
  for (const inlinePages of [true, false]) {
    expect(fullInputSchema("show_html", inlinePages)).toEqual(showHtml({ inlinePages }).inputSchema);
  }
});

it("tells a bot the size each kind of page may have", () => {
  for (const inlinePages of [true, false]) expect(showHtml({ inlinePages }).description).toContain("html or jsx at most 256 KB, a folder's index.html 2 MB.");
});
