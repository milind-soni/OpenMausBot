import { describe, expect, it } from "vitest";
import { inMentionSections, type MentionChoice } from "@/components/MentionMenu";
import { appMentionChoices, appsField, taggedApps } from "./app-mentions";
import { mentionChoicesForQuery, mentionRanges, mentionRowDescription } from "./mentions";
import { parseAppMentions } from "../../shared/app-mentions";

const card = (label: string) => ({ logo: null, domain: null, label });
const app = (slug: string, label: string, scope: "read" | "write" | null = "write") => ({ slug, label, scope, card: card(label) });
const reach = { composioMcp: true, emailMcp: true };
const connected = [app("gmail", "Gmail"), app("googlecalendar", "Google Calendar"), app("slack", "Slack", null), app("email", "邮件")];

describe("connected apps in the @ list", () => {
  it("offers the apps this bot may use, and none it may not", () => {
    expect(appMentionChoices(connected, reach, [])).toEqual([
      { id: "app:gmail", name: "Gmail", app: { slug: "gmail", card: { ...card("Gmail"), slug: "gmail" } } },
      { id: "app:googlecalendar", name: "Google Calendar", app: { slug: "googlecalendar", card: { ...card("Google Calendar"), slug: "googlecalendar" } } },
      { id: "app:email", name: "邮件", app: { slug: "email", card: { ...card("邮件"), slug: "email" } } },
    ]);
  });

  it("offers only the apps the bot's engine can reach", () => {
    expect(appMentionChoices(connected, { composioMcp: true }, []).map((one) => one.name)).toEqual(["Gmail", "Google Calendar"]);
    expect(appMentionChoices(connected, { emailMcp: true }, []).map((one) => one.name)).toEqual(["邮件"]);
    expect(appMentionChoices(connected, undefined, [])).toEqual([]);
  });

  it("leaves a name a bot or teammate has to them", () => {
    expect(appMentionChoices(connected, reach, [{ name: "gmail " }]).map((one) => one.name)).toEqual(["Google Calendar", "邮件"]);
  });

  it("draws apps after bots and before groups, matched like any other name", () => {
    const pool: MentionChoice[] = [
      { id: "__everyone__", name: "everyone" },
      ...appMentionChoices(connected, reach, []),
      { id: "b1", name: "Gary", bot: { id: "b1" } as MentionChoice["bot"] },
    ];
    expect(inMentionSections(mentionChoicesForQuery(pool, "g")).map((one) => one.id)).toEqual(["b1", "app:gmail", "app:googlecalendar"]);
    expect(inMentionSections(mentionChoicesForQuery(pool, "cal")).map((one) => one.id)).toEqual(["app:googlecalendar"]);
    expect(inMentionSections(mentionChoicesForQuery(pool, "邮")).map((one) => one.id)).toEqual(["app:email"]);
  });

  it("describes an app row", () => {
    expect(mentionRowDescription({ kind: "app" })).toBe("Use this app for this message");
  });

  it("highlights a tagged app like any other mention", () => {
    const text = "@Google Calendar what is next, then ask @Gmail";
    expect(mentionRanges(text, appMentionChoices(connected, reach, [])).map(({ start, end }) => text.slice(start, end))).toEqual(["@Google Calendar", "@Gmail"]);
  });
});

describe("the apps a line tags", () => {
  const choices = appMentionChoices(connected, reach, []);

  it("reads each tagged app once, in the order the line names them, in any case", () => {
    expect(taggedApps("@google calendar first, then @GMAIL and @Gmail again", choices)).toEqual(["googlecalendar", "gmail"]);
    expect(taggedApps("（@邮件）里找发票", choices)).toEqual(["email"]);
  });

  it("does not read a name inside a longer word, an address or another name", () => {
    expect(taggedApps("@Gmailbox and me@Gmail", choices)).toEqual([]);
    expect(taggedApps("@Gmail Helper, look", choices, [{ name: "Gmail Helper" }])).toEqual([]);
    expect(taggedApps("@Gmail, look", choices, [{ name: "Gmail Helper" }])).toEqual(["gmail"]);
  });

  it("reads nothing once the app is no longer listed", () => {
    expect(taggedApps("@Gmail find it", [])).toEqual([]);
  });

  it("gives a send an apps field only when the line tags one", () => {
    expect(appsField("@Gmail find it", choices)).toEqual({ apps: ["gmail"] });
    expect(appsField("find it", choices)).toEqual({});
  });
});

describe("the app slugs a send carries", () => {
  it("keeps a short list of slugs and drops repeats", () => {
    expect(parseAppMentions(undefined)).toBeUndefined();
    expect(parseAppMentions(["gmail", "google_drive", "gmail"])).toEqual(["gmail", "google_drive"]);
  });

  it.each([["gmail"], [["Gmail"]], [["two words"]], [[""]], [["a", "b", "c", "d", "e", "f"]], [[42]]])("refuses %j", (value) => {
    expect(parseAppMentions(value)).toBeNull();
  });
});
