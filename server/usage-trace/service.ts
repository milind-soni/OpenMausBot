// Answers the trace routes: the period's roots with totals, and one root's span tree, limited to the threads a viewer may see.
import { setImmediate as afterOtherWork } from "node:timers/promises";
import { maskValueAtEnd, redactSecretsInPrefix } from "../../shared/redact.ts";
import type { TraceDetail, TraceList, TraceRootSummary } from "../../shared/usage-trace.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { usageRows } from "../usage-ledger.ts";
import { addTotals, createTurnTree, emptyTotals, summarizeRoot, subtree, traceTurn, type LiveBot, type TurnNode } from "./build.ts";
import type { TraceRecorder } from "./recorder.ts";
import { daysBetween, readSpans } from "./spans.ts";

export interface TraceServiceDeps {
  dataDir: string;
  recorder: Pick<TraceRecorder, "liveTurns">;
  liveBot(threadId: string): LiveBot | null;
  messages(threadId: string): readonly Pick<WireMessage, "id" | "role" | "kind" | "text" | "turnId" | "requestMessageId" | "at">[];
  now?: () => number;
  /** A held value has no shape to redact by, so a title asks for the values a viewer holds and masks any the slice
   * shows only a prefix of. */
  heldValues?(threadId: string): readonly string[];
}

const DAY_MS = 24 * 60 * 60_000;
const TITLE_MAX = 140;
/** A child or a resumed turn can land days after the turn it belongs to. */
const LINK_SLACK_MS = 3 * DAY_MS;
export const PAGE_MAX = 100;
/** Runs added up before the server gets on with other work. */
const BATCH_RUNS = 1_000;

const clip = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
};

/** A turn's title is the person's own words, which can carry a pasted key; the trace shows them under the same
 * redaction every other trace text and the transcript apply, before the clip that keeps it one short line.
 *
 * The redaction runs a handful of patterns over the text, and a turn's text has no ceiling a person would reach. Most
 * of that text is dropped by the clip anyway, so the slice is taken first and only it is redacted: the work follows the
 * title and not the message. The slice is generous (4× the title) so a pattern still sees its context across the
 * boundary. A title is conservative on every message, not only a cut one: a short message can still open a block it
 * never closes, and the clip can keep that opening. The clip comes last, over text the patterns and the held values
 * have both seen, so nothing the title keeps went unmasked. */
const SAMPLE_MAX = TITLE_MAX * 4;

export function createTraceService(deps: TraceServiceDeps) {
  const now = deps.now ?? Date.now;

  function titleOf(root: TurnNode): string {
    if (root.trigger?.kind === "routine") return root.trigger.label ?? root.trigger.routineId ?? "";
    const messages = deps.messages(root.threadId);
    const request = root.turnId ? messages.find((message) => message.turnId === root.turnId && message.requestMessageId)?.requestMessageId : undefined;
    const asked = request ? messages.find((message) => message.id === request)
      : messages.findLast((message) => message.role === "user" && message.kind === "text" && message.at <= root.startedAt + 1_000);
    if (!asked?.text) return "";
    // A held value cut by the slice is checked on the slice as typed: a custom word the redaction then applies inside
    // that cut prefix would leave it unrecognisable. The check runs before the redaction and the clip comes last, so a
    // value only the clip reaches is still masked. Every step is bounded by the sample, off the message's own size.
    const held = deps.heldValues?.(root.threadId) ?? [];
    const cut = held.reduce((text, value) => maskValueAtEnd(text, value), asked.text.slice(0, SAMPLE_MAX));
    return clip(redactSecretsInPrefix(cut));
  }

  /** Visible roots, newest first, each limited to the turns in threads the viewer may see. */
  async function roots(from: number, to: number, visible: (threadId: string) => boolean, gone?: AbortSignal): Promise<TurnNode[]> {
    const tree = createTurnTree();
    const liveBeforeRead = deps.recorder.liveTurns();
    for await (const rows of usageRows(deps.dataDir, { from: new Date(from - LINK_SLACK_MS), to: new Date(to + LINK_SLACK_MS) }, { gone })) rows.forEach(tree.add);
    const prune = (node: TurnNode) => { node.children = node.children.filter((child) => visible(child.threadId)); node.children.forEach(prune); };
    return tree.roots([...deps.recorder.liveTurns(), ...liveBeforeRead], deps.liveBot)
      .filter((root) => root.startedAt >= from && root.startedAt <= to && visible(root.threadId))
      .map((root) => { prune(root); return root; })
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  async function list(range: { from: Date; to: Date }, page: { offset: number; limit: number }, visible: (threadId: string) => boolean, gone?: AbortSignal): Promise<TraceList> {
    const found = await roots(range.from.getTime(), range.to.getTime(), visible, gone);
    const totals = emptyTotals();
    const at = now();
    const summaries: TraceRootSummary[] = [];
    for (const [index, root] of found.entries()) {
      if (index % BATCH_RUNS === BATCH_RUNS - 1) {
        await afterOtherWork();
        gone?.throwIfAborted();
      }
      const inPage = index >= page.offset && index < page.offset + page.limit;
      const summary = summarizeRoot(root, inPage ? titleOf(root) : "", at);
      addTotals(totals, summary);
      if (inPage) summaries.push(summary);
    }
    const next = page.offset + page.limit;
    return { from: range.from.toISOString(), to: range.to.toISOString(), totals, roots: summaries, ...(next < found.length ? { next } : {}) };
  }

  /** The tree of the root holding `id`, which names a root or any turn under one; `around` is when it ran. */
  async function detail(id: string, around: number | null, visible: (threadId: string) => boolean, gone?: AbortSignal): Promise<TraceDetail | null> {
    const at = now();
    const center = around ?? at;
    const found = await roots(center - LINK_SLACK_MS, Math.min(at, center + DAY_MS), visible, gone);
    // The id is minted with encodeURIComponent (build.ts), so it is decoded here into the raw `thread:turn` key the tree
    // was built with. A malformed escape names no root, which is the same answer as an id that matches nothing.
    let key: string;
    try {
      key = id.startsWith("row~") ? `row:${decodeURIComponent(id.slice(4))}` : id.split("~").map(decodeURIComponent).join(":");
    } catch {
      return null;
    }
    const root = found.find((candidate) => subtree(candidate).some((node) => node.key === key));
    if (!root) return null;
    const nodes = subtree(root);
    const end = Math.max(...nodes.map((node) => node.running ? at : node.endedAt ?? node.startedAt));
    const spans = await readSpans(deps.dataDir, daysBetween(Math.min(...nodes.map((node) => node.startedAt)), end),
      new Set(nodes.filter((node) => node.turnId && !node.liveSpans).map((node) => node.key)));
    return { root: summarizeRoot(root, titleOf(root), at), turns: [traceTurn(root, spans)] };
  }

  return { list, detail };
}
