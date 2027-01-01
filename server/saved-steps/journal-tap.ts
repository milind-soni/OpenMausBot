import { slimResponse, type JournalEntry } from "./driver-wire.ts";

export const COMPUTER_JOURNAL_PATH = "/api/internal/computer/journal";

export function journalUrl(controlUrl: string): string {
  return new URL(COMPUTER_JOURNAL_PATH, controlUrl).href;
}

/** The journal a bridge posts to when only the Skill Burger records the turn; a Local VM's bridge names its place. */
export function deskJournalUrl(controlUrl: string, place?: "vm"): string {
  const url = new URL(COMPUTER_JOURNAL_PATH, controlUrl);
  url.searchParams.set("for", "desk");
  if (place) url.searchParams.set("place", place);
  return url.href;
}

/** The journal a bridge posts to for its `OMB_COMPUTER_JOURNAL` value: "1" for saved steps, "desk" for the Skill Burger only. */
export function bridgeJournal(mode: string | undefined, control: { url?: string; token?: string }, place?: "vm"): { url: string; token: string } | null {
  if (!control.url || !control.token) return null;
  if (mode === "1" && !place) return { url: journalUrl(control.url), token: control.token };
  if (mode === "desk") return { url: deskJournalUrl(control.url, place), token: control.token };
  return null;
}

export function postJournal(url: string, token: string, fetchImpl: typeof fetch = fetch) {
  return (entry: JournalEntry, signal: AbortSignal, arrivedAt: number): Promise<unknown> => {
    const target = new URL(url);
    target.searchParams.set("arrived", String(arrivedAt));
    return fetchImpl(target.href, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(entry),
      signal,
    }).then((response) => response.body?.cancel());
  };
}

function parse(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createJournalTap(options: {
  /** `arrivedAt`: when the agent sent the call. */
  post: (entry: JournalEntry, signal: AbortSignal, arrivedAt: number) => Promise<unknown>;
  timeoutMs?: number;
}): { request(line: string, arrivedAt?: number): void; leaveOut(id: unknown): void; response(line: string): Promise<void> } {
  const timeoutMs = options.timeoutMs ?? 1000;
  const pending = new Map<string | number, { arrivedAt: number; call: { tool: string; arguments: Record<string, unknown> } }>();
  return {
    leaveOut(id) {
      if (typeof id === "string" || typeof id === "number") pending.delete(id);
    },
    request(line, arrivedAt = Date.now()) {
      const frame = parse(line);
      if (!frame || frame.method !== "tools/call" || (typeof frame.id !== "string" && typeof frame.id !== "number")) return;
      const params = frame.params as { name?: unknown; arguments?: unknown } | undefined;
      if (typeof params?.name !== "string") return;
      const args = params.arguments;
      pending.set(frame.id, { arrivedAt, call: {
        tool: params.name,
        arguments: typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
      } });
    },
    async response(line) {
      const frame = parse(line);
      if (!frame || frame.method !== undefined || (typeof frame.id !== "string" && typeof frame.id !== "number")) return;
      const asked = pending.get(frame.id);
      if (!asked) return;
      pending.delete(frame.id);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const posted = Promise.resolve(options.post({ ...asked.call, result: slimResponse(frame) }, controller.signal, asked.arrivedAt));
        const expired = new Promise<void>((resolve) => {
          timer = setTimeout(() => { controller.abort(); resolve(); }, timeoutMs);
        });
        await Promise.race([posted, expired]);
      } catch {
        // A slow or failed journal must never hold back the engine's reply.
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
