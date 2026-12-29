import { describe, expect, it } from "vitest";

import { parseWidgetInput, widgetActions, widgetToText, type WidgetNode, type WidgetRoot } from "../../shared/widget.ts";
import "../server-line-packs.ts";
import { cardNow, isOver, overCard, plainCard, roundupCard, sendFromCard, watchWords } from "./card.ts";
import { REPLY_MAX, TEXT_MAX, TITLE_MAX } from "./check.ts";
import type { Card, CardRow } from "./types.ts";

/** As a chat stores it. */
function stored(card: WidgetRoot): WidgetRoot {
  const parsed = parseWidgetInput(card);
  if (!parsed.ok) throw new Error(parsed.error);
  return JSON.parse(JSON.stringify(parsed.value));
}
const nodes = (node: WidgetNode): WidgetNode[] => [node, ...(node.children ?? []).flatMap(nodes)];
const captions = (root: WidgetRoot) => nodes(root).filter((node) => node.type === "Caption").map((node) => node.value);
const REPLY = "Hi Dana,\n\nFriday works.\n\nOm";
const QUOTED = "The last email in this conversation goes along below your answer.";
const OUT = { from: "om@x.com", to: ["dana@x.com", "bo@x.com"], cc: [] };
const row = (more: Partial<CardRow> = {}): CardRow => ({ threadId: "t", app: "gmail", accountId: "ca_1", itemId: "m1", subjectId: "s1", at: 1, who: "Dana", title: "Offer", from: "Dana <dana@x.com>", about: "Offer", body: "", ...more });
const news = (rowMore: Partial<CardRow> = {}, more: Partial<Card> = {}): Card => ({ id: "c1", botId: "b", threadId: "t", postedAt: 1, title: "Dana can start Monday", text: "She asks for the address.", rows: [row(rowMore)], ...more });
const quiet = (...rows: Partial<CardRow>[]): Card => ({ id: "c1", botId: "b", threadId: "t", postedAt: 1, rows: rows.map((one) => row({ itemId: undefined, ...one })) });
const labels = (card: Card) => widgetActions(stored(cardNow(card).card)).map((one) => one.label);

describe("the card about something watched", () => {
  it("is what happened, then the prepared answer with where it goes, then what the person can do", () => {
    const { card, summary } = cardNow(news({ reply: REPLY, out: OUT }));
    const root = stored(card);
    expect([summary, root.title]).toEqual(["Dana can start Monday", "Dana can start Monday"]);
    expect(captions(root)).toEqual(["The answer I prepared", "From: om@x.com", "To: dana@x.com, bo@x.com", QUOTED]);
    expect(watchWords(root)).toBe(`Dana can start Monday\n\nShe asks for the address.\n\n${REPLY}`);
    expect(widgetActions(root).map(({ label, action }) => [label, action.type])).toEqual([["Send", "watch.send"], ["Change it", "watch.edit"], ["Not now", "watch.later"], ["Not useful", "watch.notUseful"]]);
  });

  it("names who gets a copy, and where the other side asked for answers", () => {
    expect(captions(stored(cardNow(news({ reply: REPLY, out: { ...OUT, cc: ["li@x.com"], replyTo: "offers@x.com" } })).card)).slice(3)).toEqual(["Cc: li@x.com", "They asked for answers at offers@x.com.", QUOTED]);
  });

  it("shows every address of a long list whole, also where words are filled in by the reader's own app", () => {
    const to = Array.from({ length: 50 }, (_, i) => `somebody.number.${i}@example.com`);
    const root = stored(cardNow(news({ reply: REPLY, out: { ...OUT, to } })).card);
    const line = nodes(root).find((node) => String(node.value).startsWith("To: "))!;
    expect(line.value).toBe(`To: ${to.join(", ")}`);
    expect(line).not.toHaveProperty("i18n");
  });

  it("without the people it would go to there is no Send, and without an answer nothing about one, nor anything to do later", () => {
    expect(labels(news({ reply: REPLY }))).toEqual(["Change it", "Not now", "Not useful"]);
    expect(labels(news())).toEqual(["Not useful"]);
    expect(captions(stored(cardNow(news()).card))).toEqual([]);
  });

  it("has no button while a Send is under way, and says how it ended in words its bot reads again", () => {
    const sending = stored(cardNow(news({ reply: REPLY, out: OUT, claim: "calling" })).card);
    expect([widgetActions(sending), captions(sending).at(-1)]).toEqual([[], "Sending…"]);
    const sent = news({ reply: REPLY, out: OUT, done: true, note: { key: "watch.card.sent" } });
    expect([labels(sent), isOver(sent), watchWords(stored(cardNow(sent).card)).endsWith(`${REPLY}\n\nSent`)]).toEqual([[], true, true]);
    expect(widgetToText(stored(cardNow({ ...sent, language: "de" }).card))).toContain("Gesendet");
  });

  it("says what did not go out, or may have, as the app says what went wrong, and anything else quietly", () => {
    const tone = (key: string) => nodes(stored(cardNow(news({ reply: REPLY, out: OUT, done: true, note: { key, params: { app: "Gmail", bot: "Scout" } } as CardRow["note"] })).card)).find((node) => (node.i18n as { value?: { key: string } } | undefined)?.value?.key === key)!.color;
    for (const key of ["refused", "emailUnknown", "unchecked", "changed", "notAllowed", "newer"]) expect(tone(`watch.card.${key}`), key).toBe("danger");
    for (const key of ["sent", "alreadyAnswered", "leftAlone"]) expect(tone(`watch.card.${key}`), key).toBe("secondary");
  });

  it("takes the longest message the bot may write, in any script", () => {
    for (const letter of ["\"", "語", "😀"]) {
      const fill = (max: number) => letter.repeat(Math.floor(max / letter.length));
      const root = stored(cardNow(news({ reply: fill(REPLY_MAX), out: OUT }, { title: fill(TITLE_MAX), text: fill(TEXT_MAX) })).card);
      expect(watchWords(root)).toBe([TITLE_MAX, TEXT_MAX, REPLY_MAX].map(fill).join("\n\n"));
      stored(cardNow(quiet(...Array.from({ length: 5 }, () => ({ who: fill(120), title: fill(120), reply: fill(1_000), out: { ...OUT, to: Array.from({ length: 40 }, (_, i) => `somebody.number.${i}@example.com`) } })))).card);
    }
  });

  it("a plain line is the message and its alert, worded for the reader", () => {
    const { card, summary } = plainCard({ key: "watch.card.emailAnsweredTitled", params: { who: "Dana", title: "Offer" } });
    expect(summary).toBe("Dana answered your email: Offer");
    expect(watchWords(stored(card))).toBe(summary);
    expect(JSON.stringify(stored(card))).toContain('"key":"watch.card.emailAnsweredTitled"');
    expect(plainCard({ key: "watch.card.emailNew", params: { who: "Dana" }, language: "de" }).summary).toBe("Neue E-Mail von Dana");
  });
});

describe("the roundup card", () => {
  const lines = Array.from({ length: 10 }, (_, i) => `Dana: item ${i}`);

  it("is one line for each, and how many more there are", () => {
    const { card, summary } = roundupCard({ app: "Gmail", lines, count: 14 });
    expect(summary).toBe("New in your Gmail");
    expect(watchWords(stored(card))).toBe(["New in your Gmail", ...lines].join("\n\n"));
    expect(captions(stored(card))).toEqual(["and 4 more"]);
  });

  it("says when it was a busy day, and when they need the person now", () => {
    const { card, summary } = roundupCard({ app: "Gmail", lines: lines.slice(0, 4), count: 4, busy: true, urgent: true });
    expect(summary).toBe("In your Gmail, this can't wait until morning");
    expect(captions(stored(card))).toEqual(["It was a busy day, so I didn't look closely at each of these."]);
  });
});

describe("the card about what went quiet", () => {
  it("names who has not answered, with the prepared text where there is one", () => {
    const { card, summary } = cardNow(quiet({ who: "dana@x.com", reply: "Hi Dana, any news?" }, { who: "bo@x.com", title: "" }));
    expect(summary).toBe("No answer yet from dana@x.com and others");
    expect(watchWords(stored(card))).toBe([summary, "dana@x.com: Offer", "Hi Dana, any news?", "bo@x.com"].join("\n\n"));
    expect(cardNow(quiet({ who: "dana@x.com" })).summary).toBe("No answer yet from dana@x.com");
  });

  it("alone has the buttons of any message", () => {
    expect(labels(quiet({ reply: "Any news?", out: OUT }))).toEqual(["Send", "Change it", "Not now", "Not useful"]);
  });

  it("with several gives each its own Send, never two alike nor one that mentions somebody", () => {
    const card = quiet({ who: "Dana", reply: "a", out: OUT }, { who: "Dana", reply: "b", out: OUT }, { who: "@devs", reply: "c", out: OUT }, { who: "Bo", reply: "d" });
    expect(labels(card)).toEqual(["Send to Dana 1", "Send to Dana 2", "Send to devs", "Not now"]);
    expect(widgetActions(stored(cardNow(card).card)).map(({ action }) => action.payload)).toEqual([{ card: "c1", row: 0 }, { card: "c1", row: 1 }, { card: "c1", row: 2 }, { card: "c1", row: 0 }]);
    expect(isOver(card)).toBe(false);
    // Not now is for all of them, so it stands apart from the last one's Send.
    expect(stored(cardNow(card).card).children!.slice(-2).map((node) => node.type)).toEqual(["Divider", "Row"]);
  });

  it("with several, of which none can be sent, has nothing to press", () => {
    const card = quiet({ reply: "a" }, { who: "Bo" });
    expect([labels(card), isOver(card)]).toEqual([[], true]);
  });
});

describe("the question which address to send from", () => {
  const HOME = { app: "gmail", accountId: "ca_home", name: "me@home.com" };
  it("gives way to the address once it is chosen, and stays above what is left to choose", () => {
    const chosen = { key: "watch.card.sendFromChosen", params: { account: "me@home.com" } } as const, says = (...args: Parameters<typeof sendFromCard>) => watchWords(stored(sendFromCard(...args).card));
    expect(says([], chosen)).toBe("I send from me@home.com in this chat.");
    expect(says([HOME], chosen)).toBe("Which address should I send from?\n\nI send from me@home.com in this chat.");
    expect(says([HOME], undefined)).toBe("Which address should I send from?");
  });
});

describe("a card this server knows no more about", () => {
  it("keeps its words, loses its buttons and says that nothing goes out from it", () => {
    const root = stored(cardNow(news({ reply: REPLY, out: OUT })).card), over = stored(overCard(root));
    expect([widgetActions(over), captions(over).at(-1), watchWords(over)]).toEqual([[], "This can't be sent from here any more.", watchWords(root)]);
  });
});
