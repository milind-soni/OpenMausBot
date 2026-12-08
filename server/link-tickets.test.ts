import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LINK_LIMITS } from "../shared/browser-link.ts";
import { SessionRegistry } from "./sessions.ts";

const INSTALLATION = "mbx_AAAAAAAAAAAAAAAAAAAAAA";
let dir: string;
let clock: number;
let sessions: SessionRegistry;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-link-tickets-"));
  clock = 1_700_000_000_000;
  sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
});
afterEach(() => { sessions.close(); rmSync(dir, { recursive: true, force: true }); });

const mausbot = () => sessions.issue({ label: "MausBot (Chrome)", scopes: ["client"], installation: INSTALLATION }).session;

describe("tickets by purpose", () => {
  it("a link ticket opens only a link, carries its installation, and is spent once", () => {
    const { id } = mausbot();
    const { ticket, expiresAt } = sessions.issueTicket(id, "extension-link", { installation: INSTALLATION });
    expect(ticket).toMatch(/^omb_link_/);
    expect(expiresAt).toBe(clock + LINK_LIMITS.ticketMs);
    expect(sessions.redeemTicket(ticket, "events")).toBeNull();
    expect(sessions.redeemStreamTicket(ticket)).toBeNull();
    expect(sessions.ticketOwner(ticket)).toBeNull();
    expect(sessions.redeemTicket(ticket, "extension-link")).toMatchObject({ session: { id }, installation: INSTALLATION });
    expect(sessions.redeemTicket(ticket, "extension-link")).toBeNull();
  });

  it("a stream ticket opens no link", () => {
    const { id } = mausbot();
    const { ticket } = sessions.issueStreamTicket(id);
    expect(sessions.redeemTicket(ticket, "extension-link")).toBeNull();
    expect(sessions.redeemStreamTicket(ticket)?.id).toBe(id);
  });

  it("lasts 60 seconds, two at a time per session, without renewing the session", () => {
    const { id } = mausbot();
    const before = sessions.record(id)!.expiresAt;
    const first = sessions.issueTicket(id, "extension-link").ticket;
    const second = sessions.issueTicket(id, "extension-link").ticket;
    const third = sessions.issueTicket(id, "extension-link").ticket;
    expect(sessions.redeemTicket(first, "extension-link")).toBeNull();
    expect(sessions.redeemTicket(second, "extension-link")).not.toBeNull();
    clock += LINK_LIMITS.ticketMs + 1;
    expect(sessions.redeemTicket(third, "extension-link")).toBeNull();
    expect(sessions.record(id)!.expiresAt).toBe(before);
  });

  it("says why a link ticket's session ended, and nothing for one whose session is live", () => {
    const { id } = mausbot();
    const live = sessions.issueTicket(id, "extension-link").ticket;
    expect(sessions.ticketEnd(live, "extension-link")).toBeNull();
    const revoked = sessions.issueTicket(id, "extension-link").ticket;
    sessions.revoke(id);
    expect(sessions.redeemTicket(revoked, "extension-link")).toBeNull();
    expect(sessions.ticketEnd(revoked, "extension-link")).toBe("session_revoked");
    expect(sessions.ticketEnd(revoked, "extension-link")).toBeNull();

    const removed = mausbot();
    const ticket = sessions.issueTicket(removed.id, "extension-link").ticket;
    sessions.revokeInstallation(INSTALLATION);
    expect(sessions.ticketEnd(ticket, "extension-link")).toBe("installation_removed");
  });

  it("tells each listener when a session ends, and why", () => {
    const ended: Array<[string, string]> = [];
    sessions.onSessionRevoked((id, reason) => ended.push([id, reason]));
    const one = mausbot(), two = mausbot();
    sessions.revoke(one.id);
    sessions.revokeInstallation(INSTALLATION);
    expect(ended).toEqual([[one.id, "session_revoked"], [two.id, "installation_removed"]]);
  });
});
