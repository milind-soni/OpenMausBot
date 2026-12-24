import { describe, expect, it } from "vitest";

import { LISTED_CHARS_MAX } from "./mcp-directory.ts";
import { menuChars, planToolMenu, type MenuServer } from "./mcp-tool-menu.ts";

const server = (name: string, tools: number, chars = 100, core?: number): MenuServer => ({ name, tools: Array.from({ length: tools }, () => chars), ...(core === undefined ? {} : { core }) });

describe("the context-share trigger", () => {
  it("allows a tenth of the window in characters, held to the listed-characters cap", () => {
    expect(menuChars(8_000)).toBe(3_200);
    expect(menuChars(128_000)).toBe(51_200);
    expect(menuChars(1_000_000)).toBe(LISTED_CHARS_MAX);
    expect(menuChars(undefined)).toBe(menuChars(128_000));
    expect(menuChars(Number.NaN)).toBe(menuChars(128_000));
  });

  it("lists everything while the tools fit the count and the share", () => {
    const servers = [server("agents", 40, 1_000, 0), server("notes", 5, 1_000), server("crm", 10, 1_000)];
    expect(planToolMenu(servers, { limit: 127, contextWindow: 128_000 })).toEqual({ listed: [40, 5, 10], searched: false });
    expect(planToolMenu(servers, { limit: null, contextWindow: 8_000 })).toEqual({ listed: [40, 0, 0], searched: true });
  });

  it("does not count the core against the share, so a big core alone never sends the rest to search", () => {
    const servers = [server("agents", 70, 1_100, 0), server("notes", 5)];
    expect(planToolMenu(servers, { limit: null, contextWindow: 128_000 })).toEqual({ listed: [70, 5], searched: false });
  });

  it("turns the search on for context share alone, on a provider with no count limit", () => {
    const servers = [server("agents", 10, 100, 0), server("big", 30, 2_000), server("small", 3, 500)];
    const menu = planToolMenu(servers, { limit: null, contextWindow: 128_000 });
    expect(menu).toEqual({ listed: [10, 0, 3], searched: true });
  });
});

describe("the tool menu past a limit", () => {
  it("keeps room for the search's three tools and lists the smallest servers whole", () => {
    expect(planToolMenu([server("a", 12), server("b", 5)], { limit: 13 }).listed).toEqual([0, 5]);
    expect(planToolMenu([server("a", 4), server("b", 40), server("c", 6)], { limit: 13 }).listed).toEqual([4, 0, 6]);
  });

  it("lists a core server in part when the count runs out, and the search holds the rest", () => {
    const menu = planToolMenu([server("computer", 100, 100, 1), server("agents", 51, 100, 0), server("notes", 5)], { limit: 127 });
    expect(menu).toEqual({ listed: [73, 51, 0], searched: true });
  });

  it("puts the servers the bot used first, most used first, before smaller unused ones", () => {
    const servers = [server("small", 2), server("crm", 30), server("mail", 20)];
    expect(planToolMenu(servers, { limit: 40 }).listed).toEqual([2, 0, 20]);
    expect(planToolMenu(servers, { limit: 40, rank: ["crm"] }).listed).toEqual([2, 30, 0]);
    expect(planToolMenu(servers, { limit: 40, rank: ["mail", "crm"] }).listed).toEqual([2, 0, 20]);
  });

  it("honors a tighter maxChars cap and pins previously listed servers ahead of changing rank for prefix-cache stability", () => {
    const servers = [server("agents", 10, 200, 0), server("browser", 15, 1_500), server("email", 5, 1_000)];
    // Without maxChars (128k window -> 51,200 chars), all three fit directly.
    expect(planToolMenu(servers, { limit: 120, contextWindow: 128_000 })).toEqual({ listed: [10, 15, 5], searched: false });
    // With Pi's tighter maxChars (24,000), 22,500 + 5,000 exceeds 24,000 so browser is searched while email stays listed.
    expect(planToolMenu(servers, { limit: 120, contextWindow: 128_000, maxChars: 24_000 })).toEqual({ listed: [10, 0, 5], searched: true });
    // Pinned server from an earlier turn stays listed ahead of a newly higher-ranked server so the prefix never churns.
    const competing = [server("crm", 30), server("mail", 20)];
    expect(planToolMenu(competing, { limit: 40, rank: ["crm", "mail"], pinned: ["mail"] }).listed).toEqual([0, 20]);
  });
});
