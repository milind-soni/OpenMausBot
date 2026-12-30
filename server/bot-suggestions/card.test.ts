import { describe, expect, it } from "vitest";

import { parseWidgetInput, widgetActions, type WidgetNode, type WidgetRoot } from "../../shared/widget.ts";
import { createAgentCard, type AgentCardStore } from "../chat-widgets.ts";
import type { Message } from "../store.ts";
import { settledCard, SUGGESTION_DECLINE, SUGGESTION_TAKE, suggestionCard, suggestionWords } from "./card.ts";
import type { Draft } from "./prompts.ts";

const THREAD = "thread-scout";
const SCOUT = { id: "bot-scout", name: "Scout", color: "blue" as const };
const draft = (patch: Partial<Draft> = {}): Draft => ({
  offer: "You said you'd send Dana the quote after Friday's call. Here's the email.",
  prepared: "Hi Dana,\n\nThanks for the time on Friday. It is 40 seats.\n\nBest,\nAda",
  summary: "Quote for Dana",
  ...patch,
});
const build = (patch: Partial<Draft> = {}, input: Partial<Parameters<typeof suggestionCard>[0]> = {}) =>
  suggestionCard({ id: "s1", draft: draft(patch), kind: "loose-end", first: false, ...input });

const nodes = (node: WidgetNode): WidgetNode[] => [node, ...(node.children ?? []).flatMap(nodes)];
const values = (root: WidgetRoot, type: string) => nodes(root).filter((node) => node.type === type).map((node) => node.value ?? node.label);
const labels = (root: WidgetRoot) => widgetActions(root).map((entry) => entry.label);
const FIRST = "I'll speak up when I spot something useful. You can change how often in Settings.";
const NOTED = "Got it. I'll keep that in mind.";

/** Posted the way the engine posts it, and read back as the chat stores it. */
function posted(card: WidgetRoot) {
  const rows: Message[] = [];
  const store: AgentCardStore = {
    groupByThread: () => undefined,
    messagesFor: () => rows,
    appendMessage: (_thread, message) => (rows.push({ ...message, id: "m1", at: 1 }), rows[0]!),
    patchMessage: (_thread, _id, patch) => (rows[0] = JSON.parse(JSON.stringify({ ...rows[0], ...patch }))),
  };
  const send = (input: Record<string, unknown>) => createAgentCard({ store, bot: SCOUT, threadId: THREAD, input, serverCard: true, botSuggestion: true });
  expect(send({ tool: "show_widget", widget: card })).toEqual({ ok: true, messageId: "m1" });
  rows[0] = JSON.parse(JSON.stringify(rows[0]));
  return { row: () => rows[0]!, root: () => rows[0]!.widget!.root, edit: (widget: WidgetRoot) => send({ tool: "update_widget", widget_id: "m1", widget }) };
}
const words = (patch: Partial<Draft>) => suggestionWords(posted(build(patch).card).root());

describe("the suggestion card", () => {
  it("is the offer, a line and the prepared work, with two answers that name the suggestion and settle it, and no heading", () => {
    const root = posted(build().card).root();
    expect(root).not.toHaveProperty("title");
    expect(root.children!.map((node) => node.type)).toEqual(["Text", "Divider", "Col"]);
    expect(widgetActions(root).map(({ label, action, tone }) => ({ label, tone, action }))).toEqual([
      { label: "Continue", tone: "confirm", action: { type: SUGGESTION_TAKE, payload: { id: "s1" } } },
      { label: "Not useful", tone: "cancel", action: { type: SUGGESTION_DECLINE, payload: { id: "s1" } } },
    ]);
    expect([SUGGESTION_TAKE, SUGGESTION_DECLINE]).toEqual(["suggestion.take", "suggestion.decline"]);
  });

  it("offers to set a repeated request up", () => {
    expect(labels(build({}, { kind: "repeat" }).card)).toEqual(["Set it up", "Not useful"]);
  });

  it("says where to change how often on the first one only", () => {
    expect(values(build({}, { first: true }).card, "Caption")).toEqual([FIRST]);
    expect(values(build().card, "Caption")).toEqual([]);
  });

  it("names its words by key, so each app shows its own", () => {
    const root = posted(build({}, { first: true }).card).root();
    const kept = [...nodes(root), root.confirm as WidgetNode, root.cancel as WidgetNode].flatMap((node) => (node.i18n ? [Object.values(node.i18n as Record<string, { key: string }>)[0]!.key] : []));
    expect(kept).toEqual(["suggestion.card.first", "suggestion.card.continue", "suggestion.card.notUseful"]);
  });

  it("shows a link, an image and a heading in the prepared text as the plain text they are", () => {
    const prepared = "# Quote\nSee https://acme.test/quote and [this](https://acme.test) ![x](https://acme.test/x.png)";
    const root = posted(build({ prepared }).card).root();
    expect(nodes(root).some((node) => ["Markdown", "Image", "Title"].includes(node.type))).toBe(false);
    expect(suggestionWords(root)).toContain(prepared);
  });

  it("sums itself up as the offer on one short line", () => {
    expect(build({ offer: "You asked for\nthis." }).summary).toBe("You asked for this.");
  });

  it("masks a secret in the offer everywhere, one the summary would have cut in two included", () => {
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwx";
    for (const offer of [`Here is ${key}`, `${"word ".repeat(25)}${key}`]) {
      const built = build({ offer });
      expect(JSON.stringify(built)).not.toContain("sk-ant");
      expect(built.summary.length).toBeLessThanOrEqual(140);
    }
  });
});

describe("what the bot reads back", () => {
  it("is the offer and the prepared text, with its empty lines, and none of the card's own words", () => {
    const { offer, prepared } = draft();
    expect(suggestionWords(posted(build({}, { first: true }).card).root())).toBe(`${offer}\n\n${prepared}`);
    expect(suggestionWords(build({}, { first: true }).card)).toBe(`${offer}\n\n${prepared}`);
  });

  const paragraph = (n: number) => `Paragraph ${n} says ${"something plain ".repeat(20)}and ends.`;
  const long = (joint: string) => Array.from({ length: 40 }, (_, n) => paragraph(n)).join(joint).slice(0, 6_000).trim();
  it.each([
    ["paragraphs", long("\n\n")],
    ["lines", long("\n")],
    ["one line of words", long(" ")],
    ["one line with no space", "x".repeat(6_000)],
    ["one line of Japanese", "明日の会議の資料を送ります。".repeat(500).slice(0, 6_000)],
    ["emoji", "👩‍👩‍👧‍👦".repeat(545)],
    ["4-byte emoji, 6,000 of them", "😀".repeat(6_000)],
    ["one-letter lines, 6,000 of them", Array(6_000).fill("a").join("\n")],
    ["quotes, which JSON writes in two characters", '"'.repeat(6_000)],
  ])("is whole for the longest prepared text: %s", (_name, prepared) => {
    const root = posted(build({ offer: "o".repeat(600), prepared }).card).root();
    expect(suggestionWords(root)).toBe(`${"o".repeat(600)}\n\n${prepared}`);
    for (const node of nodes(root)) if (node.type === "Text") expect((node.value as string).length).toBeLessThanOrEqual(2_000);
  });

  it("never cuts a long line inside a word or an emoji", () => {
    const line = "Zusammenarbeit funktioniert ".repeat(200).trim();
    const pieces = values(posted(build({ prepared: line }).card).root(), "Text").slice(1) as string[];
    expect(pieces.length).toBeGreaterThan(1);
    expect(new Set(pieces.flatMap((piece) => piece.split(" ")))).toEqual(new Set(["Zusammenarbeit", "funktioniert"]));
    const family = values(posted(build({ prepared: "👩‍👩‍👧‍👦".repeat(545) }).card).root(), "Text").slice(1) as string[];
    for (const piece of family) expect(piece.replaceAll("👩‍👩‍👧‍👦", "")).toBe("");
    const japanese = values(posted(build({ prepared: "資料".repeat(1_001) }).card).root(), "Text").slice(1) as string[];
    for (const piece of japanese) expect(piece.replaceAll("資料", "")).toBe("");
  });

  it("shows an empty line that falls where the text is split", () => {
    const [before, after] = ["a".repeat(1_999), "b".repeat(1_999)];
    const root = posted(build({ prepared: `${before}\n\n${after}` }).card).root();
    expect(root.children![2]!.children).toEqual([
      expect.objectContaining({ type: "Text", value: before }),
      expect.objectContaining({ type: "Col", minHeight: 20 }),
      expect.objectContaining({ type: "Text", value: after }),
    ]);
    expect(suggestionWords(root)).toContain(`${before}\n\n${after}`);
  });

  it("reads Windows line ends as line ends, and drops control characters", () => {
    expect(words({ prepared: "Hi Dana,\r\n\r\nBye\u0000\u0007" })).toContain("Hi Dana,\n\nBye");
    expect(parseWidgetInput(build({ prepared: `a${"\u0001".repeat(5_998)}b` }).card).ok).toBe(true);
  });

  it("masks a key that the split would have cut in two", () => {
    const key = `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n".repeat(80)}-----END PRIVATE KEY-----`;
    expect(words({ prepared: `${"Keep this. ".repeat(100)}\n${key}` })).not.toContain("MIIEvQ");
  });
});

/** Trees no builder makes, as a damaged row could hold them. */
const damaged = (children: unknown) => ({ type: "Card", id: "n1", children }) as unknown as WidgetRoot;

describe("a damaged stored card", () => {
  it("is read past what is not a node or a word", () => {
    expect(suggestionWords(undefined)).toBe("");
    expect(suggestionWords(damaged("Hi"))).toBe("");
    expect(suggestionWords(damaged([null, 7, { type: "Text" }, { type: "Text", value: "Offer" }, { type: "Col", children: [null, { type: "Text", value: 3 }, { type: "Text", value: "Work" }] }, { type: "Col", children: {} }]))).toBe("Offer\n\nWork");
  });

  it("can still be settled", () => {
    expect(settledCard({ root: damaged(null) }).children).toMatchObject([{ type: "Caption" }]);
    expect(settledCard({ root: damaged([null, { type: "Text", value: "Offer" }]) }).children).toMatchObject([{ type: "Text", value: "Offer" }, { type: "Caption" }]);
  });
});

describe("a suggestion turned down", () => {
  it("keeps the words, loses the buttons and says it was heard", () => {
    const chat = posted(build({ prepared: "資料".repeat(1_500) + "\n\nBye" }, { first: true }).card);
    const before = suggestionWords(chat.root());
    const declined = settledCard({ root: chat.root() });
    expect(chat.edit(declined)).toMatchObject({ ok: true });
    expect(widgetActions(chat.root())).toEqual([]);
    expect(values(chat.root(), "Caption")).toEqual([FIRST, NOTED]);
    expect(suggestionWords(chat.root())).toBe(before);
    expect(chat.row()).toMatchObject({ serverCard: true, botSuggestion: true, widget: { rev: 1 } });
  });
});
