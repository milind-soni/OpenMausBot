import { readAdvancedMode } from "../lib/interface-mode";
import { readLastConversation } from "../lib/last-conversation";
import { WARM_CURSOR, WARM_DIGEST, WARM_HEADER, WARM_ID, WARM_MAX_BYTES, WARM_PREFIX } from "../../shared/warm-snapshot";
import { relayLink, serverFetch } from "../lib/relay-server";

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
type Started = { path: string; cursor: Promise<string | null>; body: Promise<Body | null> };
let started: Started | null = null;
const SILENCE_TIMEOUT_MS = 5_000;
export const FIRST_SNAPSHOT_MAX_MS = 180_000;
const LEADING_CURSOR = /^\{"cursor":"([^"\\]+)"/;
const LEADING_CURSOR_MAX_CHARS = 200;

async function readJson(body: ReadableStream<Uint8Array>, onPart: (part: string) => void): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    const part = decoder.decode(value, { stream: true });
    onPart(part);
    text += part;
  }
}

/** Asks for the first snapshot while the app's scripts are still loading. An answer that isn't a 200 with a JSON object
 * is dropped, as is one that sends nothing for SILENCE_TIMEOUT_MS or has not ended after FIRST_SNAPSHOT_MAX_MS, and the
 * store reads the snapshot again itself. */
export function startFirstSnapshot(): void {
  const path = firstChatSnapshotPath();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  const restartTimer = () => {
    clearTimeout(timer);
    if (!controller.signal.aborted) timer = setTimeout(() => controller.abort(), SILENCE_TIMEOUT_MS);
  };
  restartTimer();
  const limit = setTimeout(() => controller.abort(), FIRST_SNAPSHOT_MAX_MS);
  let foundCursor!: (cursor: string | null) => void;
  const cursor = new Promise<string | null>((resolve) => { foundCursor = resolve; });
  const warm = typeof window !== "undefined" && !relayLink() ? window.ogb?.workspaces?.warm : undefined;
  const get = (validator?: string) => serverFetch(path, {
    headers: { "content-type": "application/json", ...(validator ? { [WARM_HEADER]: validator } : {}) },
    signal: controller.signal,
  });
  async function fetchSnapshot() {
    const validator = warm && await warm("validator").catch(() => null);
    if (controller.signal.aborted) return null;
    let res = await get(warm ? validator || "v1" : undefined);
    if (res.status === 204 && warm) {
      const key = res.headers.get(WARM_HEADER), digest = res.headers.get(WARM_DIGEST), cursor = res.headers.get(WARM_CURSOR);
      if (validator && key && digest && cursor && WARM_ID.test(key) && WARM_ID.test(digest)) {
        const tail = await warm("read", key, digest).catch(() => null);
        if (tail && !controller.signal.aborted) return JSON.parse('{"cursor":' + JSON.stringify(cursor) + ',' + tail) as Body;
      }
      if (controller.signal.aborted) return null;
      res = await get();
    }
    if (res.status === 401 || res.status === 403) void warm?.("drop").catch(() => {});
    if (!res.ok || !res.body || controller.signal.aborted) return null;
    restartTimer();
    let head = "";
    const text = await readJson(res.body, (part) => {
      restartTimer();
      if (head.length >= LEADING_CURSOR_MAX_CHARS) return;
      head += part;
      const leading = LEADING_CURSOR.exec(head)?.[1];
      if (leading) foundCursor(leading);
    });
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const key = res.headers.get(WARM_HEADER);
    if (warm && key && WARM_ID.test(key) && !controller.signal.aborted && text.length <= WARM_MAX_BYTES) {
      const prefix = WARM_PREFIX.exec(text);
      if (prefix) void warm("save", key, text.slice(prefix[0].length)).catch(() => {});
    }
    return parsed as Body;
  }
  const response = fetchSnapshot().catch(() => null);
  const body = Promise.race([response, timeout]).finally(() => {
    clearTimeout(timer);
    clearTimeout(limit);
  });
  void body.then((landed) => foundCursor(typeof landed?.cursor === "string" ? landed.cursor : null));
  started = { path, cursor, body };
}

/** Settles once the started snapshot is in or has failed; null when none is under way. */
export function firstSnapshotSettled(): Promise<unknown> | null {
  return started?.body ?? null;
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

/** Opens the live events from the started snapshot's cursor, which leads its answer, while the rest still comes in;
 * `apply` applies the snapshot. Opens them from nowhere (a stream that asks for a snapshot) when there is none, it has
 * no cursor, or it could not be applied. */
export function openWithFirstSnapshot(alive: () => boolean, apply: () => Promise<boolean>, open: (since: string | null) => void): void {
  if (!started) return open(null);
  void started.cursor.then(async (at) => {
    if (!alive()) return;
    if (at === null) dropFirstSnapshot();
    open(at);
    if (at !== null && !await apply() && alive()) open(null);
  });
}
