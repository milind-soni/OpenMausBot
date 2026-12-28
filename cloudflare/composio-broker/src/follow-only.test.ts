import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { brokerHarness, cloudGrant, GMAIL_TYPE, message, type Installation } from "./test-harness";
import { forgetTriggerTypes } from "./triggers";

let h: ReturnType<typeof brokerHarness>;

beforeEach(() => {
  forgetTriggerTypes();
  h = brokerHarness();
  vi.stubGlobal("fetch", h.composio.fetchImpl);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const FOLLOWED = "18f-followed-thread";
const OTHER = "18f-other-thread";

async function create(owner: Installation, accountId: string, conversations?: string[]) {
  const response = await h.call(owner, "/v1/triggers", {
    method: "POST",
    body: JSON.stringify({ slug: GMAIL_TYPE.slug, connectedAccountId: accountId, config: { query: "subject:order" }, conversations }),
  });
  return { response, body: await response.json() as { triggerId: string; error?: string } };
}

async function withTrigger(conversations: string[] | undefined = [FOLLOWED]) {
  const owner = await h.install();
  const accountId = h.account(owner);
  const { response, body } = await create(owner, accountId, conversations);
  expect(response.status).toBe(201);
  return { owner, accountId, triggerId: body.triggerId };
}

const follow = (owner: Installation, triggerId: string, conversations: unknown) =>
  h.call(owner, `/v1/triggers/${triggerId}/follow`, { method: "PUT", body: JSON.stringify({ conversations }) });

const mail = (owner: Installation, triggerId: string, data: Record<string, unknown>, id?: string) =>
  h.deliver(message(triggerId, owner.userId, { subject: "Re: hello", ...data }, id));

const followedRows = () => h.d1.rows<{ hash: string }>("SELECT * FROM followed_conversations");

describe("follow-only triggers", () => {
  it("drops mail outside the followed conversations without a trace", async () => {
    h.env.CLOUD_ADMIN_URL = "https://cloud-admin.test";
    const admin: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).hostname === "cloud-admin.test") { admin.push(String(input)); return Response.json({}, { status: 202 }); }
      return h.composio.fetchImpl(input, init);
    });
    const { owner, triggerId } = await withTrigger();
    await h.call(owner, "/v1/installation/cloud", { method: "PUT", body: JSON.stringify({ grant: cloudGrant("omb-machine-1") }) });
    vi.mocked(console.log).mockClear();
    vi.mocked(console.warn).mockClear();
    for (const data of [{ thread_id: OTHER }, {}, { thread_id: 42 }]) expect((await mail(owner, triggerId, data)).status).toBe(200);
    await Promise.all(h.background);
    expect(h.d1.rows("SELECT * FROM events")).toEqual([]);
    expect(h.d1.rows("SELECT * FROM app_event_days")).toEqual([]);
    expect(h.d1.rows("SELECT * FROM event_drops")).toEqual([]);
    expect(admin).toEqual([]);
    expect(console.log).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("queues mail in a followed conversation once", async () => {
    const { owner, triggerId } = await withTrigger();
    await mail(owner, triggerId, { thread_id: FOLLOWED }, "msg_1");
    await mail(owner, triggerId, { thread_id: FOLLOWED }, "msg_1");
    expect(h.queued(owner.id)).toHaveLength(1);
    await mail(owner, triggerId, { threadId: FOLLOWED }, "msg_2");
    expect(h.queued(owner.id)).toHaveLength(2);
  });

  it("never stores a conversation id as text", async () => {
    const { owner, triggerId } = await withTrigger();
    await mail(owner, triggerId, { thread_id: OTHER });
    expect(followedRows()).toHaveLength(1);
    const tables = h.d1.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
    const everything = JSON.stringify(tables.map(({ name }) => h.d1.rows(`SELECT * FROM ${name}`)));
    expect(everything).not.toContain(FOLLOWED);
    expect(everything).not.toContain(OTHER);
  });

  it("is filtered from the first moment", async () => {
    const { owner, triggerId } = await withTrigger([]);
    await mail(owner, triggerId, { thread_id: FOLLOWED });
    expect(h.queued()).toEqual([]);
  });

  it("replaces the whole list", async () => {
    const { owner, triggerId } = await withTrigger();
    expect((await follow(owner, triggerId, [OTHER, OTHER])).status).toBe(200);
    expect(followedRows()).toHaveLength(1);
    await mail(owner, triggerId, { thread_id: FOLLOWED });
    expect(h.queued()).toEqual([]);
    await mail(owner, triggerId, { thread_id: OTHER });
    expect(h.queued()).toHaveLength(1);
  });

  it("leaves another installation on the same trigger alone", async () => {
    const { owner, triggerId } = await withTrigger();
    const other = await h.install();
    h.d1.db.prepare("UPDATE installations SET shared_user_id = ? WHERE id = ?").run(owner.userId, other.id);
    expect((await create(other, h.composio.accounts[0].id)).body.triggerId).toBe(triggerId);
    await mail(owner, triggerId, { thread_id: OTHER });
    expect(h.queued(owner.id)).toEqual([]);
    expect(h.queued(other.id)).toHaveLength(1);
  });

  it("passes everything again after null, or a create without conversations", async () => {
    const { owner, accountId, triggerId } = await withTrigger();
    expect((await follow(owner, triggerId, null)).status).toBe(200);
    expect(followedRows()).toEqual([]);
    await mail(owner, triggerId, { thread_id: OTHER });
    expect(h.queued()).toHaveLength(1);
    await follow(owner, triggerId, [FOLLOWED]);
    await create(owner, accountId);
    expect(followedRows()).toEqual([]);
    await mail(owner, triggerId, { thread_id: OTHER });
    expect(h.queued()).toHaveLength(2);
  });

  it("takes 200 conversations of 200 characters and no more", async () => {
    const full = Array.from({ length: 200 }, (_, index) => String(index).padStart(200, "é"));
    const { owner, accountId, triggerId } = await withTrigger(full);
    expect(followedRows()).toHaveLength(200);
    for (const bad of [[...full, "x"], [""], ["x".repeat(201)], [42], "x"]) {
      expect((await follow(owner, triggerId, bad)).status).toBe(400);
    }
    expect((await create(owner, accountId, [...full, "x"])).response.status).toBe(400);
    expect((await follow(owner, triggerId, full)).status).toBe(200);
    expect(followedRows()).toHaveLength(200);
  });

  it("answers 404 for another installation's trigger", async () => {
    const { triggerId } = await withTrigger();
    const stranger = await h.install();
    expect((await follow(stranger, triggerId, null)).status).toBe(404);
    expect(followedRows()).toHaveLength(1);
  });

  it("answers 503 and creates nothing without FOLLOW_HASH_KEY", async () => {
    const { owner, accountId, triggerId } = await withTrigger(undefined);
    h.env.FOLLOW_HASH_KEY = undefined;
    const before = h.composio.calls.length;
    expect((await follow(owner, triggerId, [FOLLOWED])).status).toBe(503);
    const other = await h.install();
    expect((await create(other, h.account(other), [])).response.status).toBe(503);
    expect(h.composio.calls.slice(before).filter((call) => call.method === "POST")).toEqual([]);
    expect(h.d1.rows("SELECT * FROM trigger_bindings WHERE installation_id = ?", other.id)).toEqual([]);
    expect((await create(owner, accountId)).response.status).toBe(201);
  });

  it("an expired account is still reported on a filtered trigger", async () => {
    const { owner, accountId } = await withTrigger();
    await h.deliver({ type: "composio.connected_account.expired", data: { id: accountId, user_id: owner.userId } });
    expect(h.queued(owner.id)).toEqual([expect.objectContaining({ kind: "account_expired" })]);
  });

  it("erasing the installation removes the rows", async () => {
    const { owner } = await withTrigger();
    expect((await h.call(owner, "/v1/installation", { method: "DELETE" })).status).toBe(200);
    expect(followedRows()).toEqual([]);
  });
});
