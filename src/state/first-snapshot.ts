import { readAdvancedMode } from "../lib/interface-mode";
import { readLastConversation } from "../lib/last-conversation";
import { serverFetch } from "../lib/relay-server";

export const MESSAGE_PAGE_SIZE = 200;

/** The fewest rows the first snapshot carries of a conversation nobody has open; the server reaches back further when
 * the sidebar, the unread divider or the team map reads an older line. */
export const SNAPSHOT_TAIL = 20;

/** Every bot and room, with one page of each conversation in `open` and a tail of the others, without the finished runs
 * of automations (left-out-runs.ts). In Simple mode a Team Cloud is asked for each bot on the person's own chat (`own`);
 * any other server ignores that. */
export function chatSnapshotPath(open: ReadonlyArray<string | null | undefined>): string {
  const ids = [...new Set(open.filter(Boolean))].map((id) => encodeURIComponent(id!)).join(",");
  return `/api/bots?messages=${MESSAGE_PAGE_SIZE}&tail=${SNAPSHOT_TAIL}&runs=active&rooms=tail${readAdvancedMode() ? "" : "&own=1"}${ids ? `&open=${ids}` : ""}`;
}

/** The snapshot a fresh store asks for first: nothing selected yet, the last conversation to resume. */
export const firstChatSnapshotPath = () => chatSnapshotPath([readLastConversation()]);

type Body = Record<string, unknown>;
let started: { path: string; body: Promise<Body | null> } | null = null;
const FIRST_SNAPSHOT_TIMEOUT_MS = 5_000;

/** Asks for the first snapshot while the app's scripts are still loading. An answer that isn't a 200 with a JSON object
 * is dropped, and the store reads the snapshot again itself. */
export function startFirstSnapshot(): void {
  const path = firstChatSnapshotPath();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, FIRST_SNAPSHOT_TIMEOUT_MS);
  });
  const response = serverFetch(path, { headers: { "content-type": "application/json" }, signal: controller.signal })
    .then(async (res) => {
      if (!res.ok) return null;
      const parsed: unknown = await res.json();
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Body : null;
    })
    .catch(() => null);
  started = { path, body: Promise.race([response, timeout]).finally(() => clearTimeout(timer)) };
}

/** The live events cursor of the started snapshot, once it lands: null when none was started, it failed, or the server
 * sent none. */
export function firstSnapshotCursor(): Promise<string | null> | null {
  return started ? started.body.then((body) => typeof body?.cursor === "string" ? body.cursor : null) : null;
}

/** The started snapshot's answer when it was asked for `path`. The first call ends it either way. */
export function takeFirstSnapshot(path: string): Promise<Body | null> | null {
  const taken = started;
  started = null;
  return taken?.path === path ? taken.body : null;
}

/** Ends the started snapshot unused: one without a cursor can't be lined up with the live events. */
export function dropFirstSnapshot(): void {
  started = null;
}

/** Opens the live events once the started snapshot is in: from its cursor after `apply` has applied it, from nowhere
 * (a stream that asks for a snapshot) when there is none, it has no cursor, or it could not be applied. */
export function openAfterFirstSnapshot(alive: () => boolean, apply: () => Promise<boolean>, open: (since: string | null) => void): void {
  const cursor = firstSnapshotCursor();
  if (!cursor) return open(null);
  void cursor.then(async (at) => {
    if (!alive()) return;
    if (at === null) dropFirstSnapshot();
    open(at !== null && await apply() ? at : null);
  });
}
