import { t } from "./i18n";
import { MAUS_COLORS, type MausColor } from "./mascot";
import { isMentionBoundary, isMentionNameContinuation } from "../../shared/mention-boundary";
import { personTagAt, personTagNames } from "../../shared/person-mention";
import { devsTagAt } from "../../shared/devs-mention";
import { everyoneTagAt } from "../../shared/everyone-mention";
import { taggableDepartments } from "../../shared/department-mention";
import { blankCode } from "../../shared/skill-command";

/** A name the @ list offers: a bot's, or (`person`) a teammate's on a Team Cloud. */
export type MentionPeer = { name: string; hidden?: boolean; color?: MausColor; person?: true };
export type MentionRange = { start: number; end: number; color?: string; you?: true; person?: true };
export type MentionPerson = { profileName?: string | null };

export function sameMentionPerson(a?: MentionPerson, b?: MentionPerson): boolean {
  return Boolean(a) === Boolean(b) && (a?.profileName ?? "") === (b?.profileName ?? "");
}

export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const upto = text.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at === -1) return null;
  if (!isMentionBoundary(upto, at) || blankCode(text)[at] !== "@") return null;
  const query = upto.slice(at + 1);
  if (query.length > 24 || query.includes("@") || query.includes("\n")) return null;
  return { start: at, query };
}

export function mentionChoicesForQuery<T extends { name: string }>(pool: readonly T[], query: string): T[] {
  const normalized = query.trim().toLowerCase();
  if (query.endsWith(" ") && pool.some((choice) => choice.name.toLowerCase() === normalized)) return [];
  if (!normalized) return [...pool];
  const rank = (name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith(normalized)) return 0;
    if (lower.split(/[\s._-]+/).some((word) => word.startsWith(normalized))) return 1;
    return lower.includes(normalized) ? 2 : -1;
  };
  return pool
    .map((choice, index) => ({ choice, index, rank: rank(choice.name) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.choice);
}

/** A room's departments as rows of the @ list and names to highlight. A room with one department has none: @everyone
 * already reaches it. */
export function departmentChoices(members: readonly { name: string; section?: string; hidden?: boolean }[]): Array<{ id: string; name: string; team: { count: number } }> {
  const departments = taggableDepartments(members);
  return departments.length > 1 ? departments.map(({ name, members: bots }) => ({ id: `team:${name}`, name, team: { count: bots.length } })) : [];
}

/** Additional named departments from a Team Cloud people roster, for @Department autocomplete and highlight. */
export function teamDepartmentChoices(
  bots: readonly { name: string; hidden?: boolean; section?: string }[],
  deptMembers?: Readonly<Record<string, ReadonlyArray<unknown>>>,
  existing: readonly { name: string }[] = [],
): Array<{ id: string; name: string; team: { count: number } }> {
  if (!deptMembers) return [];
  const taken = new Set([
    ...bots.filter((bot) => !bot.hidden).map((bot) => bot.name.trim().toLowerCase()),
    ...existing.map((entry) => entry.name.trim().toLowerCase()),
  ]);
  const out: Array<{ id: string; name: string; team: { count: number } }> = [];
  for (const [rawName, people] of Object.entries(deptMembers)) {
    const name = rawName.trim();
    if (!name || !people.length || taken.has(name.toLowerCase())) continue;
    taken.add(name.toLowerCase());
    const count = bots.filter((bot) => !bot.hidden && bot.section?.trim().toLowerCase() === name.toLowerCase()).length;
    out.push({ id: `team:${name}`, name, team: { count } });
  }
  return out;
}

export type MentionRowDetail =
  | { kind: "bot"; title: string }
  | { kind: "everyone"; count: number }
  | { kind: "team"; count: number }
  | { kind: "all"; count: number };

export function mentionRowDescription(detail: MentionRowDetail): string {
  switch (detail.kind) {
    case "bot":
      return detail.title.trim();
    case "everyone":
      return detail.count === 1
        ? t("composer.mention.everyoneOne")
        : t("composer.mention.everyoneMany", { count: detail.count });
    case "team":
      return detail.count === 1 ? t("composer.mention.teamOne") : t("composer.mention.teamMany", { count: detail.count });
    case "all":
      return detail.count === 1 ? t("composer.mention.allOne") : t("composer.mention.allMany", { count: detail.count });
    default: {
      const unreachable: never = detail;
      return unreachable;
    }
  }
}

export function mentionRanges(text: string, peers: readonly MentionPeer[], everyone = false, person?: MentionPerson): MentionRange[] {
  // The longest name wins; a teammate wins a tie with a bot of the same name, as the server reads it.
  const candidates = peers.filter((p) => !p.hidden && p.name.trim())
    .sort((a, b) => b.name.length - a.name.length || Number(Boolean(b.person)) - Number(Boolean(a.person)));
  const personNames = person ? personTagNames(person.profileName) : [];
  const botNames = candidates.filter((peer) => !peer.person).map(({ name }) => name);
  const ranges: MentionRange[] = [];
  let at = -1;
  while ((at = text.indexOf("@", at + 1)) !== -1) {
    if (!isMentionBoundary(text, at)) continue;
    const rest = text.slice(at + 1);
    const peer = candidates.find(({ name }) => rest.slice(0, name.length).toLowerCase() === name.toLowerCase()
      && !isMentionNameContinuation(rest.slice(name.length)));
    const all = everyone ? everyoneTagAt(rest, [...candidates.map(({ name }) => name), ...personNames]) : undefined;
    const you = all === undefined && personNames.length ? personTagAt(rest, personNames, botNames) : undefined;
    if (you !== undefined) {
      ranges.push({ start: at, end: at + you + 1, you: true });
      at += you;
      continue;
    }
    const length = all ?? peer?.name.length ?? devsTagAt(rest, botNames);
    if (length === undefined) continue;
    // Only palette values enter CSS.
    const color = all === undefined && peer?.color && Object.hasOwn(MAUS_COLORS, peer.color) ? MAUS_COLORS[peer.color] : undefined;
    ranges.push({ start: at, end: at + length + 1, ...(color ? { color } : {}), ...(all === undefined && peer?.person ? { person: true as const } : {}) });
    at += length;
  }
  return ranges;
}

export function mentionClassName(range: Pick<MentionRange, "you" | "person">): string {
  return range.you ? "mention-highlight mention-you" : range.person ? "mention-highlight mention-person" : "mention-highlight";
}

type MarkdownNode = {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: { className: string; style?: string } };
};

export function remarkMentions({ peers, everyone = false, person }: { peers: readonly MentionPeer[]; everyone?: boolean; person?: MentionPerson }) {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children || ["link", "linkReference", "code", "inlineCode"].includes(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || !child.value) { visit(child); return [child]; }
        const text = child.value;
        const ranges = mentionRanges(text, peers, everyone, person);
        if (!ranges.length) return [child];
        const result: MarkdownNode[] = [];
        let end = 0;
        for (const range of ranges) {
          if (range.start > end) result.push({ type: "text", value: text.slice(end, range.start) });
          result.push({ type: "mention", data: { hName: "span", hProperties: {
            className: mentionClassName(range),
            ...(range.color ? { style: `--mention-color:${range.color}` } : {}),
          } },
            children: [{ type: "text", value: text.slice(range.start, range.end) }] });
          end = range.end;
        }
        if (end < text.length) result.push({ type: "text", value: text.slice(end) });
        return result;
      });
    };
    visit(tree);
  };
}
