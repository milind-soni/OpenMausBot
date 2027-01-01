// A flat MCP elicitation schema (the spec's string, number, integer, boolean, enum, titled oneOf/anyOf and
// multi-select array fields) as the fields a question card collects, and a card's answer read back into the
// schema's own types.
// Titled choice disambiguation and array multi-select parsing adapted from pingdotgg/t3code@6764796ffcc
// packages/provider-acp/src/server/elicitationForm.ts, MIT License, Copyright (c) 2026 T3 Tools Inc.
// (full text in third_party/t3-code/LICENSE); modified: plain TypeScript with OpenMausBot AskQuestion and limits.
import {
  MAX_QUESTIONS,
  QUESTION_DISMISS_MESSAGE,
  questionAnswersByQuestion,
  type AskQuestion,
  type AskQuestionOption,
} from "../../shared/ask-question.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { RequestOutcome } from "../contracts.ts";
import type { CodexAsk } from "./codex-questions.ts";

/** Anything that names a credential stays declined: an elicitation is not a field to type a secret into. */
export const SECRET_FIELD = /token|secret|password|passwd|passphrase|credential|api[-_]?key|private[-_]?key|access[-_]?key/i;
export const UNSAFE_FIELD = new Set(["__proto__", "constructor", "prototype"]);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export function isSecretElicitationField(name: string, field: Record<string, unknown>): boolean {
  return SECRET_FIELD.test(name) || field.writeOnly === true || SECRET_FIELD.test(text(field.format));
}

/** One schema field and the question that collects it. */
export interface ElicitationField {
  name: string;
  kind: "string" | "number" | "integer" | "boolean" | "array";
  /** The values a string or array field accepts, when it is a plain enum. */
  choices?: readonly string[];
  /** Maps a displayed option label to its schema value. */
  choiceValues?: ReadonlyMap<string, string>;
  /** The JSON Schema bounds the answer must stay inside before it is sent as accepted. */
  limits?: ElicitationLimits;
  /** Required array with minItems 0 emits [] when omitted alongside another answered field. */
  emptyWhenOmitted?: boolean;
  ask: AskQuestion;
}

export interface ElicitationLimits {
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
}

export interface ChoiceEntry {
  readonly const: string;
  readonly title?: string;
  readonly description?: string;
}

const MAX_PATTERN_LENGTH = 200;
const MAX_PATTERN_REPEAT = 200;
const MAX_PATTERN_BRANCHES = 256;
const MAX_PATTERN_BRANCHES_WITH_UNBOUNDED = 16;
const MAX_PATTERN_UNBOUNDED = 6;
const MAX_PATTERN_NFA_STATES = 512;
const MAX_MULTI_SELECT_STATES = 1024;
export const MAX_ELICITATION_OPTIONS = 256;
export const MAX_ELICITATION_OPTION_LENGTH = 4_096;
export const MAX_ELICITATION_TOTAL_OPTION_CHARS = 65_536;

const CHOICE_ENTRY_KEYS = new Set([
  "const",
  "type",
  "title",
  "description",
  "$comment",
  "examples",
  "deprecated",
  "readOnly",
  "minLength",
  "maxLength",
  "pattern",
]);

const ARRAY_ITEMS_KEYS = new Set([
  "type",
  "title",
  "description",
  "$comment",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "enum",
  "oneOf",
  "anyOf",
  "minLength",
  "maxLength",
  "pattern",
]);

const ARRAY_FIELD_KEYS = new Set([
  "type",
  "title",
  "description",
  "$comment",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
]);

type PatternToken =
  | { kind: "anchor"; src: string; min: number; max: number; lazy: boolean }
  | { kind: "atom"; src: string; min: number; max: number; lazy: boolean }
  | { kind: "literal"; char: string; src: string; min: number; max: number; lazy: boolean };

const CONTROL_ESCAPES: Record<string, string> = {
  t: "\t",
  n: "\n",
  r: "\r",
  f: "\f",
  v: "\v",
};

type ParsedRegexEscape =
  | { kind: "anchor"; src: string; len: number }
  | { kind: "atom"; src: string; len: number }
  | { kind: "literal"; char: string; src: string; len: number };

function parseRegexEscape(pattern: string, index: number, inCharClass: boolean): ParsedRegexEscape | null {
  if (index + 1 >= pattern.length) return null;
  const next = pattern[index + 1]!;
  if (next === "b") {
    return inCharClass
      ? { kind: "literal", char: "\b", src: "\\b", len: 2 }
      : { kind: "anchor", src: "\\b", len: 2 };
  }
  if (next === "B") return inCharClass ? null : { kind: "anchor", src: "\\B", len: 2 };
  if (next === "d" || next === "D" || next === "w" || next === "W" || next === "s" || next === "S") {
    return { kind: "atom", src: `\\${next}`, len: 2 };
  }
  if (Object.hasOwn(CONTROL_ESCAPES, next)) {
    return { kind: "literal", char: CONTROL_ESCAPES[next]!, src: `\\${next}`, len: 2 };
  }
  if (next === "0") {
    const after = pattern[index + 2];
    if (after !== undefined && after >= "0" && after <= "9") return null;
    return { kind: "literal", char: "\0", src: "\\0", len: 2 };
  }
  if (next === "x") {
    if (index + 3 >= pattern.length) return null;
    const hex = pattern.slice(index + 2, index + 4);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
    return { kind: "literal", char: String.fromCharCode(parseInt(hex, 16)), src: pattern.slice(index, index + 4), len: 4 };
  }
  if (next === "u") {
    if (index + 5 >= pattern.length) return null;
    const hex = pattern.slice(index + 2, index + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    return { kind: "literal", char: String.fromCharCode(parseInt(hex, 16)), src: pattern.slice(index, index + 6), len: 6 };
  }
  const code = next.charCodeAt(0);
  if (code >= 0x20 && code <= 0x7e && !/[A-Za-z0-9]/.test(next)) {
    return { kind: "literal", char: next, src: `\\${next}`, len: 2 };
  }
  return null;
}

type NfaState =
  | { kind: "anchor"; anchor: "^" | "$" | "\\b" | "\\B" }
  | { kind: "char"; match: (ch: string) => boolean; optional: boolean; loop: boolean };

const isWordCode = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

function anchorMatches(anchor: "^" | "$" | "\\b" | "\\B", value: string, pos: number): boolean {
  if (anchor === "^") return pos === 0;
  if (anchor === "$") return pos === value.length;
  const prevWord = pos > 0 && isWordCode(value.charCodeAt(pos - 1));
  const nextWord = pos < value.length && isWordCode(value.charCodeAt(pos));
  return anchor === "\\b" ? prevWord !== nextWord : prevWord === nextWord;
}

function testCompiledPattern(states: readonly NfaState[], value: string): boolean {
  const accept = states.length;
  const anchoredStart = states[0]?.kind === "anchor" && states[0].anchor === "^";
  let curr = new Uint8Array(accept + 1);
  let next = new Uint8Array(accept + 1);

  for (let pos = 0; pos <= value.length; pos += 1) {
    if (pos === 0 || !anchoredStart) curr[0] = 1;
    let anyActive = false;
    for (let s = 0; s < accept; s += 1) {
      if (!curr[s]) continue;
      anyActive = true;
      const st = states[s]!;
      if (st.kind === "anchor") {
        if (anchorMatches(st.anchor, value, pos)) curr[s + 1] = 1;
      } else if (st.optional) {
        curr[s + 1] = 1;
      }
    }
    if (curr[accept]) return true;
    if (pos === value.length) return false;
    if (!anyActive && anchoredStart) return false;

    next.fill(0);
    const ch = value[pos]!;
    for (let s = 0; s < accept; s += 1) {
      if (!curr[s]) continue;
      const st = states[s]!;
      if (st.kind === "char" && st.match(ch)) {
        next[st.loop ? s : s + 1] = 1;
      }
    }
    const swap = curr;
    curr = next;
    next = swap;
  }
  return false;
}

/** Parses and compiles a safe flat pattern into a bounded linear-time NFA; returns null for unsafe or unsupported syntax. */
function compileSafePattern(pattern: string): readonly NfaState[] | null {
  if (pattern.length > MAX_PATTERN_LENGTH) return null;
  const tokens: PatternToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "(" || ch === ")" || ch === "|") return null;
    let token: PatternToken;
    if (ch === "^" || ch === "$") {
      token = { kind: "anchor", src: ch, min: 1, max: 1, lazy: false };
      i += 1;
    } else if (ch === "\\") {
      const escaped = parseRegexEscape(pattern, i, false);
      if (!escaped) return null;
      token = escaped.kind === "literal"
        ? { kind: "literal", char: escaped.char, src: escaped.src, min: 1, max: 1, lazy: false }
        : { kind: escaped.kind, src: escaped.src, min: 1, max: 1, lazy: false };
      i += escaped.len;
    } else if (ch === "[") {
      // ECMAScript closes [] and [^] at the first unescaped ], never treating leading ] as a literal.
      let j = i + 1;
      if (j < pattern.length && pattern[j] === "^") j += 1;
      while (j < pattern.length && pattern[j] !== "]") {
        if (pattern[j] === "\\") {
          const escaped = parseRegexEscape(pattern, j, true);
          if (!escaped) return null;
          j += escaped.len;
        } else {
          j += 1;
        }
      }
      if (j >= pattern.length) return null;
      token = { kind: "atom", src: pattern.slice(i, j + 1), min: 1, max: 1, lazy: false };
      i = j + 1;
    } else if (ch === ".") {
      token = { kind: "atom", src: ".", min: 1, max: 1, lazy: false };
      i += 1;
    } else if (ch === "*" || ch === "+" || ch === "?" || (ch === "{" && /^\{\d+(,\d*)?\}/.test(pattern.slice(i)))) {
      return null;
    } else {
      token = { kind: "literal", char: ch, src: ch, min: 1, max: 1, lazy: false };
      i += 1;
    }

    if (token.kind !== "anchor" && i < pattern.length) {
      const q = pattern[i]!;
      let quantified = false;
      if (q === "*") {
        token.min = 0;
        token.max = Infinity;
        quantified = true;
        i += 1;
      } else if (q === "+") {
        token.min = 1;
        token.max = Infinity;
        quantified = true;
        i += 1;
      } else if (q === "?") {
        token.min = 0;
        token.max = 1;
        quantified = true;
        i += 1;
      } else if (q === "{") {
        const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
        if (match) {
          const min = Number(match[1]);
          const max = match[2] === undefined ? min : match[3] === "" ? Infinity : Number(match[3]);
          if (min > MAX_PATTERN_REPEAT || (Number.isFinite(max) && (max < min || max > MAX_PATTERN_REPEAT))) {
            return null;
          }
          token.min = min;
          token.max = max;
          quantified = true;
          i += match[0].length;
        }
      }
      if (quantified && i < pattern.length && pattern[i] === "?") {
        token.lazy = true;
        i += 1;
      }
    }
    tokens.push(token);
  }

  const anchoredStart = tokens[0]?.kind === "anchor" && tokens[0].src === "^";
  let nonBarrierUnbounded = 0;
  let totalUnbounded = 0;
  let branchProduct = 1;
  let sawMandatorySinceUnbounded = true;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!;
    if (token.max === Infinity) {
      if (!sawMandatorySinceUnbounded) return null;
      totalUnbounded += 1;
      if (totalUnbounded > MAX_PATTERN_UNBOUNDED) return null;
      const next = tokens[idx + 1];
      const endTerminated =
        !token.lazy &&
        next?.kind === "anchor" &&
        next.src === "$" &&
        idx + 1 === tokens.length - 1 &&
        (nonBarrierUnbounded === 0 || anchoredStart);
      let barrierTerminated = false;
      if (!token.lazy && next?.kind === "literal" && next.min >= 1) {
        try {
          barrierTerminated = !new RegExp(`^(?:${token.src})$`).test(next.char);
        } catch {
          return null;
        }
      }
      if (!endTerminated && !barrierTerminated) {
        nonBarrierUnbounded += 1;
        if (nonBarrierUnbounded > 1) return null;
      }
      sawMandatorySinceUnbounded = false;
    } else {
      if (token.kind !== "anchor" && token.min >= 1) {
        sawMandatorySinceUnbounded = true;
      }
      if (token.max > token.min) {
        branchProduct *= token.max - token.min + 1;
        if (branchProduct > MAX_PATTERN_BRANCHES) return null;
      }
    }
  }
  if (nonBarrierUnbounded !== 0 && branchProduct > MAX_PATTERN_BRANCHES_WITH_UNBOUNDED) return null;

  try {
    new RegExp(pattern);
  } catch {
    return null;
  }

  const states: NfaState[] = [];
  for (const token of tokens) {
    if (token.kind === "anchor") {
      if (states.length + 1 > MAX_PATTERN_NFA_STATES) return null;
      states.push({ kind: "anchor", anchor: token.src as "^" | "$" | "\\b" | "\\B" });
      continue;
    }
    const optionalCount = Number.isFinite(token.max) ? token.max - token.min : 0;
    const hasLoop = token.max === Infinity;
    if (states.length + token.min + optionalCount + (hasLoop ? 1 : 0) > MAX_PATTERN_NFA_STATES) return null;
    let match: (ch: string) => boolean;
    if (token.kind === "literal") {
      const target = token.char;
      match = (ch) => ch === target;
    } else if (token.src === ".") {
      match = (ch) => ch !== "\n" && ch !== "\r" && ch !== "\u2028" && ch !== "\u2029";
    } else {
      let atomRe: RegExp;
      try {
        atomRe = new RegExp(`^(?:${token.src})$`);
      } catch {
        return null;
      }
      match = (ch) => atomRe.test(ch);
    }
    for (let k = 0; k < token.min; k += 1) {
      states.push({ kind: "char", match, optional: false, loop: false });
    }
    for (let k = 0; k < optionalCount; k += 1) {
      states.push({ kind: "char", match, optional: true, loop: false });
    }
    if (hasLoop) {
      states.push({ kind: "char", match, optional: true, loop: true });
    }
  }
  return states;
}

interface CommaPrefixTrieNode {
  children: Map<string, CommaPrefixTrieNode>;
  terminal: boolean;
}

function buildCommaPrefixTrie(labels: readonly string[]): CommaPrefixTrieNode {
  const root: CommaPrefixTrieNode = { children: new Map(), terminal: false };
  for (const label of labels) {
    let node = root;
    let start = 0;
    while (true) {
      const idx = label.indexOf(", ", start);
      const segment = idx === -1 ? label.slice(start) : label.slice(start, idx);
      let next = node.children.get(segment);
      if (!next) {
        next = { children: new Map(), terminal: false };
        node.children.set(segment, next);
      }
      node = next;
      if (idx === -1) break;
      start = idx + 2;
    }
    node.terminal = true;
  }
  return root;
}

function hasCommaPrefixInTrie(label: string, root: CommaPrefixTrieNode): boolean {
  let idx = label.indexOf(", ");
  if (idx === -1) return false;
  let node: CommaPrefixTrieNode | undefined = root;
  let start = 0;
  while (idx !== -1) {
    node = node.children.get(label.slice(start, idx));
    if (!node) return false;
    if (node.terminal) return true;
    start = idx + 2;
    idx = label.indexOf(", ", start);
  }
  return false;
}

function hasCommaPrefixCollision(labels: readonly string[]): boolean {
  if (!labels.some((label) => label.includes(", "))) return false;
  const trie = buildCommaPrefixTrie(labels);
  return labels.some((label) => hasCommaPrefixInTrie(label, trie));
}

/** Ensures multi-select labels are prefix-free under `", "` joining while preserving each label's schema value. */
export function disambiguateMultiSelectChoices(
  entries: ReadonlyArray<{ label: string; value: string; description?: string }>,
): { options: AskQuestionOption[]; choiceValues: Map<string, string> } {
  const baseLabels = entries.map((entry) => entry.label);
  let resolvedLabels = baseLabels;
  if (baseLabels.some((label) => label.includes(", "))) {
    const baseTrie = buildCommaPrefixTrie(baseLabels);
    if (baseLabels.some((label) => hasCommaPrefixInTrie(label, baseTrie))) {
      const candidate = baseLabels.map((label) =>
        hasCommaPrefixInTrie(label, baseTrie) ? JSON.stringify(label) : label,
      );
      resolvedLabels = new Set(candidate).size === candidate.length && !hasCommaPrefixCollision(candidate)
        ? candidate
        : baseLabels.map((label) => JSON.stringify(label));
    }
  }
  const choiceValues = new Map<string, string>();
  const options: AskQuestionOption[] = entries.map((entry, index) => {
    const label = resolvedLabels[index]!;
    choiceValues.set(label, entry.value);
    return entry.description && entry.description !== label
      ? { label, description: entry.description }
      : { label };
  });
  return { options, choiceValues };
}

/**
 * Decodes a `", "`-joined multi-select answer in bounded time and memory, returning `{ labels: [], other: text }`
 * when overlapping labels admit multiple distinct readings or exceed the search budget.
 */
export function decodeMultiSelectAnswer(
  answer: string,
  labels: readonly string[],
): { labels: string[]; other?: string } {
  const trimmed = answer.trim();
  if (!trimmed) return { labels: [] };
  if (!hasCommaPrefixCollision(labels)) {
    const picked: string[] = [];
    const used = new Set<string>();
    let offset = 0;
    while (offset < trimmed.length) {
      const rest = trimmed.slice(offset);
      const match = labels.find((label) => label && !used.has(label) && (rest === label || rest.startsWith(`${label}, `)));
      if (!match) return { labels: picked, other: rest };
      used.add(match);
      picked.push(match);
      offset += match.length;
      if (offset < trimmed.length) offset += 2;
    }
    return { labels: picked };
  }

  const state: {
    whole: { mask: bigint; labels: string[] } | null;
    wholeAmbiguous: boolean;
    partial: { mask: bigint; other: string; labels: string[] } | null;
    partialAmbiguous: boolean;
    exhausted: boolean;
    states: number;
  } = {
    whole: null,
    wholeAmbiguous: false,
    partial: null,
    partialAmbiguous: false,
    exhausted: false,
    states: 0,
  };
  const visited = new Set<bigint>();

  const search = (offset: number, usedMask: bigint, picked: string[]): void => {
    if (state.wholeAmbiguous || state.exhausted) return;
    if (visited.has(usedMask)) return;
    state.states += 1;
    if (state.states > MAX_MULTI_SELECT_STATES) {
      state.exhausted = true;
      return;
    }
    visited.add(usedMask);

    const rest = trimmed.slice(offset);
    let matchedAny = false;
    for (let i = 0; i < labels.length; i += 1) {
      const label = labels[i]!;
      if (!label) continue;
      const bit = 1n << BigInt(i);
      if ((usedMask & bit) !== 0n) continue;
      if (rest === label) {
        matchedAny = true;
        const nextMask = usedMask | bit;
        if (!state.whole) state.whole = { mask: nextMask, labels: [...picked, label] };
        else if (state.whole.mask !== nextMask) {
          state.wholeAmbiguous = true;
          return;
        }
      } else if (rest.startsWith(`${label}, `)) {
        matchedAny = true;
        search(offset + label.length + 2, usedMask | bit, [...picked, label]);
        if (state.wholeAmbiguous || state.exhausted) return;
      }
    }
    if (!matchedAny) {
      if (!state.partial) state.partial = { mask: usedMask, other: rest, labels: picked };
      else if (state.partial.mask !== usedMask || state.partial.other !== rest) state.partialAmbiguous = true;
    }
  };

  search(0, 0n, []);
  if (state.wholeAmbiguous || state.exhausted) return { labels: [], other: trimmed };
  if (state.whole) return { labels: state.whole.labels };
  if (!state.partial || state.partialAmbiguous) return { labels: [], other: trimmed };
  return { labels: state.partial.labels, other: state.partial.other };
}

/** Validates one titled-choice `oneOf`/`anyOf` branch, rejecting unsupported keywords or `const` violating limits. */
export function parseChoiceEntry(value: unknown): ChoiceEntry | null {
  const record = plainRecord(value);
  if (!record || typeof record.const !== "string" || record.const.length > MAX_ELICITATION_OPTION_LENGTH) return null;
  if (record.type !== undefined && record.type !== "string") return null;
  if (record.title !== undefined && (typeof record.title !== "string" || record.title.length > MAX_ELICITATION_OPTION_LENGTH)) return null;
  if (
    record.description !== undefined &&
    (typeof record.description !== "string" || record.description.length > MAX_ELICITATION_OPTION_LENGTH)
  ) return null;
  if (!Object.keys(record).every((key) => CHOICE_ENTRY_KEYS.has(key))) return null;
  const limits = fieldLimits(record);
  if (!limits || !withinStringLimits(limits, record.const)) return null;
  return {
    const: record.const,
    ...(record.title !== undefined ? { title: record.title } : {}),
    ...(record.description !== undefined ? { description: record.description } : {}),
  };
}

/** Validates an array field's own keywords, rejecting unsupported constraints such as `contains` or `prefixItems`. */
export function validateArrayFieldSchema(field: Record<string, unknown>): boolean {
  if (!Object.keys(field).every((key) => ARRAY_FIELD_KEYS.has(key))) return false;
  if (field.writeOnly !== undefined && field.writeOnly !== false) return false;
  return field.uniqueItems === undefined || typeof field.uniqueItems === "boolean";
}

/** Validates an array field's `items` schema, rejecting unsupported keywords and returning its string limits. */
export function validateArrayItemsSchema(items: Record<string, unknown>): ElicitationLimits | null {
  if (!Object.keys(items).every((key) => ARRAY_ITEMS_KEYS.has(key))) return null;
  return fieldLimits(items);
}

/** A constraint the schema states but a card cannot enforce is not guessed around: the form is declined. */
export function fieldLimits(field: Record<string, unknown>): ElicitationLimits | null {
  const limits: ElicitationLimits = {};
  for (const key of ["minimum", "maximum"] as const) {
    const raw = field[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
    limits[key] = raw;
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    const raw = field[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return null;
    limits[key] = raw;
  }
  if (field.pattern !== undefined) {
    if (typeof field.pattern !== "string" || !compileSafePattern(field.pattern)) return null;
    limits.pattern = field.pattern;
  }
  return limits;
}

function plainEnumChoices(entries: unknown): string[] | null {
  if (!Array.isArray(entries) || !entries.length || entries.length > MAX_ELICITATION_OPTIONS) return null;
  const choices = entries.filter((value): value is string => typeof value === "string");
  if (choices.length !== entries.length) return null;
  let totalChars = 0;
  for (const choice of choices) {
    if (choice.length > MAX_ELICITATION_OPTION_LENGTH) return null;
    totalChars += choice.length;
    if (totalChars > MAX_ELICITATION_TOTAL_OPTION_CHARS) return null;
  }
  // The card hands back a trimmed label, so blank or colliding trimmed choices cannot be told apart.
  if (choices.some((choice) => !choice.trim())) return null;
  if (new Set(choices.map((choice) => choice.trim())).size !== choices.length) return null;
  return choices;
}

function titledChoiceOptions(
  entries: unknown,
  multiSelect = false,
  itemLimits?: ElicitationLimits,
): { options: AskQuestionOption[]; choiceValues: Map<string, string> } | null {
  if (!Array.isArray(entries) || !entries.length || entries.length > MAX_ELICITATION_OPTIONS) return null;
  const raw: Array<{ constValue: string; label: string; description?: string }> = [];
  const seenConst = new Set<string>();
  let totalChars = 0;
  for (const entry of entries) {
    const parsed = parseChoiceEntry(entry);
    if (!parsed) return null;
    totalChars += parsed.const.length + (parsed.title?.length ?? 0) + (parsed.description?.length ?? 0);
    if (totalChars > MAX_ELICITATION_TOTAL_OPTION_CHARS) return null;
    if (itemLimits && !withinStringLimits(itemLimits, parsed.const)) return null;
    if (seenConst.has(parsed.const)) return null;
    seenConst.add(parsed.const);
    const label = text(parsed.title) || text(parsed.const) || JSON.stringify(parsed.const);
    const description = text(parsed.description) || undefined;
    raw.push({ constValue: parsed.const, label, ...(description ? { description } : {}) });
  }
  const counts = new Map<string, number>();
  for (const item of raw) counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
  let resolved = raw.map((item) => {
    const label = counts.get(item.label) === 1 ? item.label : JSON.stringify(item.constValue);
    return { ...item, label };
  });
  if (new Set(resolved.map((item) => item.label)).size !== resolved.length) {
    resolved = raw.map((item) => ({ ...item, label: JSON.stringify(item.constValue) }));
  }
  if (new Set(resolved.map((item) => item.label)).size !== resolved.length) return null;
  if (resolved.some((item) => !item.label.trim())) return null;
  if (multiSelect) {
    return disambiguateMultiSelectChoices(
      resolved.map((item) => ({
        label: item.label,
        value: item.constValue,
        ...(item.description ? { description: item.description } : {}),
      })),
    );
  }
  const choiceValues = new Map<string, string>();
  const options: AskQuestionOption[] = [];
  for (const item of resolved) {
    choiceValues.set(item.label, item.constValue);
    options.push(
      item.description && item.description !== item.label
        ? { label: item.label, description: item.description }
        : { label: item.label },
    );
  }
  return { options, choiceValues };
}

function arrayItemsOptions(
  rawItems: unknown,
): { options: AskQuestionOption[]; choiceValues: Map<string, string> } | null {
  const items = plainRecord(rawItems);
  const itemLimits = items ? validateArrayItemsSchema(items) : null;
  if (!items || !itemLimits) return null;
  const hasEnum = items.enum !== undefined && items.enum !== null;
  const hasOneOf = items.oneOf !== undefined && items.oneOf !== null;
  const hasAnyOf = items.anyOf !== undefined && items.anyOf !== null;
  if (Number(hasEnum) + Number(hasOneOf) + Number(hasAnyOf) !== 1) return null;
  if (hasEnum) {
    if (items.type !== "string") return null;
    const choices = plainEnumChoices(items.enum);
    if (!choices || !choices.every((choice) => withinStringLimits(itemLimits, choice))) return null;
    return disambiguateMultiSelectChoices(choices.map((value) => ({ label: value.trim(), value })));
  }
  if (items.type !== undefined && items.type !== "string") return null;
  return titledChoiceOptions(hasAnyOf ? items.anyOf : items.oneOf, true, itemLimits);
}

/**
 * The flat schema as questions, or null when it is outside what a card can collect: nested shapes, types the spec
 * does not allow, a credential, too many fields, a required name with no property, two fields the card cannot tell
 * apart, or a constraint the card cannot enforce.
 */
export function elicitationForm(
  schema: unknown,
  options?: { maxFields?: number },
): ElicitationField[] | null {
  const requested = plainRecord(schema);
  if (!requested || (requested.type !== undefined && requested.type !== "object")) return null;
  const properties = plainRecord(requested.properties);
  if (!properties) return null;
  const entries = Object.entries(properties);
  const limit = options?.maxFields ?? MAX_QUESTIONS;
  if (!entries.length || entries.length > limit) return null;
  const required = new Set<string>();
  if (requested.required !== undefined) {
    if (!Array.isArray(requested.required)) return null;
    for (const name of requested.required) {
      if (typeof name !== "string" || !Object.hasOwn(properties, name)) return null;
      required.add(name);
    }
  }
  const fields: ElicitationField[] = [];
  for (const [name, raw] of entries) {
    if (!name.trim() || UNSAFE_FIELD.has(name)) return null;
    const field = plainRecord(raw);
    if (!field) return null;
    if (field.allOf || field.$ref || field.properties || field.const !== undefined) return null;
    // JSON Schema marks secrets two ways the name alone does not always show.
    if (isSecretElicitationField(name, field)) return null;
    const limits = fieldLimits(field);
    if (!limits) return null;
    const description = text(field.description);
    const header = text(field.title).slice(0, 120).trim();
    const labelName = entries.length === 1 && header && Array.isArray(field.enum) ? header : name.trim();
    const isRequired = required.has(name);
    const base = {
      question: description ? `${labelName}: ${description}` : labelName,
      ...(header ? { header } : {}),
      ...(isRequired ? {} : { optional: true }),
    };
    const options = (labels: readonly string[]): AskQuestion => ({
      ...base,
      options: labels.map((label) => ({ label })),
      // Only the offered values are valid for the schema, so the card offers no free text.
      custom: false,
    });
    const limitsOf = Object.keys(limits).length ? { limits } : {};
    const hasEnum = field.enum !== undefined && field.enum !== null;
    const hasOneOf = field.oneOf !== undefined && field.oneOf !== null;
    const hasAnyOf = field.anyOf !== undefined && field.anyOf !== null;
    const hasItems = field.items !== undefined && field.items !== null;
    const hasArrayBounds = limits.minItems !== undefined || limits.maxItems !== undefined;
    if (field.type === "boolean") {
      if (hasEnum || hasOneOf || hasAnyOf || hasItems || hasArrayBounds) return null;
      fields.push({ name, kind: "boolean", choices: ["true", "false"], ...limitsOf, ask: options(["true", "false"]) });
    } else if (field.type === "number" || field.type === "integer") {
      if (hasEnum || hasOneOf || hasAnyOf || hasItems || hasArrayBounds) return null;
      fields.push({ name, kind: field.type, ...limitsOf, ask: { ...base, options: [] } });
    } else if (field.type === "string") {
      if (hasItems || hasArrayBounds || Number(hasEnum) + Number(hasOneOf) + Number(hasAnyOf) > 1) return null;
      if (hasEnum) {
        const choices = plainEnumChoices(field.enum);
        if (!choices) return null;
        const names = plainEnumChoices(field.enumNames);
        const labels = (names?.length === choices.length ? names : choices).map((label) => label.trim());
        const choiceValues = new Map(labels.map((label, index) => [label, choices[index]!]));
        fields.push({ name, kind: "string", choiceValues, ...limitsOf, ask: options(labels) });
      } else if (hasOneOf || hasAnyOf) {
        const titled = titledChoiceOptions(hasOneOf ? field.oneOf : field.anyOf);
        if (!titled) return null;
        fields.push({
          name,
          kind: "string",
          choiceValues: titled.choiceValues,
          ...limitsOf,
          ask: { ...base, options: titled.options, custom: false },
        });
      } else {
        fields.push({ name, kind: "string", ...limitsOf, ask: { ...base, options: [] } });
      }
    } else if (field.type === "array") {
      if (!validateArrayFieldSchema(field)) return null;
      const items = arrayItemsOptions(field.items);
      if (!items) return null;
      const minItems = limits.minItems ?? 0;
      const maxItems = limits.maxItems ?? Infinity;
      if (maxItems === 0 || minItems > maxItems || minItems > items.options.length) return null;
      const emptyWhenOmitted = isRequired && minItems === 0;
      fields.push({
        name,
        kind: "array",
        choiceValues: items.choiceValues,
        ...limitsOf,
        ...(emptyWhenOmitted ? { emptyWhenOmitted: true } : {}),
        ask: {
          ...base,
          ...(emptyWhenOmitted ? { optional: true } : {}),
          multiSelect: true,
          options: items.options,
          custom: false,
        },
      });
    } else {
      return null;
    }
  }
  // A card reply answers by question text, so two fields sharing one text could not be told apart.
  if (new Set(fields.map((field) => field.ask.question)).size !== fields.length) return null;
  return fields;
}

function plainValue(field: ElicitationField, answer: string): string | number | boolean | string[] | undefined {
  if (field.kind === "boolean") return answer === "true" ? true : answer === "false" ? false : undefined;
  if (field.kind === "string") {
    if (field.choiceValues) return field.choiceValues.get(answer);
    if (!field.choices) return answer;
    // The card hands back a trimmed label; the schema wants its own exact value, and only when one matches.
    const matches = field.choices.filter((choice) => choice.trim() === answer);
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (field.kind === "array") {
    const picked = decodeMultiSelectAnswer(answer, field.ask.options.map((option) => option.label));
    if (picked.other) return undefined;
    const selected: string[] = [];
    for (const label of picked.labels) {
      let resolved: string | undefined;
      if (field.choiceValues) {
        resolved = field.choiceValues.get(label);
      } else if (field.choices) {
        const matches = field.choices.filter((choice) => choice.trim() === label);
        resolved = matches.length === 1 ? matches[0] : undefined;
      }
      if (resolved === undefined) return undefined;
      if (!selected.includes(resolved)) selected.push(resolved);
    }
    return selected.length > 0 ? selected : undefined;
  }
  const value = Number(answer);
  if (!Number.isFinite(value)) return undefined;
  return field.kind === "integer" && !Number.isInteger(value) ? undefined : value;
}

export function withinStringLimits(limits: ElicitationLimits | undefined, value: string): boolean {
  if (!limits) return true;
  // JSON Schema counts Unicode code points, not UTF-16 code units.
  const length = [...value].length;
  if (limits.minLength !== undefined && length < limits.minLength) return false;
  if (limits.maxLength !== undefined && length > limits.maxLength) return false;
  if (limits.pattern !== undefined) {
    const compiled = compileSafePattern(limits.pattern);
    if (!compiled || !testCompiledPattern(compiled, value)) return false;
  }
  return true;
}

function withinLimits(field: ElicitationField, value: string | number | boolean | string[]): boolean {
  const limits = field.limits;
  if (!limits) return true;
  if (Array.isArray(value)) {
    return (limits.minItems === undefined || value.length >= limits.minItems) &&
      (limits.maxItems === undefined || value.length <= limits.maxItems);
  }
  if (typeof value === "number") return (limits.minimum === undefined || value >= limits.minimum) && (limits.maximum === undefined || value <= limits.maximum);
  if (typeof value !== "string") return true;
  return withinStringLimits(limits, value);
}

/** The schema's value for one answer; undefined when it does not fit the field's type. */
function valueOf(field: ElicitationField, answer: string): string | number | boolean | string[] | undefined {
  const value = plainValue(field, answer);
  return value === undefined || !withinLimits(field, value) ? undefined : value;
}

/** The `accept` content for a card's answer, or null when a required field is still unanswered or malformed. */
export function elicitationContent(fields: readonly ElicitationField[], message: string | undefined): Record<string, unknown> | null {
  if (!message || message === QUESTION_DISMISS_MESSAGE) return null;
  const answers = questionAnswersByQuestion(message, fields.map((field) => field.ask));
  return elicitationContentFromAnswers(fields, answers);
}

export function elicitationContentFromAnswers(
  fields: readonly ElicitationField[],
  answers: Readonly<Record<string, string>>,
): Record<string, unknown> | null {
  const hasAnyAnswer = Object.keys(answers).length > 0;
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = answers[field.ask.question];
    if (raw === undefined) {
      if (field.emptyWhenOmitted) {
        if (!hasAnyAnswer) return null;
        content[field.name] = [];
        continue;
      }
      if (field.ask.optional) continue;
      return null;
    }
    const value = valueOf(field, raw);
    // An answered field that does not fit its schema declines the form; it is never sent as accepted or dropped.
    if (value === undefined) return null;
    content[field.name] = value;
  }
  return content;
}

type Body<T> = T extends unknown ? Omit<T, "threadId" | "turnId" | "provider" | "providerInstanceId" | "createdAt" | "eventId"> : never;
type CardEvent = Body<Extract<RuntimeEvent, { type: "request.opened" | "request.resolved" }>>;

/** Codex's `mcpServer/elicitation/request` as the same question card; false when its schema stays declined. */
export function openCodexElicitationForm(input: {
  params: any;
  /** The card's own id, distinct from the JSON-RPC frame it answers. */
  cardId: string;
  frameId: unknown;
  asks: Map<string, CodexAsk>;
  send: (frame: unknown) => void;
  emit: (event: CardEvent) => void;
}): boolean {
  const { params, cardId, frameId, asks, send, emit } = input;
  const fields = params?.mode === "url" ? null : elicitationForm(params?.requestedSchema);
  if (!fields) return false;
  const questions = fields.map((field) => field.ask);
  const server = typeof params.serverName === "string" ? params.serverName.trim() : "";
  const message = typeof params.message === "string" ? params.message.trim() : "";
  // No timer: like the person's own question, the card waits for them; the server may give up on its own.
  asks.set(cardId, async (behavior, reply, source = "user"): Promise<RequestOutcome> => {
    if (!asks.delete(cardId)) return "unavailable";
    const content = behavior === "answer" && source === "user" ? elicitationContent(fields, reply) : null;
    send({ jsonrpc: "2.0", id: frameId, result: content ? { action: "accept", content } : { action: "decline" } });
    emit({ type: "request.resolved", requestId: cardId, behavior: content ? "answer" : "deny", source });
    return content ? "answered" : "rejected";
  });
  emit({
    type: "request.opened",
    requestId: cardId,
    requestType: "question",
    tool: server ? `mcp__${server}` : "mcp",
    summary: message ? `${server ? `${server}: ` : ""}${message}` : questions[0]!.question,
    questions,
    declinable: true,
    requiresExplicitApproval: true,
  });
  return true;
}
