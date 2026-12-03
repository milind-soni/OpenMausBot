import { describe, expect, it } from "vitest";
import { departmentChoices, mentionChoicesForQuery, mentionClassName, mentionQueryAt, mentionRanges, mentionRowDescription, teamDepartmentChoices } from "./mentions";

describe("ranking what the @ list offers", () => {
  it("puts a name that starts with the query before one that only contains it", () => {
    const pool = [{ name: "Sales" }, { name: "Legal" }, { name: "Leo Okafor" }, { name: "Ana Leclerc" }];
    expect(mentionChoicesForQuery(pool, "Le").map((one) => one.name)).toEqual(["Legal", "Leo Okafor", "Ana Leclerc", "Sales"]);
    expect(mentionChoicesForQuery(pool, "Leo")[0]?.name).toBe("Leo Okafor");
  });

  it("counts a department's bots, not its people", () => {
    const bots = [{ name: "Quoter", section: "Sales" }, { name: "Closer", section: "Sales" }, { name: "Scout", section: "Sales" }, { name: "Gone", section: "Sales", hidden: true }];
    expect(teamDepartmentChoices(bots, { Sales: [{}, {}] })).toEqual([{ id: "team:Sales", name: "Sales", team: { count: 3 } }]);
  });
});

const peers = [{ name: "Atlas" }, { name: "New Bot" }, { name: "New Bot 2" }, { name: "調査担当" }, { name: "Hidden", hidden: true }];
const matches = (text: string, everyone = false) => mentionRanges(text, peers, everyone).map(({ start, end }) => text.slice(start, end));

describe("mention query at the caret", () => {
  it.each(["（", "【", "“", "「", "《", "(", "**"])("opens after the shared opening boundary %s", (opening) => {
    const text = `请${opening}@调`;
    expect(mentionQueryAt(text, text.length)).toEqual({ start: text.indexOf("@"), query: "调" });
  });

  it("keeps start, whitespace, multiword names and text after the caret", () => {
    expect(mentionQueryAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQueryAt("ask @New Bot later", 12)).toEqual({ start: 4, query: "New Bot" });
    expect(mentionQueryAt("请\n@調査", 5)).toEqual({ start: 2, query: "調査" });
  });

  it.each(["me@调", "https://host/@调", "`@调`", "请）@调"])("keeps non-boundaries out of suggestions: %s", (text) => {
    expect(mentionQueryAt(text, text.indexOf("@") + 2)).toBeNull();
  });

  it.each(["`（@调`", "```\n【@调\n```", "    （@调"])("leaves the shared opening boundary inside code alone: %s", (text) => {
    expect(mentionQueryAt(text, text.indexOf("@") + 2)).toBeNull();
  });

  it("retains the query length and newline limits", () => {
    expect(mentionQueryAt(`@${"调".repeat(24)}`, 25)).toEqual({ start: 0, query: "调".repeat(24) });
    expect(mentionQueryAt(`@${"调".repeat(25)}`, 26)).toBeNull();
    expect(mentionQueryAt("@调\n后", 4)).toBeNull();
  });
});

describe("mention display ranges", () => {
  it("keeps original casing, duplicate occurrences and longest names", () => {
    expect(matches("@ATLAS, ask @New Bot 2 and @Atlas.")).toEqual(["@ATLAS", "@New Bot 2", "@Atlas"]);
  });
  it("supports multiline Unicode text without changing original offsets", () => {
    expect(matches("İ 😀 message\n@調査担当 確認して\n@Atlas")).toEqual(["@調査担当", "@Atlas"]);
  });
  it("ignores emails, unknown/hidden bots, partial names and longer words", () => {
    expect(matches("mail me@Atlas.test @Ghost @Hidden @Atl @Atlas2 @New Bottle https://host/@Atlas")).toEqual([]);
  });
  it("accepts Markdown and opening punctuation boundaries", () => {
    expect(matches("**@Atlas** (@New Bot 2) 【@調査担当】")).toEqual(["@Atlas", "@New Bot 2", "@調査担当"]);
    expect(matches("user@Atlas /@Atlas")).toEqual([]);
  });
  it("lists a room's departments only when it has more than one", () => {
    const maya = { name: "Maya", section: "Research" };
    const theo = { name: "Theo", section: "Research" };
    const solo = { name: "Solo" };
    expect(departmentChoices([maya, theo])).toEqual([]);
    expect(departmentChoices([maya, theo, solo])).toEqual([
      { id: "team:Research", name: "Research", team: { count: 2 } },
      { id: "team:General", name: "General", team: { count: 1 } },
    ]);
  });
  it("only decorates everyone in channels and rejects longer words", () => {
    expect(matches("@everyone @Everyone! @everyone_else @everyone2", true)).toEqual(["@everyone", "@Everyone"]);
    expect(matches("@everyone")).toEqual([]);
  });
  it("decorates @all in channels like @everyone", () => {
    expect(matches("@all @All! @allow @all_else", true)).toEqual(["@all", "@All"]);
    expect(matches("@all")).toEqual([]);
  });
  it("rejects Unicode letters, numbers, combining marks and underscores after names", () => {
    expect(matches("@調査担当者 @everyone調査 @Atlasé @Atlas２ @Atlas𐐀 @Atlas𝟙 @Atlas\u0301 @Atlas_else", true)).toEqual([]);
    expect(matches("@everyoneé @everyone２ @everyone𐐀 @everyone𝟙 @everyone\u0301", true)).toEqual([]);
    expect(matches("@調査担当、 @Atlas! @everyone。 @Atlas😀", true)).toEqual(["@調査担当", "@Atlas", "@everyone", "@Atlas"]);
    const text = "@調査担当者 @everyone調査";
    expect(mentionRanges(text, [{ name: "調査担当" }, { name: "調査担当者" }, { name: "everyone調査" }], true))
      .toEqual([{ start: 0, end: 6 }, { start: 7, end: 18 }]);
  });
  it("does not interpret names as regular expressions or HTML", () => {
    const text = "@A+B and @<img>";
    expect(mentionRanges(text, [{ name: "A+B" }, { name: "<img>" }])).toEqual([{ start: 0, end: 4 }, { start: 9, end: 15 }]);
  });
});

describe("the @devs tag in display ranges", () => {
  it("is drawn like a tag, in any chat, unless a bot has that name", () => {
    expect(matches("@devs the page froze, @Devs! but not ops@devs.test or @devsite")).toEqual(["@devs", "@Devs"]);
    expect(mentionRanges("@devs hi", [{ name: "Devs", color: "blue" }]).map((range) => range.color)).toEqual(["#377FE6"]);
  });
});

describe("the person's tag in display ranges", () => {
  const person = { profileName: "Sam" };
  const ranges = (text: string, roster = peers, everyone = false) => mentionRanges(text, roster, everyone, person)
    .map(({ start, end, you }) => [text.slice(start, end), you ?? false]);

  it("marks @you and the profile name as the person's, beside bot tags", () => {
    expect(ranges("@Atlas asks @you and @SAM; mail sam@you.com")).toEqual([
      ["@Atlas", false], ["@you", true], ["@SAM", true],
    ]);
  });
  it("is off unless a caller asks for it, as in the composer", () => {
    expect(matches("@you @Sam")).toEqual([]);
  });
  it("keeps a tie with a bot of the same name, as the server reads it; a longer bot name wins", () => {
    expect(ranges("@you @Sam", [{ name: "You" }, { name: "Sam" }])).toEqual([["@you", true], ["@Sam", true]]);
    expect(ranges("@you", [{ name: "You", hidden: true }])).toEqual([["@you", true]]);
    expect(ranges("@Sam Bot", [{ name: "Sam Bot" }])).toEqual([["@Sam Bot", false]]);
  });
  it("leaves @everyone as it was", () => {
    expect(ranges("@everyone then @you", peers, true)).toEqual([["@everyone", false], ["@you", true]]);
  });
});

describe("a teammate's tag in display ranges", () => {
  const roster = [...peers, { name: "Bob Stone", person: true as const }, { name: "Bob", person: true as const }];
  it("marks a teammate as a person, never in a bot's colour, and the viewer's own name stays theirs", () => {
    const text = "@Atlas and @Bob Stone, then @Bob, then @Sam";
    expect(mentionRanges(text, roster, false, { profileName: "Sam" }).map(({ start, end, person, you }) => [text.slice(start, end), person ?? false, you ?? false]))
      .toEqual([["@Atlas", false, false], ["@Bob Stone", true, false], ["@Bob", true, false], ["@Sam", false, true]]);
    expect(mentionClassName({ person: true })).toBe("mention-highlight mention-person");
  });
  it("gives a teammate a tie with a bot of the same name, whichever comes first in the list", () => {
    const text = "@Bob, please";
    for (const list of [[{ name: "Bob" }, { name: "Bob", person: true as const }], [{ name: "Bob", person: true as const }, { name: "Bob" }]]) {
      expect(mentionRanges(text, list).map(({ person }) => person ?? false)).toEqual([true]);
    }
  });
  it("keeps a teammate's longer name whole when it starts with @all", () => {
    const list = [...peers, { name: "All Hands", person: true as const }];
    const tags = (text: string) => mentionRanges(text, list, true).map(({ start, end, person }) => [text.slice(start, end), person ?? false]);
    expect(tags("@All Hands please")).toEqual([["@All Hands", true]]);
    expect(tags("@all please")).toEqual([["@all", false]]);
  });
  it("keeps the viewer's own longer name whole when it starts with @all", () => {
    const tags = (text: string) => mentionRanges(text, peers, true, { profileName: "All Hands" }).map(({ start, end, you }) => [text.slice(start, end), you ?? false]);
    expect(tags("@All Hands please")).toEqual([["@All Hands", true]]);
    expect(tags("@all please")).toEqual([["@all", false]]);
  });
  it("does not let a teammate's name take the viewer's own tag away", () => {
    expect(mentionRanges("@Sam", [{ name: "Sam", person: true }], false, { profileName: "Sam" })).toEqual([{ start: 0, end: 4, you: true }]);
  });
});

describe("mention picker choices", () => {
  const choices = ["everyone", "One", "Two", "Three", "Four", "Five", "Six"]
    .map((name, index) => ({ id: String(index), name }));

  it("keeps every room member instead of truncating after everyone plus five bots", () => {
    expect(mentionChoicesForQuery(choices, "")).toEqual(choices);
  });

  it("filters before display and closes after a completed exact tag", () => {
    expect(mentionChoicesForQuery(choices, "si").map((choice) => choice.name)).toEqual(["Six"]);
    expect(mentionChoicesForQuery(choices, "Six ")).toEqual([]);
  });

  it("filters by name only, so a title never opens a row the insert would not match", () => {
    const titled = [{ name: "Atlas", title: "Research lead" }];
    expect(mentionChoicesForQuery(titled, "research")).toEqual([]);
    expect(mentionChoicesForQuery(titled, "atl")).toEqual(titled);
  });
});

describe("mention row description", () => {
  it("uses a bot title and omits a blank one", () => {
    expect(mentionRowDescription({ kind: "bot", title: "  Research lead  " })).toBe("Research lead");
    expect(mentionRowDescription({ kind: "bot", title: "  " })).toBe("");
  });

  it("counts the bots @everyone reaches", () => {
    expect(mentionRowDescription({ kind: "everyone", count: 1 })).toBe("1 bot in this chat");
    expect(mentionRowDescription({ kind: "everyone", count: 6 })).toBe("6 bots in this chat");
  });
});
