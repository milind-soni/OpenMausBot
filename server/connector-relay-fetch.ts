// The connector bridge's request to the harness (connector-proxy.ts). A call can wait there on the person's approval
// card for up to OUTBOUND_HOLD_MS (9 minutes) before any answer comes back, and the bridge allows it 10 minutes. Node's
// own fetch gives up on an answer whose headers have not come after 300 s ("fetch failed"), so a card answered after
// five minutes reached a call that had already failed. Here the connection may stay quiet as long as the call may last.
import type { Agent } from "undici";

const agents = new Map<number, Agent>();
let undici: typeof import("undici")["default"] | null | undefined;

/** fetch whose answer may take up to `quietMs` to start and between its parts. Should undici not load, Node's own fetch
 * still carries the call, with its 300 s limit, rather than every app call failing. */
export async function relayFetch(url: string, init: RequestInit, quietMs: number): Promise<Response> {
  if (undici === undefined) undici = await import("undici").then((loaded) => loaded.default, () => null);
  if (!undici) return fetch(url, init);
  const { Agent: UndiciAgent, fetch: undiciFetch } = undici;
  let agent = agents.get(quietMs);
  if (!agent) {
    agent = new UndiciAgent({ headersTimeout: quietMs, bodyTimeout: quietMs });
    agents.set(quietMs, agent);
  }
  return undiciFetch(url, { ...init, dispatcher: agent } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
}
