import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { WireBot } from "../../shared/wire.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { privateUntilShared } from "../new-bot-sharing.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type BotRecord } from "../store.ts";
import { createBotDuplicateRoutes, type BotDuplicateRouteDeps } from "./bot-duplicate.ts";
import { PASS, type RouteContext } from "./table.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const HERE: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const TEAM_ADMIN = { kind: "session", via: "bearer", scopes: ["admin", "client"], session: { id: "s", email: "ada@example.com", label: "Ada's phone", membershipAuthority: "team" } } as unknown as RequestAuth;

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

function fixture(extra: Partial<BotDuplicateRouteDeps> = {}) {
  const store = new Store(() => sonnet);
  const source = store.createBot({ name: "Ledger" });
  const handler = createBotDuplicateRoutes({
    store, maxWorkspaceBots: 100, hostedModels: null, hostedWorkspace: false, paused: () => false,
    wireBot: (record: BotRecord) => record as unknown as WireBot, sees: () => true, ...extra,
  });
  const duplicate = async (auth: RequestAuth = HERE) => {
    const sent: Array<{ status: number; body: any }> = [];
    const path = `/api/bots/${source.id}/duplicate`;
    const out = await handler({
      req: { headers: {} } as unknown as IncomingMessage, res: {} as ServerResponse, url: new URL(path, "http://localhost"), path, method: "POST", auth,
      json: ((_res: ServerResponse, status: number, body: unknown) => { sent.push({ status, body }); }) as RouteContext["json"],
      readBody: (async () => ({})) as RouteContext["readBody"],
    });
    expect(out).not.toBe(PASS);
    return sent[0]!;
  };
  return { store, source, duplicate };
}

describe("POST /api/bots/:id/duplicate", () => {
  it.each<[ApprovalMode, boolean, ApprovalMode]>([
    ["ask", false, "ask"], ["edits", false, "edits"], ["auto", false, "auto"], ["full", false, "full"], ["custom", false, "ask"], ["full", true, "ask"],
  ])("copies the approval level %s (hosted workspace: %s) as %s", async (level, hostedWorkspace, copied) => {
    const { store, source, duplicate } = fixture({ hostedWorkspace });
    store.patchBot(source.id, { approvalMode: level, autoApprove: level === "auto" });
    const { status, body } = await duplicate();
    expect(status).toBe(201);
    expect(store.bot(body.bot.id)).toMatchObject({ approvalMode: copied, autoApprove: copied === "auto" });
  });

  it("records the Team Cloud admin who made the copy, so the copy is theirs to see", async () => {
    const { store, duplicate } = fixture();
    store.newBotSharing = privateUntilShared;
    const { status, body } = await duplicate(TEAM_ADMIN);
    expect(status).toBe(201);
    const copy = store.bot(body.bot.id)!;
    expect(copy.createdBy).toBe("ada@example.com");
    expect(copy.visibility).toEqual({ people: ["ada@example.com"] });
  });

  it("refuses whoever the team's rules keep from making bots, before a bot exists", async () => {
    const refusal = { error: "Only admins make bots here.", code: "rule" } as unknown as ReturnType<NonNullable<BotDuplicateRouteDeps["makeRefusal"]>>;
    const { store, duplicate } = fixture({ makeRefusal: () => refusal });
    expect(await duplicate(TEAM_ADMIN)).toEqual({ status: 403, body: refusal });
    expect(store.bots).toHaveLength(1);
  });

  it("says who can raise the bot limit where a server's operator can", async () => {
    const full = fixture({ maxWorkspaceBots: 1, botLimitRaisable: true });
    expect(await full.duplicate()).toMatchObject({ status: 409, body: { error: expect.stringContaining("OMB_MAX_WORKSPACE_BOTS") } });
  });
});
