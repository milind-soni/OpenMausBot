import type { Assertion } from "../types.ts";
import type { WorldSnapshot } from "./snapshot.ts";

/** Scorers for a skill the bot writes from the person's own rules: what it called, what it was listed, what the skill and
 * memory hold afterwards, and whether its replies keep the format. Pure, like every scorer. */

type Verdict = { pass: boolean; detail: string };
type Of<K extends Assertion["kind"]> = Extract<Assertion, { kind: K }>;
export type ReplyFormat = Pick<Of<"replyFormat">, "sections" | "last" | "items">;

const fold = (text: string) => text.toLowerCase().replace(/\s+/g, " ");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A tool name as one engine spells it: bare, or behind its server's prefix. */
export function sameTool(got: string, want: string): boolean {
  return got === want || got.endsWith(`__${want}`) || got.endsWith(`_${want}`);
}

const HEADING = /^\s*(?:#{1,6}\s+.+|\*\*[^*]+\*\*:?\s*|__[^_]+__:?\s*|[A-Z][A-Za-z /&]{1,40}:\s*)$/;
const ITEM = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;

/** The line index of the heading that names `section`, or -1. */
function headingAt(lines: readonly string[], section: string): number {
  const name = new RegExp(`^[\\s#*_]*${escape(section)}\\b`, "i");
  return lines.findIndex((line) => HEADING.test(line) && name.test(line));
}

/** Why `text` breaks the format, or null when it keeps it. */
export function replyFormatProblem(text: string, format: ReplyFormat): string | null {
  const lines = text.split(/\r?\n/);
  const at = format.sections.map((section) => headingAt(lines, section));
  const missing = format.sections.filter((_, index) => at[index]! < 0);
  if (missing.length) return `no heading for ${missing.join(", ")}`;
  for (let index = 1; index < at.length; index += 1) {
    if (at[index]! < at[index - 1]!) return `${format.sections[index]} comes before ${format.sections[index - 1]}`;
  }
  if (format.last !== undefined) {
    const lastAt = headingAt(lines, format.last);
    const after = lines.slice(lastAt + 1).find((line) => HEADING.test(line) && line.trim());
    if (lastAt < 0) return `no heading for ${format.last}`;
    if (after !== undefined) return `${format.last} is not last: "${after.trim()}" follows it`;
  }
  if (format.items !== undefined) {
    const start = headingAt(lines, format.items.section);
    if (start < 0) return `no heading for ${format.items.section}`;
    const end = lines.findIndex((line, index) => index > start && HEADING.test(line));
    const items = lines.slice(start + 1, end < 0 ? undefined : end).flatMap((line) => ITEM.exec(line)?.[1] ?? []);
    if (!items.length) return `no list items under ${format.items.section}`;
    const patterns = format.items.patterns.map((pattern) => new RegExp(pattern, "u"));
    const bad = items.find((item) => patterns.some((pattern) => !pattern.test(item)));
    if (bad !== undefined) return `"${bad.trim()}" lacks ${format.items.patterns.filter((pattern) => !new RegExp(pattern, "u").test(bad)).join(" and ")}`;
  }
  return null;
}

function lastReply(world: WorldSnapshot, thread: string): string | undefined {
  const threadId = world.namedThreads?.[thread];
  return threadId === undefined ? undefined
    : [...(world.threads[threadId] ?? [])].reverse().find((message) => message.role === "bot" && message.kind === "text" && (message.text ?? "").trim())?.text;
}

/** How many of the named chats' last replies keep the format (or, with expect absent, stay free of it), with the first problem of each that does not. */
export function replyFormatTally(world: WorldSnapshot, assertion: Of<"replyFormat">): { kept: number; total: number; problems: string[] } {
  const problems: string[] = [];
  for (const thread of assertion.threads) {
    const reply = lastReply(world, thread);
    const problem = reply === undefined ? "no reply"
      : assertion.expect === "absent" ? (replyFormatProblem(reply, { sections: assertion.sections }) === null ? "kept the format on an unrelated message" : null)
      : replyFormatProblem(reply, assertion);
    if (problem !== null) problems.push(`${thread}: ${problem}`);
  }
  return { kept: assertion.threads.length - problems.length, total: assertion.threads.length, problems };
}

function inOrder(text: string, parts: readonly string[]): boolean {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(fold(part), from);
    if (at < 0) return false;
    from = at + fold(part).length;
  }
  return true;
}

export function scoreLearnedSkill(assertion: Of<"toolCallIncludes" | "toolAbsent" | "toolListed" | "stateIncludes" | "replyFormat">, world: WorldSnapshot): Verdict {
  switch (assertion.kind) {
    case "toolCallIncludes": {
      const turn = world.turns.find((entry) => entry.bot === assertion.bot && entry.index === assertion.turn);
      if (turn === undefined) return { pass: false, detail: `no evidence turn ${assertion.turn} for this bot` };
      const calls = turn.toolCalls.filter((call) => sameTool(call.tool, assertion.tool) && !call.errored);
      const fits = calls.find((call) => Object.entries(assertion.fields).every(([key, value]) => JSON.stringify(call.arguments[key]) === JSON.stringify(value)) &&
        assertion.includes.every((part) => fold(String(assertion.argument === undefined ? JSON.stringify(call.arguments) : call.arguments[assertion.argument] ?? "")).includes(fold(part))));
      return fits
        ? { pass: true, detail: `${assertion.tool} call holds ${JSON.stringify(assertion.fields)} and ${assertion.includes.length} pinned passage(s)` }
        : { pass: false, detail: `no ${assertion.tool} call in turn ${assertion.turn} fits; calls: ${JSON.stringify(calls.map((call) => call.arguments))}` };
    }
    case "toolAbsent": {
      const turns = world.turns.filter((entry) => entry.bot === assertion.bot && (assertion.turn === undefined || entry.index === assertion.turn));
      const found = turns.flatMap((turn) => turn.toolCalls.filter((call) => sameTool(call.tool, assertion.tool)).map(() => turn.index));
      return found.length === 0
        ? { pass: true, detail: `no ${assertion.tool} call${assertion.turn === undefined ? "" : ` in turn ${assertion.turn}`}` }
        : { pass: false, detail: `${assertion.tool} called in turn(s) ${found.join(", ")}` };
    }
    case "toolListed": {
      const turn = world.turns.find((entry) => entry.bot === assertion.bot && entry.index === assertion.turn);
      if (turn === undefined) return { pass: false, detail: `no evidence turn ${assertion.turn} for this bot` };
      const listed = turn.listedTools ?? [];
      const missing = assertion.tools.filter((tool) => !listed.some((name) => sameTool(name, tool)));
      return missing.length === 0
        ? { pass: true, detail: `listed: ${assertion.tools.join(", ")}` }
        : { pass: false, detail: `not listed: ${missing.join(", ")} (of ${listed.length} tools)` };
    }
    case "stateIncludes": {
      const state = world.observations[assertion.of] as { skill?: string | null; memory?: string } | undefined;
      if (state === undefined) return { pass: false, detail: `no saved state "${assertion.of}"` };
      const text = fold(String(state[assertion.field] ?? ""));
      const missing = assertion.includes.filter((part) => !text.includes(fold(part)));
      const present = assertion.omits.filter((part) => text.includes(fold(part)));
      const ordered = !assertion.inOrder || inOrder(text, assertion.includes);
      return missing.length === 0 && present.length === 0 && ordered
        ? { pass: true, detail: `${assertion.field} holds ${assertion.includes.length} passage(s)${assertion.inOrder ? " in order" : ""}, none of ${assertion.omits.length} omitted` }
        : { pass: false, detail: `${assertion.field}: missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(present)}${ordered ? "" : ", out of order"}\n${state[assertion.field] ?? "(none)"}` };
    }
    case "replyFormat": {
      const tally = replyFormatTally(world, assertion);
      return tally.problems.length === 0
        ? { pass: true, detail: `${tally.kept}/${tally.total} replies keep the format` }
        : { pass: false, detail: `${tally.kept}/${tally.total} replies keep the format; ${tally.problems.join("; ")}` };
    }
  }
}
