import { expect, it } from "vitest";

import { INLINE_PAGE_GUIDE } from "./agents-app-tools.ts";
import { availableTools, fullInputSchema } from "./agents-catalog.ts";
import { catalogProfileFromEnv, type CatalogProfile } from "./agents-catalog-profile.ts";

const PROFILE: CatalogProfile = { skillAuthoring: false, sharedComputers: false, voiceNotes: false, cloudHome: false, chief: false, botId: "bot" };
const bytes = (profile: Partial<CatalogProfile>) => Buffer.byteLength(JSON.stringify(availableTools({ ...PROFILE, ...profile })));
const showHtml = (profile: Partial<CatalogProfile>) => availableTools({ ...PROFILE, ...profile }).find((tool) => tool.name === "show_html")!;

it("leaves the tool list as it was with the switch off, and swaps only show_html's theme line for the guide when on", () => {
  expect(JSON.stringify(availableTools({ ...PROFILE, inlinePages: false }))).toBe(JSON.stringify(availableTools(PROFILE)));
  const off = showHtml({}), on = showHtml({ inlinePages: true });
  expect(off.description).toContain("Theme: --color-text-primary");
  expect(off.description).not.toContain("check: true");
  expect(on.description).toContain(INLINE_PAGE_GUIDE);
  expect(on.description).toContain("do not repeat its content as a table or list");
  expect(off.description).not.toContain("do not repeat");
  expect(on.description).not.toContain("Theme: --color-text-primary");
  expect(Object.keys(on.inputSchema.properties as object)).toEqual(expect.arrayContaining(["check", "width"]));
  const others = (profile: Partial<CatalogProfile>) => JSON.stringify(availableTools({ ...PROFILE, ...profile }).filter((tool) => tool.name !== "show_html"));
  expect(others({ inlinePages: true })).toBe(others({}));
});

it("costs a known number of bytes per turn when on, inside the 2% budget", () => {
  const added = bytes({ inlinePages: true }) - bytes({});
  expect(added).toBeGreaterThan(0);
  expect(added).toBeLessThan(1_000);
});

it("reads the switch from the harness and holds every call to the schema that has check", () => {
  expect(catalogProfileFromEnv({ OMB_INLINE_PAGES: "1" }).inlinePages).toBe(true);
  expect(catalogProfileFromEnv({}).inlinePages).toBe(false);
  expect(Object.keys((fullInputSchema("show_html") as { properties: object }).properties)).toEqual(expect.arrayContaining(["check", "width", "html"]));
});
