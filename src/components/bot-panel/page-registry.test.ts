import { describe, expect, it } from "vitest";

import { BOT_SECTIONS } from "../bot-settings/sections";
import { isSimplePage, PAGES, PANEL_TABS, sectionTarget } from "./page-registry";

describe("the bot panel's page registry", () => {
  it("lands every settings section on a tab, and on a Simple page that lives on that tab", () => {
    for (const { id } of BOT_SECTIONS) {
      const target = sectionTarget(id);
      expect(PANEL_TABS).toContain(target.tab);
      if (target.page) {
        expect(isSimplePage(target.page), id).toBe(true);
        expect(PAGES[target.page].home, id).toBe(target.tab);
      }
    }
  });

});
