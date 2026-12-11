import { describe, expect, it } from "vitest";

import { availableTools, type CatalogProfile } from "./agents-catalog.ts";

const PROFILE: CatalogProfile = {
  skillAuthoring: false, sharedComputers: false, voiceNotes: false, cloudHome: false, chief: false, botId: "bot-scout",
};

describe("the Local VM's tools", () => {
  it.each([
    { label: "a server without a container runtime", profile: { ...PROFILE, localVm: false }, canExport: false },
    { label: "a Cloud home", profile: { ...PROFILE, cloudHome: true }, canExport: false },
    { label: "a server with a Local VM", profile: { ...PROFILE, localVm: true }, canExport: true },
    { label: "an unspecified server", profile: PROFILE, canExport: true },
  ])("keeps listing attachments but gates VM tools on $label", ({ profile, canExport }) => {
    const names = availableTools(profile).map((tool) => tool.name);
    expect(names).toContain("list_chat_attachments");
    expect(names.includes("get_chat_attachment")).toBe(canExport);
    expect(names.includes("vm_exec")).toBe(canExport);
  });

  it("are not offered as a place to pick either", () => {
    const surfaces = (profile: CatalogProfile) => {
      const tool = availableTools({ ...profile, computerSelection: true }).find((candidate) => candidate.name === "select_computer");
      const properties = (tool?.inputSchema as { properties?: { surface?: { enum?: string[] } } } | undefined)?.properties;
      return properties?.surface?.enum ?? [];
    };
    expect(surfaces({ ...PROFILE, localVm: false })).not.toContain("vm");
    expect(surfaces({ ...PROFILE, localVm: false })).toContain("auto");
    expect(surfaces({ ...PROFILE, localVm: true })).toContain("vm");
  });
});
