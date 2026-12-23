// The agents catalog's list_threads tool: this bot's own threads and the ones it opened on teammates, newest first,
// one page of the internal route (server/routes/internal-threads.ts) at a time; and the words close_thread replies with.
import type { Json } from "./agents-client.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import { peerName } from "../peer-roster.ts";

export const LIST_THREADS_TOOL = "list_threads";

const STATE_WORD: Record<string, string> = { running: "running", "waiting-on-you": "waiting on the person", queued: "queued", idle: "idle" };

function threadLine(thread: Json): string {
  const inRoom = thread.room === true;
  const where = inRoom
    ? `in ${String(thread.botName)}${typeof thread.openedBy === "string" && thread.openedBy ? `, opened by @${thread.openedBy}` : thread.own === true ? ", opened by you" : ""}`
    : thread.own === true ? "yours" : `on @${String(thread.botName)}${typeof thread.openedBy === "string" && thread.openedBy ? `, opened by @${thread.openedBy}` : ""}`;
  const state = STATE_WORD[String(thread.state)] ?? String(thread.state);
  const archived = thread.archived === true ? ", archived: no longer in the person's sidebar" : "";
  const unread = thread.unread === true ? ", unread for the person" : "";
  const pinned = thread.pinned === true ? ", pinned" : "";
  const handoff = typeof thread.delegationId === "string" && thread.delegationId ? ` [delegation id: ${thread.delegationId}]` : "";
  const waiting = typeof thread.waiting === "string" && thread.waiting ? `: ${thread.waiting}` : "";
  return `- #${String(thread.title)} (${where}, ${state}${waiting}${pinned}${archived}${unread}) [thread id: ${String(thread.threadId)}]${handoff}`;
}

export function recentlySettledText(r: Json): string {
  const rows = Array.isArray(r.recentlySettled) ? r.recentlySettled.filter((row): row is Json => typeof row === "object" && row !== null && !Array.isArray(row)) : [];
  if (!rows.length) return "";
  const lines = rows.map((row) => {
    const who = typeof row.botName === "string" && row.botName ? `@${peerName(row.botName)}` : String(row.botId ?? "a teammate");
    const finished = typeof row.finishedAt === "number" ? `, finished ${new Date(row.finishedAt).toISOString()}` : "";
    const preview = typeof row.resultPreview === "string" && row.resultPreview ? ` — ${row.resultPreview}` : "";
    const outcome = typeof row.outcome === "string" && row.outcome ? ` (${row.outcome})` : "";
    return `- ${String(row.id)} → ${who}: ${String(row.status)}${outcome}${finished}${preview}`;
  });
  return `\n\nRecently settled assignments (${rows.length}):\n${lines.join("\n")}\nUse assignment_status with an id for the full result.`;
}

export async function callListThreadsTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const groupId = typeof args.group_id === "string" ? args.group_id.trim() : "";
  const query = new URLSearchParams({ fromBotId: context.botId, fromThreadId: context.threadId, ...(args.page === undefined ? {} : { page: String(args.page) }), ...(groupId ? { groupId } : {}) });
  const r = await context.client.api(`/api/internal/threads?${query.toString()}`);
  if (r.error) return { text: `Couldn't list threads: ${String(r.error)}`, isError: true };
  const threads = Array.isArray(r.threads) ? r.threads.filter((row): row is Json => typeof row === "object" && row !== null && !Array.isArray(row)) : [];
  const total = typeof r.total === "number" ? r.total : threads.length;
  const page = typeof r.page === "number" ? r.page : 1;
  const pageSize = typeof r.pageSize === "number" ? r.pageSize : threads.length;
  const settled = recentlySettledText(r);
  if (!threads.length && total > 0) return { text: `No threads on page ${page}: there are ${total}, ${pageSize} to a page.${settled}` };
  if (!threads.length) return { text: settled ? settled.trimStart() : "No threads yet: you have none of your own beyond this one, and you have not opened any on a teammate." };
  const first = (page - 1) * pageSize + 1;
  const last = first + threads.length - 1;
  const more = last < total ? `\n\nShowing ${first}-${last} of ${total}. For older ones call list_threads with page ${page + 1}${groupId ? ` and group_id ${groupId}` : ""}.` : "";
  return { text: `${groupId ? "Room threads, most recently active first" : "Threads, newest first"}:\n${threads.map(threadLine).join("\n")}${more}${settled}` };
}

/** close_thread's reply: what closing did, or that the thread was already closed and by whom, and whether the person's sidebar still shows it. */
export function closedThreadText(r: Json): string {
  if (r.room === true) {
    if (r.closedNow === true) {
      const title = `#${String(r.title)}`;
      if (r.alreadyClosed === true) return r.archivedNow === true ? `${title} was already closed; it is now archived, out of the room's list.` : `${title} was already closed, so nothing changed.`;
      return r.archivedNow === true
        ? `Closed and archived ${title}: it is out of the room's list, in its Archived list, with a note that you closed it.`
        : r.archived === true
          ? `Closed ${title}. It was archived already, so it stays out of the room's list, in its Archived list, with a note that you closed it.`
          : `Closed ${title}. It stays in the room's list, folded, with a note that you closed it.${pinnedKept(r)}`;
    }
    return r.alreadyClosed === true
      ? `#${String(r.title)} is already closed, so nothing changed.`
      : `#${String(r.title)} closes when this reply ends. Any new message there opens it again.`;
  }
  const thread = `#${String(r.title)}${r.botName ? ` on @${String(r.botName)}` : ""}`;
  if (r.alreadyClosed === true) {
    const by = typeof r.closedBy === "string" && r.closedBy ? ` by @${r.closedBy}` : "";
    if (r.archivedNow === true) return `${thread} was already closed${by}; it is now archived, out of the person's sidebar.`;
    return `${thread} was already closed${by}, so nothing changed. ${r.archived === true ? "It is archived: it is no longer in the person's sidebar." : `It stays in the person's sidebar, idle.${pinnedKept(r)}`}`;
  }
  if (r.archivedNow === true) return `Closed and archived ${thread}: it is out of the person's sidebar, in its Archived list, with a note that you closed it.`;
  return `Closed ${thread}. ${r.archived === true ? "It was archived already, so it stays out of the person's sidebar, with a note that you closed it." : `It stays in the person's sidebar, idle, with a note that you closed it.${pinnedKept(r)}`}`;
}

function pinnedKept(r: Json): string {
  return r.pinned === true ? " The person pinned it, so it was not archived." : "";
}
