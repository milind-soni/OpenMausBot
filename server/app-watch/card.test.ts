import { describe, expect, it } from "vitest";

import { parseWidgetInput, widgetToText, type WidgetNode, type WidgetRoot } from "../../shared/widget.ts";
import "../server-line-packs.ts";
import { plainCard, quietCard, roundupCard, settledCard, watchCard, watchWords } from "./card.ts";
import { REPLY_MAX, TEXT_MAX, TITLE_MAX } from "./check.ts";

/** As a chat stores it. */
function stored(card: WidgetRoot): WidgetRoot {
  const parsed = parseWidgetInput(card);
  if (!parsed.ok) throw new Error(parsed.error);
  return JSON.parse(JSON.stringify(parsed.value));
}
const nodes = (node: WidgetNode): WidgetNode[] => [node, ...(node.children ?? []).flatMap(nodes)];
const captions = (root: WidgetRoot) => nodes(root).filter((node) => node.type === "Caption").map((node) => node.value);
const REPLY = "Hi Dana,\n\nFriday works.\n\nOm";

describe("the card about something watched", () => {
  it("is what happened, then the prepared answer with where it goes", () => {
    const { card, summary } = watchCard({ title: "Dana can start Monday", text: "She asks for the address.", reply: REPLY, from: "om@x.com", to: ["dana@x.com", "bo@x.com"] });
    const root = stored(card);
    expect(summary).toBe("Dana can start Monday");
    expect(root.title).toBe("Dana can start Monday");
    expect(captions(root)).toEqual(["The answer I prepared", "From: om@x.com", "To: dana@x.com, bo@x.com"]);
    expect(watchWords(root)).toBe(`Dana can start Monday\n\nShe asks for the address.\n\n${REPLY}`);
  });

  it("has nothing about an answer when none was prepared, and no buttons yet", () => {
    const root = stored(watchCard({ title: "Invoice due Friday", text: "It is $240." }).card);
    expect(captions(root)).toEqual([]);
    expect(nodes(root).map((node) => node.type)).toEqual(["Card", "Col", "Text"]);
    expect(root).not.toHaveProperty("confirm");
  });

  it("takes the longest message the bot may write, in any script", () => {
    for (const letter of ["\"", "語", "😀"]) {
      const fill = (max: number) => letter.repeat(Math.floor(max / letter.length));
      const root = stored(watchCard({ title: fill(TITLE_MAX), text: fill(TEXT_MAX), reply: fill(REPLY_MAX) }).card);
      expect(watchWords(root)).toBe([TITLE_MAX, TEXT_MAX, REPLY_MAX].map(fill).join("\n\n"));
      stored(quietCard({ rows: Array.from({ length: 5 }, () => ({ who: fill(120), title: fill(120), text: fill(1_000) })) }).card);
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
    expect(summary).toBe("New in Gmail: 14");
    expect(watchWords(stored(card))).toBe(["New in Gmail: 14", ...lines].join("\n\n"));
    expect(captions(stored(card))).toEqual(["and 4 more"]);
  });

  it("says when it was a busy day, and when they need the person now", () => {
    const { card, summary } = roundupCard({ app: "Gmail", lines: lines.slice(0, 4), count: 4, busy: true, urgent: true });
    expect(summary).toBe("Needs you now in Gmail: 4");
    expect(captions(stored(card))).toEqual(["It was a busy day, so I didn't look closely at each of these."]);
  });
});

describe("the card about what went quiet", () => {
  it("names who has not answered, with the prepared text where there is one", () => {
    const { card, summary } = quietCard({ rows: [{ who: "dana@x.com", title: "Offer", text: "Hi Dana, any news?" }, { who: "bo@x.com", title: "" }] });
    expect(summary).toBe("No answer yet from dana@x.com and 1 more");
    expect(watchWords(stored(card))).toBe([summary, "dana@x.com: Offer", "Hi Dana, any news?", "bo@x.com"].join("\n\n"));
    expect(quietCard({ rows: [{ who: "dana@x.com", title: "Offer" }] }).summary).toBe("No answer yet from dana@x.com");
  });
});

describe("a settled card", () => {
  it("keeps its words, loses its answers and says how it ended", () => {
    const root = stored({ ...watchCard({ title: "Dana wrote", text: "Yes" }).card, confirm: { label: "Send", action: { type: "watch.send" } } } as WidgetRoot);
    for (const [how, said] of [["sent", "Sent"], ["alreadyAnswered", "You already answered this."], ["noted", "Got it. I'll keep that in mind."]] as const) {
      const settled = stored(settledCard({ root, how }));
      expect(settled).not.toHaveProperty("confirm");
      expect(captions(settled)).toEqual([said]);
      expect(watchWords(settled)).toBe(watchWords(root));
    }
    expect(widgetToText(stored(settledCard({ root, how: "sent", language: "de" })))).toContain("Gesendet");
  });
});
