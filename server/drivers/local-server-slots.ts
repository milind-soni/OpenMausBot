// How many requests a local model server takes at once, read from the server itself so nobody has to set it. The
// local-server queue (local-server-queue.ts) runs one request at a time by default; a llama.cpp server started with
// `-np N` reports its N slots on GET /props (`total_slots`), and each of those slots keeps its own share of the KV
// cache, so N requests can overlap safely. llama.cpp's automatic slot count is the exception: it picks 4 slots that
// share one cache, and overlapping requests can fill it and cancel every request in flight, so a report of exactly 4
// keeps the default. Other servers (Ollama, LM Studio, vLLM) don't report a slot count we can read, and stay at one.
// The probe runs in the background and never holds a request up: the first turn goes at one, later turns use what the
// server said. A config's own `localConcurrency` still wins over this.

const DEFAULT_SLOTS = 1;
/** Detected slots are capped here: enough to overlap a few bots without flooding a machine's single GPU. */
export const MAX_DETECTED_SLOTS = 4;
/** The slot count llama.cpp picks on its own (`-np` unset), with one KV cache shared by all of them. */
const LLAMA_AUTO_SLOTS = 4;
const PROBE_TIMEOUT_MS = 1_500;
/** A server can be restarted with another slot count; ask again after this long. */
const RECHECK_MS = 5 * 60_000;

const known = new Map<string, { slots: number; at: number }>();
const probing = new Set<string>();

const originOf = (apiUrl: string) => {
  try { return new URL(apiUrl).origin; } catch { return apiUrl; }
};

/** The server root that llama.cpp serves /props from: the API base without its trailing `/v1`. */
export function serverRoot(apiUrl: string): string {
  const url = new URL(apiUrl);
  const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${url.origin}${path}`;
}

/** The slots a /props reply allows overlapping: at least 1, at most MAX_DETECTED_SLOTS. */
export function slotsFromProps(body: unknown): number {
  const total = body && typeof body === "object" ? (body as { total_slots?: unknown }).total_slots : undefined;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 2) return DEFAULT_SLOTS;
  if (total === LLAMA_AUTO_SLOTS) return DEFAULT_SLOTS;
  return Math.min(total, MAX_DETECTED_SLOTS);
}

/** Asks the server at `apiUrl` for its slot count and remembers the answer for its address; any failure (not
 * llama.cpp, refused key, timeout, unreadable reply) remembers the default. Never throws. */
export async function probeLocalServerSlots(apiUrl: string, apiKey?: string, fetchImpl: typeof fetch = fetch): Promise<number> {
  let slots = DEFAULT_SLOTS;
  try {
    const response = await fetchImpl(`${serverRoot(apiUrl)}/props`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.ok) slots = slotsFromProps(await response.json());
  } catch {
    slots = DEFAULT_SLOTS;
  }
  known.set(originOf(apiUrl), { slots, at: Date.now() });
  return slots;
}

/** The slots to use for the server at `apiUrl` right now: what it last reported, or one until it has answered. Starts a
 * background probe when there is no fresh answer; never waits for it. Tests read the remembered value only. */
export function localServerSlots(apiUrl: string, apiKey?: string): number {
  const key = originOf(apiUrl);
  const entry = known.get(key);
  if ((!entry || Date.now() - entry.at > RECHECK_MS) && !probing.has(key) && process.env.VITEST === undefined) {
    probing.add(key);
    void probeLocalServerSlots(apiUrl, apiKey).finally(() => probing.delete(key));
  }
  return entry?.slots ?? DEFAULT_SLOTS;
}
