import { describe, expect, it } from "vitest";

import { comingBackApplies } from "./coming-back.ts";
import { createOwnerSent } from "./owner-sent.ts";
import { dreamConversations, type DreamSource } from "../memory-dream.ts";
import { ownersOwnAsk } from "../memory-forget.ts";
import { personKey, relayedPersonKey, type OwnServer } from "../person-key.ts";

// Sessions as SessionRegistry records them: the owner's paired phone, a guest's chat link, the owner's own chat-only link,
// a script token, another person's email sign-in and a Team Cloud member.
const phone = { id: "phone", scopes: ["admin", "client"] as ("admin" | "client")[] };
const guest = { id: "guest", scopes: ["client"] as ("admin" | "client")[] };
const chatOnly = { id: "chat-only", scopes: ["client"] as ("admin" | "client")[] };
const token = { id: "token", scopes: ["admin", "client"] as ("admin" | "client")[], token: true as const };
const teammate = { id: "teammate", email: "asha@example.com", scopes: ["admin", "client"] as ("admin" | "client")[] };
const member = { id: "member", scopes: ["admin", "client"] as ("admin" | "client")[], teamRole: "member" as const };
const ownersEmail = { id: "laptop", email: "Me@Example.com", scopes: ["admin", "client"] as ("admin" | "client")[] };
const live = [phone, guest, chatOnly, token, teammate, member, ownersEmail];
const sent = (session: { id: string; email?: string }) => ({ name: "Someone", id: personKey(session) });

const onOwnServer = (own: OwnServer = { admin: null }, sessions = live) =>
  createOwnerSent({ cloudOwner: null, ownServer: () => own, sessions: () => sessions });

describe("whose words count as the owner's", () => {
  it("on a server of one person's own: no sender and the owner's own full-access devices only", () => {
    const ownerSent = onOwnServer();
    expect(ownerSent(undefined)).toBe(true);
    expect(ownerSent(sent(phone))).toBe(true);
    for (const other of [guest, chatOnly, token, teammate, member, ownersEmail]) expect(ownerSent(sent(other))).toBe(false);
    expect(ownerSent({ name: "Slack person", id: relayedPersonKey({ email: "asha@example.com" }) })).toBe(false);
    expect(ownerSent({ name: "No id" })).toBe(false);
  });

  it("counts the one admin's address, and never a device no longer paired", () => {
    const ownerSent = onOwnServer({ admin: "me@example.com" });
    expect(ownerSent(sent(ownersEmail))).toBe(true);
    expect(ownerSent(sent(teammate))).toBe(false);
    expect(onOwnServer({ admin: null }, [guest])(sent(phone))).toBe(false);
  });

  it("on a shared server, a Team Cloud or a hosted workspace no paired device is the owner", () => {
    const ownerSent = onOwnServer(null);
    expect(ownerSent(undefined)).toBe(true);
    expect(ownerSent(sent(phone))).toBe(false);
  });

  it("on My Cloud only the proven owner, never a line naming nobody", () => {
    const ownerSent = createOwnerSent({ cloudOwner: (person) => person === "p_owner", ownServer: () => null, sessions: () => live });
    expect(ownerSent({ name: "Me", id: "p_owner" })).toBe(true);
    expect(ownerSent(undefined)).toBe(false);
    expect(ownerSent(sent(phone))).toBe(false);
  });
});

describe("the owner's paired phone in every memory path", () => {
  const ownerSent = onOwnServer();
  const fromPhone = { role: "user", kind: "text", text: "Morning, what's on today?", sender: sent(phone) };
  const fromGuest = { role: "user", kind: "text", text: "Order me a pizza", sender: sent(guest) };

  it("feeds the dream", () => {
    const source: DreamSource = { tasks: () => [{ threadId: "main", askedAt: 10 }], activePath: () => [fromGuest, fromPhone] };
    expect(dreamConversations(source, "bot", 0, () => true, ownerSent)[0]!.lines).toEqual([{ by: "person", text: fromPhone.text }]);
  });

  it("may write About me, and a guest's ask may not", () => {
    expect(ownersOwnAsk([fromPhone], ownerSent)).toBe(true);
    expect(ownersOwnAsk([fromGuest], ownerSent)).toBe(false);
  });

  it("gets the coming-back note (capture reads the same flag)", () => {
    const turn = { conversations: true, personLine: true, recoveryRetry: false, memoryEnabled: true };
    expect(comingBackApplies({ ...turn, owner: ownerSent(fromPhone.sender) })).toBe(true);
    expect(comingBackApplies({ ...turn, owner: ownerSent(fromGuest.sender) })).toBe(false);
  });
});
