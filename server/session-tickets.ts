// Single-use tickets for a connection a browser can't send a bearer to: the event stream, or MausBot's browser link. Only
// the sha256 of a ticket is kept. The gate redeems each only on its own path (request-auth.ts).
import { createHash, randomBytes } from "node:crypto";

import { LINK_LIMITS } from "../shared/browser-link.ts";

export const STREAM_TICKET_TTL_MS = 5 * 60_000;
export const MAX_STREAM_TICKETS_PER_SESSION = 5;

export type TicketPurpose = "events" | "extension-link";
const TICKETS: Record<TicketPurpose, { prefix: string; ttlMs: number; perSession: number }> = {
  events: { prefix: "omb_tick_", ttlMs: STREAM_TICKET_TTL_MS, perSession: MAX_STREAM_TICKETS_PER_SESSION },
  "extension-link": { prefix: "omb_link_", ttlMs: LINK_LIMITS.ticketMs, perSession: LINK_LIMITS.ticketsPerSession },
};
/** `tokenHash`: the session's, so a link ticket presented after its session ended can still say why. */
export type Ticket = { sessionId: string; purpose: TicketPurpose; tokenHash: string; installation?: string; expiresAt: number };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export class SessionTickets {
  private readonly tickets = new Map<string, Ticket>();
  private readonly now: () => number;
  constructor(now: () => number) { this.now = now; }

  /** A new ticket of `purpose` for the session; the oldest of its tickets for that purpose goes past the limit. */
  issue(session: { id: string; tokenHash: string } | { id: string; tokenHash?: undefined }, purpose: TicketPurpose, bind?: { installation: string }): { ticket: string; expiresAt: number } {
    const rule = TICKETS[purpose];
    const mine = [...this.tickets].filter(([, t]) => t.sessionId === session.id && t.purpose === purpose).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (const [hash] of mine.slice(0, Math.max(0, mine.length - (rule.perSession - 1)))) this.tickets.delete(hash);
    const ticket = `${rule.prefix}${randomBytes(24).toString("base64url")}`;
    const expiresAt = this.now() + rule.ttlMs;
    this.tickets.set(sha256(ticket), { sessionId: session.id, purpose, tokenHash: session.tokenHash ?? "", ...(bind ? { installation: bind.installation } : {}), expiresAt });
    return { ticket, expiresAt };
  }

  /** The unexpired ticket of `purpose`, not spent. */
  peek(ticket: string, purpose: TicketPurpose): Ticket | null {
    const entry = this.tickets.get(sha256(ticket));
    return entry && entry.purpose === purpose && entry.expiresAt > this.now() ? entry : null;
  }

  /** The ticket of `purpose`, whatever its age, spent only when `spend` says so. */
  take(ticket: string, purpose: TicketPurpose, spend: (entry: Ticket) => boolean): Ticket | null {
    const hash = sha256(ticket);
    const entry = this.tickets.get(hash);
    if (!entry || entry.purpose !== purpose) return null;
    if (spend(entry)) this.tickets.delete(hash);
    return entry;
  }

  /** Expired tickets go. */
  prune(): void {
    const now = this.now();
    for (const [hash, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(hash);
  }

  /** A session ended: its event-stream tickets go; a link ticket stays until it expires, so presenting it can say why. */
  sessionGone(sessionId: string): void {
    for (const [hash, ticket] of this.tickets) if (ticket.sessionId === sessionId && ticket.purpose === "events") this.tickets.delete(hash);
  }
}
