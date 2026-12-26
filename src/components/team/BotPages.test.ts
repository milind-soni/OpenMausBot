import { describe, expect, it } from "vitest";

import { PAGE_IDS } from "../bot-panel/page-registry";
import { BOT_SECTIONS } from "../bot-settings/sections";
import { botReach, homeRows, mayOpen, moreRows, pageForLink, trailTo, type BotPage, type BotReach } from "./BotPages";

const ADMIN: BotReach = { level: "edit", admin: true }, EDITOR: BotReach = { level: "edit", admin: false };
const CHAT: BotReach = { level: "chat", admin: false }, VIEW: BotReach = { level: "view", admin: false };
const NOTHING = { checks: false, connect: false }, EVERYTHING = { checks: true, connect: true };

describe("what a person may do with a bot", () => {
  it("asks for nothing an admin alone may read until it is known that they are one", () => {
    expect(botReach({ yourAccess: "edit" }, null)).toEqual(EDITOR);
    expect(botReach({ yourAccess: "edit" }, true)).toEqual(ADMIN);
    expect(botReach({}, true).level).toBe("view");
  });
});

describe("the rows of the column", () => {
  it("are everything for an admin, in groups, with More last", () => {
    expect(homeRows(ADMIN)).toEqual([["instructions", "memory", "model"], ["apps", "automations", "computer", "files"], ["approvals", "conversations"], ["more"]]);
    expect(moreRows(ADMIN, NOTHING)).toEqual(["skills", "voice", "vault"]);
  });

  it("leave out what only an admin may change for a member who may edit", () => {
    expect(homeRows(EDITOR)).toEqual([["instructions", "memory", "model"], ["automations", "files"], ["conversations"], ["more"]]);
    expect(moreRows(EDITOR, NOTHING)).toEqual(["voice", "vault"]);
  });

  it("are a few for someone who may only chat, and only what the bot made and said for someone who may only look", () => {
    expect(homeRows(CHAT)).toEqual([["memory", "model", "files", "conversations"]]);
    expect(homeRows(VIEW)).toEqual([["files", "conversations"]]);
    expect(moreRows(CHAT, EVERYTHING)).toEqual([]);
  });

  it("show checking its work and being reached from outside once the bot does either", () => {
    expect(moreRows(ADMIN, EVERYTHING)).toEqual(["skills", "voice", "vault", "checks", "connect"]);
    expect(moreRows(ADMIN, { checks: true, connect: false })).toEqual(["skills", "voice", "vault", "checks"]);
    expect(moreRows(EDITOR, EVERYTHING)).toEqual(["voice", "vault", "connect"]);
  });

  it("keep an admin who may only chat with a bot to what a chat allows", () => {
    expect(homeRows({ level: "chat", admin: true })).toEqual(homeRows(CHAT));
  });
});

describe("a link into the settings", () => {
  it.each<[string, BotPage | null]>([
    ["overview", null], ["identity", null], ["history", null], ["usage", null], ["visibility", null], ["channels", null],
    ["soul", "instructions"], ["model", "model"], ["memory", "memory"], ["skills", "skills"], ["routines", "automations"],
    ["access", "computer"], ["permissions", "approvals"], ["voice", "voice"], ["slack", "more"], ["vault", "vault"], ["library", "files"],
  ])("to %s lands on %s", (section, page) => {
    expect(BOT_SECTIONS.map((each) => each.id)).toContain(section);
    expect(pageForLink(section as never, null, ADMIN)).toBe(page);
  });

  it("covers every section there is", () => {
    expect(BOT_SECTIONS).toHaveLength(17);
  });

  it.each<[string, BotPage | null]>([
    ["settings", "more"], ["apps", "apps"], ["mcp", "apps"], ["routines", "automations"], ["threads", "conversations"], ["memory", "memory"], ["skills", "skills"],
    ["folder", "files"], ["where", "computer"], ["browser", "computer"], ["visibility", null], ["vault", "vault"],
  ])("to the page %s lands on %s", (page, lands) => {
    expect(PAGE_IDS).toContain(page);
    expect(pageForLink("access", { section: "access", page: page as never, nonce: 1 }, ADMIN)).toBe(lands);
  });

  it("follows a named card, and ignores a link meant for another section", () => {
    expect(pageForLink("overview", { section: "overview", anchor: "conversations", nonce: 1 }, ADMIN)).toBe("conversations");
    expect(pageForLink("overview", { section: "memory", page: "memory", nonce: 1 }, ADMIN)).toBeNull();
  });

  it("opens the column itself where the page is not this person's to open", () => {
    for (const { id } of BOT_SECTIONS) for (const reach of [EDITOR, CHAT, VIEW]) {
      const page = pageForLink(id, null, reach);
      if (page) expect(mayOpen(page, reach), `${id} ${reach.level}`).toBe(true);
    }
    expect(pageForLink("permissions", null, EDITOR)).toBeNull();
    expect(pageForLink("memory", null, CHAT)).toBe("memory");
    expect(pageForLink("soul", null, CHAT)).toBeNull();
  });

  it("goes back through More for the pages behind it", () => {
    expect(trailTo(null)).toEqual([]);
    expect(trailTo("memory")).toEqual(["memory"]);
    expect(trailTo("vault")).toEqual(["more", "vault"]);
  });
});
