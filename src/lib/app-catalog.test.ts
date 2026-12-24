import { describe, expect, it } from "vitest";
import { CATEGORY_SECTION_SIZE, catalogCategory, catalogSections, inCategory, listedConnection, rankCategories, withConnectedCards } from "./app-catalog";

const card = (slug: string, ...categories: string[]) => ({ slug, categories });

describe("rankCategories", () => {
  it("ranks by how many apps carry a category, ties by name, and folds the rest under More", () => {
    const cards = [card("a", "Productivity", "Files"), card("b", "Productivity"), card("c", "Design"), card("d", "Communication", "Communication"), card("e"), { slug: "f" }];
    expect(rankCategories(cards, 2)).toEqual({ inline: ["Productivity", "Communication"], more: ["Design", "Files"] });
    expect(rankCategories([])).toEqual({ inline: [], more: [] });
  });

  it("keeps a category OpenMausBot's own app lives in among the inline ones, taking the last place", () => {
    const cards = [card("a", "Productivity"), card("b", "Productivity"), card("c", "Design"), card("d", "Design"), card("e", "Files"), card("postiz", "Social")];
    expect(rankCategories(cards, 2, ["Social"])).toEqual({ inline: ["Design", "Social"], more: ["Productivity", "Files"] });
    expect(rankCategories(cards, 3, ["Social"]).inline).toEqual(["Design", "Productivity", "Social"]);
    expect(rankCategories(cards, 4, ["Social"]).inline).toEqual(["Design", "Productivity", "Files", "Social"]);
    expect(rankCategories(cards, 2, ["Missing"])).toEqual(rankCategories(cards, 2));
  });
});

describe("inCategory", () => {
  it("lets everything through without a category", () => {
    expect(inCategory({ slug: "x" }, null)).toBe(true);
    expect(inCategory(card("x", "Design"), "Design")).toBe(true);
    expect(inCategory({ slug: "x" }, "Design")).toBe(false);
  });
});

describe("catalogSections", () => {
  const cards = [
    card("slack", "Communication"),
    card("gmail", "Communication"),
    ...Array.from({ length: 6 }, (_, index) => card(`p${index}`, "Productivity")),
    card("figma", "Design"),
  ];
  const connected = (slug: string) => slug === "slack";

  it("leads with connected apps, previews categories with what is left, then the whole catalog", () => {
    const sections = catalogSections(cards, connected, ["Productivity", "Communication", "Design", "Files"]);
    expect(sections.map((section) => section.kind === "category" ? section.category : section.kind)).toEqual(["connected", "Productivity", "Communication", "Design", "all"]);
    expect(sections[0]!.cards.map((entry) => entry.slug)).toEqual(["slack"]);
    const productivity = sections[1]!;
    expect(productivity.cards).toHaveLength(CATEGORY_SECTION_SIZE);
    expect(productivity.kind === "category" && productivity.more).toBe(true);
    expect(sections[2]!.cards.map((entry) => entry.slug)).toEqual(["gmail"]);
    expect(sections.at(-1)!.cards.some((entry) => entry.slug === "slack")).toBe(false);
  });

  it("keeps the catalog section even when empty, and skips empty ones", () => {
    expect(catalogSections([], connected, ["Design"])).toEqual([{ kind: "all", cards: [] }]);
  });
});

describe("the connected apps the Apps screen counts and shows", () => {
  const active = (id: string) => ({ id, status: "ACTIVE" });
  const card = (slug: string) => ({ slug, categories: [] as string[] });
  const shown = (cards: Array<{ slug: string }>, status: Record<string, { connected?: boolean; accounts?: Array<{ id: string; status: string }> }>) => {
    const all = withConnectedCards(cards.map((one) => card(one.slug)), status, card);
    const tiles = catalogSections(all, (slug) => listedConnection(status[slug]), []).find((section) => section.kind === "connected")?.cards ?? [];
    const activeApps = Object.values(status).filter((state) => (state.accounts ?? []).some((account) => account.status === "ACTIVE")).length;
    return { count: activeApps, tiles: tiles.map((one) => one.slug).sort() };
  };

  it("gives a tile to a connected app the catalog doesn't list, so the count and the tiles agree", () => {
    const status = Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`app${n}`, { connected: true, accounts: [active(`ca_${n}`)] }]));
    const catalog = Array.from({ length: 27 }, (_, n) => card(`app${n}`));
    const { count, tiles } = shown(catalog, status);
    expect(count).toBe(30);
    expect(tiles).toHaveLength(30);
    expect(tiles).toEqual(expect.arrayContaining(["app27", "app28", "app29"]));
  });

  it("shows an app with several accounts as one tile carrying every account, counted once", () => {
    const status = {
      gmail: { connected: true, accounts: [active("ca_1"), active("ca_2")] },
      slack: { connected: true, accounts: [active("ca_3"), active("ca_4")] },
      github: { connected: true, accounts: [active("ca_5")] },
    };
    expect(shown([card("gmail"), card("slack"), card("github")], status)).toEqual({ count: 3, tiles: ["github", "gmail", "slack"] });
  });

  it("shows a connection that needs attention as its own tile, outside the count of connected apps, and leaves out an app with none", () => {
    const status = {
      notion: { connected: false, accounts: [{ id: "ca_9", status: "EXPIRED" }] },
      linear: { connected: false, accounts: [] },
      gmail: { connected: true, accounts: [active("ca_1")] },
    };
    expect(shown([card("gmail")], status)).toEqual({ count: 1, tiles: ["gmail", "notion"] });
  });
});

describe("catalogCategory", () => {
  it("finds the catalog's own name for a category by its first word, or keeps the word", () => {
    expect(catalogCategory([card("a", "Marketing"), card("b", "marketing automation")], "marketing")).toBe("Marketing");
    expect(catalogCategory([card("a", "marketing automation"), card("b", "Productivity")], "marketing")).toBe("marketing automation");
    expect(catalogCategory([card("a", "Marketplace"), card("b", "Productivity")], "marketing")).toBe("marketing");
    expect(catalogCategory([], "marketing")).toBe("marketing");
  });
});
