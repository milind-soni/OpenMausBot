import { describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

import { teamSetupMascotExpression } from "./team-setup-look.ts";
import { TeamSetupRequestService } from "./team-setup-requests.ts";
import { hasTeamAuthority } from "./peer-roster.ts";
import { DATA_DIR } from "./config.ts";
import { Store, type BotRecord, type OptionCardData } from "./store.ts";
import type { TeamSetupRequest, TeamSetupResult } from "../shared/team-setup.ts";
import type { DirectApply } from "./direct-apply.ts";

function harness() {
  const bots: BotRecord[] = [];
  const messages: Array<{ id: string; role?: string; card?: OptionCardData }> = [];
  const bot = (id: string, overrides: Partial<BotRecord> = {}) => {
    const value: BotRecord = {
      id, threadId: `${id}-thread`, name: id, title: "", description: "", soul: "", section: "Work",
      notifications: true, color: "blue", unread: false, createdAt: 1, resumeCursors: {},
      modelSelection: { instanceId: "claude", model: "sonnet" }, ...overrides,
    };
    bots.push(value);
    return value;
  };
  const chief = bot("Clive", { chiefOfStaff: true });
  const peer = bot("Ada", { mascotBody: "cursor", mascotExpression: "idle", avatarUrl: "/api/attachments/face.png" });
  const apply = vi.fn((request: TeamSetupRequest): TeamSetupResult => {
    const result: TeamSetupResult = {
      state: "applied", newTeams: request.newTeams, bots: request.operations.map((op) => {
        const target = bots.find((item) => item.id === op.botId) ?? bot(op.botId);
        Object.assign(target, op.fields);
        return { id: target.id, name: target.name, action: op.action === "create" ? "created" : "updated" };
      }),
    };
    chief.lastTeamSetupReceipt = { requestId: request.requestId, result };
    return result;
  });
  const store = {
    bots, bot: (id: string) => bots.find((item) => item.id === id), messagesFor: () => messages,
    appendMessage: (_thread: string, input: { card: OptionCardData }) => {
      const message = { id: `message-${messages.length}`, card: input.card };
      messages.push(message);
      return message;
    },
    patchMessage: (_thread: string, id: string, patch: { card: OptionCardData }) => {
      const message = messages.find((item) => item.id === id);
      if (!message) return null;
      Object.assign(message, patch);
      return message;
    },
    applyTeamSetup: apply,
    patchBot: (id: string, patch: Partial<BotRecord>) => Object.assign(bots.find((item) => item.id === id)!, patch),
  };
  const autoApply = vi.fn((): DirectApply | null => "full-access");
  const service = new TeamSetupRequestService({
    store, teams: () => ["", "Work"], maxBots: 100, hasTeamAuthority,
    canPersist: () => ({ ok: true }), ownsThread: () => true, targetBusy: () => false,
    deleteBot: async () => {}, deletionRefusal: () => null, autoApply,
    validateModel: () => null,
  });
  const submit = (operations: unknown[]) => service.submit({
    botId: chief.id, threadId: chief.threadId, plan: { reason: "The teammate picked its look", operations },
  });
  return { service, chief, peer, submit, apply };
}

describe("team setup applies a chosen built-in look", () => {
  it("applies Ghost and Working from the teammate's pick, keeps a custom picture, and Undo restores the earlier look", async () => {
    const h = harness();
    const response = await h.submit([{
      action: "update", botId: h.peer.id, fields: { mascotBody: "Ghost", mascotExpression: "Working" },
    }]);
    expect(response).toMatchObject({ applied: true, state: "applied" });
    expect(response.detail).toContain("Mascot body");
    expect(response.detail).toContain("obj-ghost");
    expect(response.detail).toContain("working");
    expect(h.peer).toMatchObject({
      mascotBody: "obj-ghost", mascotExpression: "working", avatarUrl: "/api/attachments/face.png",
    });
    expect(await h.service.undo({ botId: h.chief.id, threadId: h.chief.threadId, requestId: response.requestId }))
      .toMatchObject({ state: "undone" });
    expect(h.peer).toMatchObject({
      mascotBody: "cursor", mascotExpression: "idle", avatarUrl: "/api/attachments/face.png",
    });
  });

  it("refuses a look that is not a built-in body or expression", () => {
    const h = harness();
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Bad look", operations: [{ action: "update", botId: h.peer.id, fields: { mascotBody: "not-a-body" } }] },
    })).toThrow(/mascotBody must be a built-in body/);
    expect(() => h.service.propose({
      botId: h.chief.id, threadId: h.chief.threadId,
      plan: { reason: "Bad look", operations: [{ action: "update", botId: h.peer.id, fields: { mascotExpression: "sparkling" } }] },
    })).toThrow(/mascotExpression must be/);
  });

  it("refuses expression names that only exist on Object.prototype", () => {
    for (const value of ["constructor", "toString", "__proto__"]) {
      expect(() => teamSetupMascotExpression(value)).toThrow(/mascotExpression must be/);
    }
    expect(teamSetupMascotExpression("deadpan")).toBe("idle");
  });

  it("writes the chosen look onto a bot created by team setup and leaves its picture unset", () => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    const store = new Store(() => ({ instanceId: "claude", model: "sonnet" }));
    const chief = store.createBot({ name: "Clive" });
    store.patchBot(chief.id, { chiefOfStaff: true });
    store.applyTeamSetup({
      version: 1, requestId: "setup-look", botId: chief.id, threadId: chief.threadId, reason: "Picked look",
      createdAt: 1, requesterRevision: "fixture", newTeams: [],
      operations: [{
        action: "create", botId: "mira", threadId: "mira-thread",
        fields: {
          name: "Mira", title: "Research", soul: "Find sources.",
          modelSelection: { instanceId: "claude", model: "sonnet" },
          mascotBody: "obj-ghost", mascotExpression: "working",
        },
      }],
    });
    expect(store.bot("mira")).toMatchObject({ mascotBody: "obj-ghost", mascotExpression: "working" });
    expect(store.bot("mira")?.avatarUrl ?? null).toBeNull();
  });
});
