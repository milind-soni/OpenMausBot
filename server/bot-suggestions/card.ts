import { WIDGET_LIMITS, type WidgetNode, type WidgetRoot } from "../../shared/widget.ts";
import { caption, root, text, words, type BuiltCard } from "../host/brief-cards.ts";
import { oneLine } from "../host/text-clip.ts";
import { redactSecretsInText } from "../redact.ts";
import { serverLine, type ServerLineKey } from "../server-lines.ts";
import type { Draft } from "./prompts.ts";
import type { SuggestionKind } from "./types.ts";

export const SUGGESTION_TAKE = "suggestion.take";
export const SUGGESTION_DECLINE = "suggestion.decline";

const SUMMARY_MAX = 140;
const LINE_HEIGHT = 20;

const segments = (granularity: "word" | "grapheme") => {
  const segmenter = new Intl.Segmenter(undefined, { granularity });
  return (value: string): string[] => Array.from(segmenter.segment(value), (part) => part.segment);
};
/** Where a text too long for one node is cut, coarsest first, and what stood at the cut. Each cut is one Col deeper, so a
 * stored card can be joined again exactly. */
const CUTS: ReadonlyArray<{ units(value: string): string[]; joint: string }> = [
  { units: (value) => value.split("\n"), joint: "\n" },
  { units: (value) => value.split(/\s/), joint: " " },
  { units: segments("word"), joint: "" },
  { units: segments("grapheme"), joint: "" },
];

/** A text of any length as nodes, its lines and empty lines kept. */
export function column(value: string, depth = 0): Record<string, unknown> {
  const { units, joint } = CUTS[depth]!;
  const parts: string[] = [];
  for (const unit of units(value)) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + joint.length + unit.length <= WIDGET_LIMITS.text) parts[parts.length - 1] = last + joint + unit;
    else parts.push(unit);
  }
  const children: Record<string, unknown>[] = [];
  let emptyLine = false;
  for (const part of parts) {
    // A node's text is stored trimmed, so an empty line at a cut is a node of its own: a Col, since the phone app gives a Spacer no height.
    if (depth === 0 && children.length && /^\s*(?:\n|$)/.test(part)) emptyLine = true;
    if (!part.trim()) continue;
    if (emptyLine) children.push({ type: "Col", minHeight: LINE_HEIGHT, children: [] });
    children.push(part.length <= WIDGET_LIMITS.text || depth === CUTS.length - 1 ? text(part) : column(part, depth + 1));
    emptyLine = /\n\s*$/.test(part);
  }
  return { type: "Col", gap: 0, children };
}

export function suggestionCard(input: { id: string; draft: Draft; kind: SuggestionKind; first: boolean; language?: string }): BuiltCard {
  const { draft, language } = input;
  // As the card's own two answers, unlike buttons in a row, these settle it.
  const answer = (key: ServerLineKey, type: string) => ({ label: serverLine(language, key), action: { type, payload: { id: input.id } }, i18n: { label: words(key) } });
  const take = input.kind === "repeat" ? "suggestion.card.setUp" : "suggestion.card.continue";
  // Masked before they are cut: half a key no longer looks like one.
  const offer = redactSecretsInText(draft.offer);
  const prepared = redactSecretsInText(draft.prepared.replace(/[^\P{Cc}\n\t]/gu, "")).trim();
  return {
    card: {
      ...root("", undefined, [
        text(offer),
        { type: "Divider" },
        column(prepared),
        ...(input.first ? [caption(serverLine(language, "suggestion.card.first"), words("suggestion.card.first"))] : []),
      ]),
      confirm: answer(take, SUGGESTION_TAKE),
      cancel: answer("suggestion.card.notUseful", SUGGESTION_DECLINE),
    },
    summary: oneLine(offer, SUMMARY_MAX),
  };
}

/** A stored row may be damaged, and a throw here would fail every later turn of its chat. */
const childrenOf = (node: WidgetNode | undefined): WidgetNode[] =>
  (Array.isArray(node?.children) ? node.children : []).filter((child) => child && typeof child === "object" && (child.type !== "Text" || typeof child.value === "string"));

/** The card after "Not useful": no answers left, and a word that it was heard. */
export function settledCard({ root: { confirm: _confirm, cancel: _cancel, ...kept }, language }: { root: WidgetRoot; language?: string }): WidgetRoot {
  const noted = caption(serverLine(language, "suggestion.card.noted"), words("suggestion.card.noted")) as WidgetNode;
  return { ...kept, children: [...childrenOf(kept), noted] };
}

const joined = (node: WidgetNode, depth = 0): string =>
  node.type === "Text" ? String(node.value) : childrenOf(node).map((child) => joined(child, depth + 1)).join(CUTS[depth]?.joint ?? "");

/** The texts as they were written, without the card's own small lines and buttons. For a suggestion: the offer and the prepared text. */
export function cardWords(root: WidgetRoot | undefined): string {
  return childrenOf(root).filter((node) => node.type === "Text" || node.type === "Col").map((node) => joined(node)).filter(Boolean).join("\n\n");
}
export { cardWords as suggestionWords };
