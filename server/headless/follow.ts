import type { HeadlessClient } from "./client.ts";

export type Frame = Record<string, any>;

export async function* sseFrames(body: AsyncIterable<Uint8Array>): AsyncGenerator<{ id?: string; data: string }> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, "\n");
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let id: string | undefined;
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) yield { ...(id ? { id } : {}), data: data.join("\n") };
    }
  }
}

/** The server is heard from every 15 seconds, if only with a ping. A line this quiet is gone, though nobody closed it: the
 * computer slept, or its network changed. */
const QUIET_MS = 40_000;
const LOOK_MS = 5_000;

async function* untilQuiet(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const leave = () => void reader.cancel().catch(() => undefined);
  let heard = Date.now();
  const watch = setInterval(() => { if (Date.now() - heard > QUIET_MS) leave(); }, LOOK_MS);
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      heard = Date.now();
      yield next.value;
    }
  } finally {
    clearInterval(watch);
    leave();
  }
}

const refused = (status: unknown): boolean => typeof status === "number" && status >= 400 && status < 500;

export interface Following {
  /** What to ask for besides `since`, such as { screens: "off" }. */
  query: Record<string, string>;
  since?: string | undefined;
  signal: AbortSignal;
  /** The stream dropped and is asked for again in `inMs`. */
  onDrop(inMs: number, cursor: string | undefined): void;
}

/** The server's live frames, each with its cursor, asked for again from the last one after a drop: the hello frame then
 * says whether the server could go on from there (resumed: false means "read the state again"). A refusal, such as an
 * expired token, throws: it does not go away by asking again. */
export async function* follow(client: HeadlessClient, { query, since, signal, onDrop }: Following): AsyncGenerator<{ frame: Frame; cursor: string | undefined }> {
  let cursor = since;
  for (let attempt = 0; !signal.aborted; attempt++) {
    try {
      const asked = new URLSearchParams({ ...query, ...(cursor ? { since: cursor } : {}) });
      const response = await client.raw(`/api/events?${asked.toString()}`, { stream: true, headers: { accept: "text/event-stream" }, signal });
      if (refused(response.status)) {
        const said = ((await response.json().catch(() => ({}))) as Frame).error;
        throw Object.assign(new Error(`the event stream was refused${typeof said === "string" ? `: ${said}` : ` (${response.status})`}`), { status: response.status });
      }
      if (!response.ok || !response.body) throw new Error(`the event stream answered ${response.status}`);
      attempt = 0;
      for await (const { id, data } of sseFrames(untilQuiet(response.body))) {
        if (id) cursor = id;
        let frame: Frame;
        try { frame = JSON.parse(data); } catch { continue; }
        yield { frame, cursor };
      }
    } catch (error) {
      if (signal.aborted) return;
      if (refused((error as { status?: unknown }).status)) throw error;
    }
    if (signal.aborted) return;
    const delay = Math.min(10_000, 1_000 * 2 ** Math.min(attempt, 4));
    onDrop(delay, cursor);
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, delay);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }
}
