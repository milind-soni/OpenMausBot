import { describe, expect, it } from "vitest";

import type { ConnectorCardData } from "../../shared/connector-card.ts";
import type { McpChangeRequest } from "../../shared/mcp-request.ts";
import type { OptionCardData } from "../../shared/wire.ts";
import type { SkillRequestCardData } from "../../shared/skill-request.ts";
import type { Coordinator } from "../coordinator.ts";
import type { Store } from "../store.ts";
import { anyCardLive, resumableCards, retireCard } from "./resumable-cards.ts";

const request: McpChangeRequest = { requestId: "r1", botId: "kiwi", threadId: "t1", action: "enable", name: "linear", targetHash: "0".repeat(64) };
const card = (extra: Partial<OptionCardData> = {}, mcp: Partial<McpChangeRequest> = {}): OptionCardData => ({
  title: "Turn on linear?", subtitle: "https://mcp.linear.app/mcp", options: ["Turn on", "Cancel"], requestId: "r1", tool: "mcp_server",
  ...extra, mcpRequest: { ...request, ...mcp },
});
const waitsOn = (one: OptionCardData) =>
  resumableCards({ activePath: () => [{ id: "m1", at: 10, role: "bot", kind: "options", card: one }] } as unknown as Pick<Store, "activePath">, "t1", 0);

describe("resumableCards", () => {
  it("resumableCards waits on an open mcpRequest card", () => {
    expect(waitsOn(card())).toEqual([{ id: "m1", waits: "MCP server decision: Turn on linear?" }]);
    expect(waitsOn(card({ answered: "allow" }, { result: { state: "applied", text: "Turned on." } })), "answered, not yet handed to the turn").toHaveLength(1);
    expect(waitsOn(card({ answered: "allow" }, { result: { state: "applied", text: "Turned on." }, resumed: true }))).toEqual([]);
    expect(waitsOn(card({ answered: "unavailable", dismissed: true })), "closed by Stop").toEqual([]);
    expect(waitsOn(card({ expired: true, options: [] })), "superseded").toEqual([]);
  });

  it("keeps a manual skill decision live until the turn hears it, but not an automatic receipt", () => {
    const request: SkillRequestCardData = {
      version: 1, requestId: "skill-1", botId: "kiwi", threadId: "t1", stagedId: "stage-1",
      action: "create", name: "review", gist: "", warnings: [], createdAt: 1,
    };
    const skill = (extra: Partial<OptionCardData> = {}, resumed?: boolean): OptionCardData => ({
      title: "Enable review?", subtitle: "", options: ["Enable", "Deny"], requestId: request.requestId, tool: "stage_skill",
      ...extra, skillRequest: { ...request, ...(resumed ? { resumed } : {}) },
    });
    expect(waitsOn(skill())).toEqual([{ id: "m1", waits: "skill decision: Enable review?" }]);
    expect(waitsOn(skill({ answered: "allow", options: [] }))).toHaveLength(1);
    expect(waitsOn(skill({ answered: "deny", dismissed: true, options: [] }))).toHaveLength(1);
    expect(waitsOn(skill({ answered: "allow", options: [] }, true))).toEqual([]);
    expect(waitsOn(skill({ answered: "allow", autoApplied: true, options: [] }))).toEqual([]);
    expect(waitsOn(skill({ answered: "unavailable", dismissed: true }))).toEqual([]);
    const review: OptionCardData = { ...skill(), skillRequest: { ...request, postTurnReview: true } };
    expect(waitsOn(review)).toEqual([]);
    expect(waitsOn({ ...review, answered: "allow" })).toEqual([]);
    expect(waitsOn({ ...review, answered: "deny", dismissed: true })).toEqual([]);
  });

  it("waits on an MCP Sign in card the person set aside until the bot hears it, never on one a newer card replaced", () => {
    const signIn = (extra: Partial<ConnectorCardData>) => resumableCards({ activePath: () => [{ id: "m2", at: 10, role: "bot", kind: "connector",
      connector: { source: "mcp", slug: "linear", label: "Linear", description: "", status: "required", resumeKey: "mcp-1", ...extra } }] } as unknown as Pick<Store, "activePath">, "t1", 0);
    expect(signIn({})).toEqual([{ id: "m2", waits: "connect Linear" }]);
    expect(signIn({ dismissed: true }), "Not now before the turn parked").toEqual([{ id: "m2", waits: "connect Linear" }]);
    expect(signIn({ dismissed: true, resumed: true })).toEqual([]);
    expect(signIn({ dismissed: true, superseded: true }), "a newer card for the same server").toEqual([]);
    const app = resumableCards({ activePath: () => [{ id: "m3", at: 10, role: "bot", kind: "connector",
      connector: { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "k-1", dismissed: true } }] } as unknown as Pick<Store, "activePath">, "t1", 0);
    expect(app, "an app's card set aside waits on nothing, as before").toEqual([]);
  });

  const secret = (extra: Record<string, unknown>) => ({ id: "s1", at: 10, role: "bot", kind: "secret", secret: { label: "Mailbox password", ...extra } });
  const signIn = (extra: Record<string, unknown>) => ({ id: "s2", at: 10, role: "bot", kind: "signin", signIn: { site: "example.com", ...extra } });
  const oneRow = (row: unknown) => ({ activePath: () => [row], messagesFor: () => [row] }) as unknown as Pick<Store, "activePath" | "messagesFor">;

  it("a stopped or replaced card waits on nobody, and a saved or declined one waits until the turn hears it", () => {
    expect(resumableCards(oneRow(secret({})), "t1", 0)).toEqual([{ id: "s1", waits: "provide Mailbox password" }]);
    expect(resumableCards(oneRow(secret({ provided: true })), "t1", 0), "saved, not yet heard").toHaveLength(1);
    expect(resumableCards(oneRow(secret({ dismissed: true })), "t1", 0), "declined, not yet heard").toHaveLength(1);
    expect(resumableCards(oneRow(secret({ provided: true, resumed: true })), "t1", 0)).toEqual([]);
    expect(resumableCards(oneRow(secret({ superseded: true })), "t1", 0)).toEqual([]);
    expect(resumableCards(oneRow(secret({ stopped: true })), "t1", 0)).toEqual([]);
    expect(resumableCards(oneRow(signIn({ stopped: true })), "t1", 0)).toEqual([]);
    expect(resumableCards(oneRow(signIn({ superseded: true })), "t1", 0)).toEqual([]);
  });

  it("tells a parked turn with a card left to wait on from one with none", () => {
    expect(anyCardLive(oneRow(secret({})), "t1", ["s1"])).toBe(true);
    expect(anyCardLive(oneRow(secret({ superseded: true })), "t1", ["s1"])).toBe(false);
    expect(anyCardLive(oneRow(secret({ stopped: true })), "t1", ["s1"])).toBe(false);
    expect(anyCardLive(oneRow(secret({})), "t1", ["gone"]), "a card that no longer exists").toBe(false);
  });

  describe("a card whose answer the bot got another way", () => {
    const asked = { id: "asked", status: "waiting", cards: ["s1"], sourceMessageId: "line-1" };
    const nextLine = { id: "next", status: "source", sourceMessageId: "line-2" };
    const retire = (nodes: object[], { children = [], others = [] }: { children?: object[]; others?: object[] } = {}) => {
      const row = secret({});
      const released: string[] = [];
      const store = { messagesFor: () => [row, ...others] } as unknown as Pick<Store, "messagesFor">;
      const coordinator = { inThread: () => nodes, children: () => children, releaseParked: (id: string) => { released.push(id); } } as unknown as Pick<Coordinator, "inThread" | "children" | "releaseParked">;
      retireCard(store, coordinator, "t1", "s1", () => { Object.assign(row.secret, { superseded: true }); });
      return { retired: "superseded" in row.secret, released };
    };

    it("ends the person's own request that waited on it while their next line runs", () => {
      expect(retire([asked, nextLine])).toEqual({ retired: true, released: ["asked"] });
      expect(retire([asked, { ...nextLine, status: "running" }]), "that line's turn runs again").toEqual({ retired: true, released: ["asked"] });
      expect(retire([nextLine]), "nothing waits on it").toEqual({ retired: true, released: [] });
    });

    it("leaves a request that waits on another card too waiting on that one", () => {
      expect(retire([{ ...asked, cards: ["s1", "s2"] }, nextLine], { others: [signIn({})] })).toEqual({ retired: true, released: [] });
    });

    it("stays while a turn still needs its answer", () => {
      const kept = { retired: false, released: [] };
      expect(retire([{ ...asked, parentId: "chief", sourceMessageId: undefined }, nextLine]), "work a bot handed on").toEqual(kept);
      expect(retire([asked, nextLine], { children: [{ id: "handed" }] }), "a request with work handed on").toEqual(kept);
      expect(retire([asked, { id: "routine", status: "source" }]), "a routine's turn").toEqual(kept);
      expect(retire([asked, { id: "work", status: "running", parentId: "chief" }]), "handed-on work's turn").toEqual(kept);
      expect(retire([{ ...asked, sourceMessageId: undefined }, { id: "room", status: "source" }]), "a room").toEqual(kept);
    });
  });
});
