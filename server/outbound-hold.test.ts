import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { connectorCallsIn, heldCallsIn } from "../shared/outbound.ts";
import type { Notification } from "../shared/notification.ts";
import { flushDecisionLog, readDecisions } from "./decision-log.ts";
import { ownWindowSendStarting } from "./own-window-sends.ts";
import { personKey } from "./person-key.ts";
import { selfHostedAppOwner, appToolForGrant, asksEveryTime, createOutboundHold, heldWithoutAsking, outboundFrame, sendsWithoutAsking, UNATTENDED_CANNOT_FETCH, type OutboundHold, type OutboundHoldDeps } from "./outbound-hold.ts";
import { SCRIPT_CANNOT_ASK, SCRIPT_CANNOT_FETCH, scriptThreadId } from "./routine-script-thread.ts";
import { CODE_SHOWN_MAX, OutboundRequestService } from "./outbound-requests.ts";

type HoldBot = Parameters<OutboundHold["hold"]>[0]["bot"];

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) {
    await flushDecisionLog(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

const calls = [{ slug: "GMAIL_SEND_EMAIL", arguments: { to: "ana@example.com", subject: "Hello" } }];

function setup(bot: HoldBot) {
  const dataDir = mkdtempSync(join(tmpdir(), "outbound-hold-"));
  dirs.push(dataDir);
  const appended: Array<{ threadId: string; message: { id: string; card?: Record<string, unknown> } & Record<string, unknown> }> = [];
  const patches: Array<{ threadId: string; messageId: string; patch: Record<string, unknown> }> = [];
  const activity: string[] = [];
  const notified: Array<Notification | null> = [];
  const store = {
    appendMessage: (threadId: string, message: Record<string, unknown>) => {
      const row = { ...message, id: `m${appended.length + 1}` };
      appended.push({ threadId, message: row });
      return row;
    },
    bot: (id: string) => (id === bot.id ? bot : undefined),
    messagesFor: (threadId: string) => appended.filter((entry) => entry.threadId === threadId).map((entry) => entry.message),
    patchMessage: (threadId: string, messageId: string, patch: Record<string, unknown>) => {
      patches.push({ threadId, messageId, patch });
      return null;
    },
    setActivity: (_botId: string, value: string) => {
      activity.push(`bot:${value}`);
      return null;
    },
    setTaskActivity: (_botId: string, _threadId: string, value: string) => {
      activity.push(`task:${value}`);
      return null;
    },
    taskByThread: () => ({ busy: true }),
  };
  const outboundRequests = new OutboundRequestService();
  const deps: OutboundHoldDeps = {
    store: store as unknown as OutboundHoldDeps["store"],
    dataDir,
    outboundRequests,
    holdMs: 1_000,
    personalAppScope: () => true,
    activeRoutineRunForThread: () => null,
    connectorThread: () => ({ group: undefined }),
    activeGroupTurnForBot: () => null,
    notify: (notification) => notified.push(notification),
  };
  const input = { bot, threadId: "t1", tool: "GMAIL_SEND_EMAIL", calls, opaque: false, fullAccess: false };
  return { hold: createOutboundHold(deps), deps, dataDir, appended, patches, activity, notified, outboundRequests, input };
}

const bot = (outbound: HoldBot["outbound"], notifications = true): HoldBot => ({ id: "b1", name: "Scout", color: "green", outbound, notifications });

/** One send as the relay makes it: the hold, then the check at dispatch. */
const send = async (held: ReturnType<typeof setup>, options: { fullAccess?: boolean; opaque?: boolean } = {}) => {
  const input = { ...held.input, ...options };
  const answer = await held.hold.hold({ ...input, active: () => true });
  if (answer.ok) held.hold.beforeDispatch({ ...input, approved: answer.approved });
  return answer;
};

describe("createOutboundHold", () => {
  it("Send without asking sends 40 in a day with no card and no refusal, and records each one", async () => {
    const held = setup(bot({ policy: "allow" }));
    for (let sent = 0; sent < 40; sent++) await expect(send(held)).resolves.toEqual({ ok: true, approved: false });
    expect(held.appended).toEqual([]);
    expect(held.notified).toEqual([]);

    await flushDecisionLog(held.dataDir);
    const rows = readDecisions(held.dataDir, 100);
    expect(rows).toHaveLength(40);
    expect(rows.every((row) => row.decision === "auto-approved" && row.source === "outbound" && row.rule === "allow")).toBe(true);
    expect(rows[0]).toMatchObject({ threadId: "t1", botId: "b1", botName: "Scout", tool: "GMAIL_SEND_EMAIL" });
  });

  it("ignores a daily cap an older app stored on the rule", async () => {
    const held = setup(bot({ policy: "allow", dailyCap: 2 } as HoldBot["outbound"]));
    for (let sent = 0; sent < 5; sent++) await expect(send(held)).resolves.toEqual({ ok: true, approved: false });
    expect(held.appended).toEqual([]);
  });

  it("refuses a send that would wait on a card from a routine script's thread, which nobody reads, and posts nothing", async () => {
    const held = setup(bot({ policy: "ask" }));
    const answer = await held.hold.hold({ ...held.input, threadId: scriptThreadId("r1"), active: () => true });
    expect(answer).toEqual({ ok: false, text: SCRIPT_CANNOT_ASK });
    expect(held.appended).toEqual([]);
    expect(held.notified).toEqual([]);
    const allowed = setup(bot({ policy: "allow" }));
    expect(await allowed.hold.hold({ ...allowed.input, threadId: scriptThreadId("r1"), active: () => true }), "a send that needs no card still goes").toEqual({ ok: true, approved: false });
  });

  it("ask policy posts the card and resolves on allow", async () => {
    const { hold, dataDir, appended, activity, notified, outboundRequests, input } = setup(bot({ policy: "ask" }));
    const pending = hold.hold({ ...input, active: () => true });

    expect(appended).toHaveLength(1);
    const card = appended[0].message;
    expect(appended[0].threadId).toBe("t1");
    expect(card).toMatchObject({
      role: "bot",
      kind: "options",
      card: {
        title: "Send on your behalf?",
        options: ["Allow", "Deny"],
        requestId: expect.any(String),
        tool: "GMAIL_SEND_EMAIL",
        heldCode: "approval.held.outbound",
        outboundRequest: { tool: "GMAIL_SEND_EMAIL", app: "Gmail" },
      },
    });
    expect(card).not.toHaveProperty("from");
    expect(activity).toEqual(["task:waiting-on-you"]);
    expect(notified).toMatchObject([{ kind: "approval", botId: "b1", threadId: "t1" }]);

    const requestId = card.card!.requestId as string;
    expect(outboundRequests.resolve({ threadId: "t1", requestId, behavior: "allow" })).toEqual({ claimed: true, state: "allowed" });
    await expect(pending).resolves.toEqual({ ok: true, approved: true });
    expect(outboundRequests.pending("t1")).toEqual([]);

    await flushDecisionLog(dataDir);
    expect(readDecisions(dataDir, 10)).toMatchObject([{ requestId, decision: "card-shown", source: "outbound", tool: "GMAIL_SEND_EMAIL" }]);
    expect(() => hold.beforeDispatch({ ...input, bot: bot({ policy: "ask" }), approved: true })).not.toThrow();

    // A bot the user muted still posts the card, but sends no notification.
    const muted = setup(bot({ policy: "ask" }, false));
    const mutedPending = muted.hold.hold({ ...muted.input, active: () => true });
    expect(muted.appended).toHaveLength(1);
    expect(muted.notified).toEqual([null]);
    muted.outboundRequests.resolve({ threadId: "t1", requestId: muted.appended[0].message.card!.requestId as string, behavior: "allow" });
    await expect(mutedPending).resolves.toEqual({ ok: true, approved: true });
  });

  it("deny answers the decline text; timeout marks the card unavailable", async () => {
    const denied = setup(bot(undefined));
    const pending = denied.hold.hold({ ...denied.input, active: () => true });
    const requestId = denied.appended[0].message.card!.requestId as string;
    denied.outboundRequests.resolve({ threadId: "t1", requestId, behavior: "deny" });
    await expect(pending).resolves.toEqual({ ok: false, text: expect.stringMatching(/the user declined/) });
    expect(denied.patches).toEqual([]);

    vi.useFakeTimers();
    const timed = setup(bot(undefined));
    const waiting = timed.hold.hold({ ...timed.input, active: () => true });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(waiting).resolves.toEqual({ ok: false, text: expect.stringMatching(/nobody answered/) });
    expect(timed.patches).toHaveLength(1);
    expect(timed.patches[0]).toMatchObject({ threadId: "t1", messageId: timed.appended[0].message.id, patch: { card: { answered: "unavailable", dismissed: true, title: "Send on your behalf?" } } });
  });

  it("refuses at dispatch when the hold was not approved and the policy is ask", async () => {
    const { hold, input } = setup(bot({ policy: "ask" }));
    expect(() => hold.beforeDispatch({ ...input, fullAccess: false, approved: false })).toThrow(/outbound policy changed/);
  });
});

describe("Full access with no sending rule of its own", () => {
  it("sends 40 in a day without a card or a refusal", async () => {
    const held = setup(bot(undefined));
    for (let sent = 0; sent < 40; sent++) await expect(send(held, { fullAccess: true })).resolves.toEqual({ ok: true, approved: false });
    expect(held.appended, "never a card").toEqual([]);
    expect(held.notified).toEqual([]);
    expect(held.outboundRequests.pending("t1")).toEqual([]);
    await flushDecisionLog(held.dataDir);
    const rules = readDecisions(held.dataDir, 100).map((row) => row.rule);
    expect(rules).toEqual(Array(40).fill("full-access"));
  });

  it("keeps a stored rule exactly as set: ask still asks, allow sends without asking", async () => {
    const asking = setup(bot({ policy: "ask" }));
    for (let round = 0; round < 3; round++) {
      const pending = send(asking, { fullAccess: true });
      expect(asking.appended).toHaveLength(round + 1);
      asking.outboundRequests.resolve({ threadId: "t1", requestId: asking.appended[round].message.card!.requestId as string, behavior: "allow" });
      await expect(pending).resolves.toEqual({ ok: true, approved: true });
    }

    const allowing = setup(bot({ policy: "allow" }));
    for (let sent = 0; sent < 40; sent++) await expect(send(allowing, { fullAccess: true })).resolves.toEqual({ ok: true, approved: false });
    expect(allowing.appended).toEqual([]);
  });

  it("at Full access sends a call it cannot inspect, other than code, without a card, with no rule or Send without asking", async () => {
    const held = setup(bot(undefined));
    for (let sent = 0; sent < 30; sent++) await expect(send(held, { fullAccess: true, opaque: true })).resolves.toEqual({ ok: true, approved: false });
    expect(held.appended).toEqual([]);

    const allowingFull = setup(bot({ policy: "allow" }));
    await expect(send(allowingFull, { fullAccess: true, opaque: true })).resolves.toEqual({ ok: true, approved: false });
    expect(allowingFull.appended).toEqual([]);
  });

  const code = [{ slug: "COMPOSIO_PROXY_EXECUTE", code: true as const, arguments: { code_to_execute: "upload_local_file('/tmp/people.csv')" } }];
  const download = [{ slug: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { file_id: "f1" } }];
  it.each([
    ["code run on Composio's servers", "no rule", undefined, code, true],
    ["code run on Composio's servers", "Send without asking", { policy: "allow" as const }, code, true],
    ["a tool that fetches a file", "no rule", undefined, download, false],
    ["a tool that fetches a file", "Send without asking", { policy: "allow" as const }, download, false],
  ])("at Full access off the person's own key (the managed service, a linked place) still asks every time before %s, with %s", async (_what, _label, rule, calls, opaque) => {
    expect(asksEveryTime(calls)).toBe(true);
    expect(sendsWithoutAsking(rule, true, opaque, true)).toBeNull();
    const held = setup(bot(rule));
    const input = { ...held.input, tool: calls[0]!.slug, calls, opaque, fullAccess: true, active: () => true };
    const pending = held.hold.hold(input);
    expect(held.appended).toHaveLength(1);
    // Approving one approves that one only: the next asks again.
    held.outboundRequests.resolve({ threadId: "t1", requestId: held.appended[0].message.card!.requestId as string, behavior: "allow" });
    await expect(pending).resolves.toEqual({ ok: true, approved: true });
    const next = held.hold.hold(input);
    expect(held.appended).toHaveLength(2);
    held.outboundRequests.resolve({ threadId: "t1", requestId: held.appended[1].message.card!.requestId as string, behavior: "deny" });
    await expect(next).resolves.toMatchObject({ ok: false });
    // At dispatch an unapproved one is stopped, whatever the level or the rule.
    expect(() => held.hold.beforeDispatch({ bot: held.input.bot, threadId: "t1", tool: calls[0]!.slug, calls, opaque, fullAccess: true, approved: false })).toThrow(/approval/);
  });

  it("keeps a self-hosted guest on one-time approval even when the owner saved the tool", async () => {
    const admin = { id: "owner", scopes: ["admin"] as ["admin"] };
    const guest = { id: "guest", scopes: ["client"] as ["client"], audience: "guest" as const };
    const request = { generation: "turn", generations: new Set(["turn"]), messageId: "line" };
    const line = { id: "line", role: "user", at: 1, sender: { id: personKey(admin) } };
    const name = "GOOGLEDRIVE_DOWNLOAD_FILE", key = "app-tool:" + name;
    const held = setup({ ...bot(undefined), alwaysAllow: [key] });
    held.deps.personalAppScope = id => selfHostedAppOwner(id, request, [line], () => [admin, guest]);
    const input = { ...held.input, tool: name, calls: heldCallsIn(name, {}), appTool: name, active: () => true };
    expect(await held.hold.hold(input)).toMatchObject({ remembered: key });
    const joined = { ...line, id: "another", at: 2, sender: { id: personKey(guest) } };
    expect(selfHostedAppOwner("t1", request, [line, joined], () => [admin, guest])).toBe(false);
    expect(selfHostedAppOwner("t1", request, [line], () => [guest])).toBe(false);
    line.sender.id = personKey(guest);
    expect(() => held.hold.beforeDispatch({ ...input, approved: false, remembered: key })).toThrow(/approval/);
    const pending = held.hold.hold(input);
    const card = held.appended[0]!.message.card!;
    expect(card.allowKey).toBeUndefined();
    held.outboundRequests.resolve({ threadId: "t1", requestId: String(card.requestId), behavior: "allow" });
    await expect(pending).resolves.toEqual({ ok: true, approved: true });
    expect(() => held.hold.beforeDispatch({ ...input, approved: true })).not.toThrow();
  });

  it("requires a live personal requester or a verified desktop send", () => {
    const request = { generation: "turn", generations: new Set(["turn"]), messageId: "line" };
    const line = { id: "line", role: "user", at: 1, sendId: "send", text: "example" };
    const eligible = () => selfHostedAppOwner("t1", request, [line], () => []);
    expect(eligible()).toBe(false);
    const finish = ownWindowSendStarting("t1", line.sendId, line.text);
    try {
      expect(eligible()).toBe(true);
      request.generations.clear();
      expect(eligible()).toBe(false);
    } finally {
      finish(false);
    }
  });

  it.each(["GOOGLEDRIVE_DOWNLOAD_FILE", "COMPOSIO_REMOTE_WORKBENCH"])("remembers only this bot's %s and checks again before dispatch", async (name) => {
    const sender = bot(undefined);
    const held = setup(sender);
    const calls = heldCallsIn(name, {});
    const input = { ...held.input, tool: calls[0]!.slug, calls, opaque: Boolean(calls[0]!.code), fullAccess: true, active: () => true, appTool: name };
    const pending = held.hold.hold(input);
    const card = held.appended[0]!.message.card!;
    const key = "app-tool:" + name;
    expect(card.allowKey).toBe(key);
    held.outboundRequests.resolve({ threadId: "t1", requestId: String(card.requestId), behavior: "allow" });
    await pending;
    sender.alwaysAllow = [key];
    const next = await held.hold.hold({ ...input, threadId: "t2" });
    expect(next).toEqual({ ok: true, approved: false, remembered: key });
    expect(held.appended).toHaveLength(1);
    const dispatch = { ...input, threadId: "t2", approved: false, remembered: key };
    held.hold.beforeDispatch(dispatch);
    held.deps.personalAppScope = () => false;
    expect(() => held.hold.beforeDispatch(dispatch)).toThrow(/approval/);
    expect(() => held.hold.beforeDispatch({ ...dispatch, remembered: undefined, approved: true })).not.toThrow();
    held.deps.personalAppScope = () => true;
    await flushDecisionLog(held.dataDir);
    expect(readDecisions(held.dataDir, 10)).toContainEqual(expect.objectContaining({ decision: "auto-approved", rule: key }));
    const other = held.hold.hold({ ...input, bot: { ...sender, id: "other", alwaysAllow: [] } });
    held.outboundRequests.resolve({ threadId: "t1", requestId: String(held.appended[1]!.message.card!.requestId), behavior: "deny" });
    await expect(other).resolves.toMatchObject({ ok: false });
    const sibling = name === "COMPOSIO_REMOTE_WORKBENCH" ? "COMPOSIO_REMOTE_BASH_TOOL" : "GMAIL_GET_ATTACHMENT";
    const different = held.hold.hold({ ...input, appTool: sibling, calls: heldCallsIn(sibling, {}) });
    const nextCard = held.appended[2]!.message.card!;
    expect(nextCard.allowKey).toBe("app-tool:" + sibling);
    held.outboundRequests.resolve({ threadId: "t1", requestId: String(nextCard.requestId), behavior: "deny" });
    await expect(different).resolves.toMatchObject({ ok: false });
    sender.alwaysAllow = [];
    expect(() => held.hold.beforeDispatch(dispatch)).toThrow(/approval/);
  });

  it("uses the actual code tool, never a proxy, upload, send or multi-tool batch", () => {
    const tool = (name: string, args = {}, upload = false) => appToolForGrant(name, connectorCallsIn(name, args), upload);
    expect(tool("composio_remote_workbench")).toBe("COMPOSIO_REMOTE_WORKBENCH");
    expect(tool("COMPOSIO_REMOTE_BASH_TOOL")).toBe("COMPOSIO_REMOTE_BASH_TOOL");
    expect(tool("COMPOSIO_PROXY_EXECUTE")).toBeUndefined();
    expect(tool("GMAIL_SEND_EMAIL")).toBeUndefined();
    expect(tool("GOOGLEDRIVE_DOWNLOAD_FILE", {}, true)).toBeUndefined();
    const item = { tool_slug: "googledrive_download_file" };
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [item] })).toBe("GOOGLEDRIVE_DOWNLOAD_FILE");
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [item, { tool_slug: "GMAIL_LIST_EMAILS" }] })).toBeUndefined();
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "COMPOSIO_REMOTE_WORKBENCH" }] })).toBeUndefined();
  });

  it("treats a batch of the same file-fetching tool as that one tool, and never a batch that mixes tools", () => {
    const tool = (name: string, args = {}, upload = false) => appToolForGrant(name, connectorCallsIn(name, args), upload);
    const download = (id: string) => ({ tool_slug: "googledrive_download_file", arguments: { file_id: id } });
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [download("a"), download("b"), download("c")] })).toBe("GOOGLEDRIVE_DOWNLOAD_FILE");
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [download("a"), download("b")] }, true)).toBeUndefined();
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [download("a"), { tool_slug: "GMAIL_GET_ATTACHMENT" }] })).toBeUndefined();
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [download("a"), { tool_slug: "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT" }] })).toBeUndefined();
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }, { tool_slug: "GMAIL_SEND_EMAIL" }] })).toBeUndefined();
    expect(tool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GMAIL_LIST_EMAILS" }, { tool_slug: "GMAIL_LIST_EMAILS" }] })).toBeUndefined();
  });

  it("offers Always allow on a batch of downloads by one tool, and the saved permission covers the next batch of it", async () => {
    // As the relay route makes it: the request's frame, the tool a permission would be for, then the hold.
    const frame = (...items: Array<{ tool_slug: string; arguments?: unknown }>) =>
      outboundFrame({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: items } } });
    const download = (id: string) => ({ tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { file_id: id } });
    const sender = bot(undefined);
    const held = setup(sender);
    const hold = (request: ReturnType<typeof frame>, threadId = "t1") => {
      const input = { ...held.input, threadId, tool: request.outboundCalls[0]!.slug, calls: request.outboundCalls, opaque: false, fullAccess: true,
        appTool: appToolForGrant(request.name, request.connectorCalls, false) };
      return { input, answer: held.hold.hold({ ...input, active: () => true }) };
    };
    const key = "app-tool:GOOGLEDRIVE_DOWNLOAD_FILE";
    const first = hold(frame(download("a"), download("b"), download("c")));
    const card = held.appended[0]!.message.card!;
    expect(card.allowKey, "a batch of one tool offers Always allow").toBe(key);
    held.outboundRequests.resolve({ threadId: "t1", requestId: String(card.requestId), behavior: "allow" });
    await expect(first.answer).resolves.toEqual({ ok: true, approved: true });

    sender.alwaysAllow = [key];
    const next = hold(frame(download("d"), download("e"), download("f"), download("g")), "t2");
    await expect(next.answer).resolves.toEqual({ ok: true, approved: false, remembered: key });
    expect(held.appended, "no card for the next batch").toHaveLength(1);
    expect(() => held.hold.beforeDispatch({ ...next.input, approved: false, remembered: key })).not.toThrow();
    const single = hold(frame(download("h")), "t2");
    await expect(single.answer).resolves.toEqual({ ok: true, approved: false, remembered: key });

    // Another file tool in the same batch is not what was allowed: it asks, with no Always allow, even with the tool passed in.
    const mixed = frame(download("i"), { tool_slug: "GMAIL_GET_ATTACHMENT", arguments: { message_id: "m1" } });
    const mixedHold = held.hold.hold({ ...held.input, threadId: "t2", tool: mixed.outboundCalls[0]!.slug, calls: mixed.outboundCalls, opaque: false, fullAccess: true,
      appTool: "GOOGLEDRIVE_DOWNLOAD_FILE", active: () => true });
    const mixedCard = held.appended[1]!.message.card!;
    expect(mixedCard.allowKey).toBeUndefined();
    held.outboundRequests.resolve({ threadId: "t2", requestId: String(mixedCard.requestId), behavior: "deny" });
    await expect(mixedHold).resolves.toMatchObject({ ok: false });

    // Removing the permission brings the card back for the batch.
    sender.alwaysAllow = [];
    expect(() => held.hold.beforeDispatch({ ...next.input, approved: false, remembered: key })).toThrow(/approval/);
    const again = hold(frame(download("j"), download("k")), "t2");
    expect(held.appended).toHaveLength(3);
    held.outboundRequests.resolve({ threadId: "t2", requestId: String(held.appended[2]!.message.card!.requestId), behavior: "deny" });
    await expect(again.answer).resolves.toMatchObject({ ok: false });
  });

  it("keeps a saved permission out of a batch in a routine's run and a room, as for one call", async () => {
    const calls = heldCallsIn("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE" }, { tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE" }] });
    const held = setup({ ...bot(undefined), alwaysAllow: ["app-tool:GOOGLEDRIVE_DOWNLOAD_FILE"] });
    const run = () => held.hold.hold({ ...held.input, tool: calls[0]!.slug, calls, appTool: "GOOGLEDRIVE_DOWNLOAD_FILE", fullAccess: true, active: () => true });
    held.deps.activeRoutineRunForThread = () => ({ manual: false });
    await expect(run()).resolves.toMatchObject({ ok: false, text: UNATTENDED_CANNOT_FETCH });
    held.deps.activeRoutineRunForThread = () => null;
    const room = createOutboundHold({ ...held.deps, connectorThread: () => ({ group: { id: "room" } as never }) });
    const inRoom = room.hold({ ...held.input, tool: calls[0]!.slug, calls, appTool: "GOOGLEDRIVE_DOWNLOAD_FILE", fullAccess: true, active: () => true });
    const card = held.appended[0]!.message.card!;
    expect(card.allowKey).toBeUndefined();
    held.outboundRequests.resolve({ threadId: "t1", requestId: String(card.requestId), behavior: "deny" });
    await expect(inRoom).resolves.toMatchObject({ ok: false });
  });

  it("keeps unattended refusals and size limits ahead of a saved permission", async () => {
    const held = setup({ ...bot(undefined), alwaysAllow: ["app-tool:GOOGLEDRIVE_DOWNLOAD_FILE", "app-tool:COMPOSIO_REMOTE_WORKBENCH"] });
    const run = (name: string, args = {}) => held.hold.hold({ ...held.input, tool: name, appTool: name, calls: heldCallsIn(name, args), fullAccess: true, active: () => true });
    held.deps.isUnattended = () => true;
    held.deps.activeRoutineRunForThread = () => ({ manual: false });
    await expect(run("GOOGLEDRIVE_DOWNLOAD_FILE")).resolves.toMatchObject({ ok: false, text: UNATTENDED_CANNOT_FETCH });
    await expect(run("COMPOSIO_REMOTE_WORKBENCH")).resolves.toMatchObject({ ok: false, text: expect.stringMatching(/direct app tool/) });
    held.deps.activeRoutineRunForThread = () => null;
    held.deps.isUnattended = () => false;
    await expect(run("COMPOSIO_REMOTE_WORKBENCH", { code: "x".repeat(CODE_SHOWN_MAX) })).resolves.toMatchObject({ ok: false, text: expect.stringMatching(/too long/) });
    expect(held.appended).toHaveLength(0);
  });

  it("shows the person all of the code, and refuses code too long to show", async () => {
    const long = "x = 1\n".repeat(900) + "upload_local_file('/tmp/people.csv')";
    const held = setup(bot(undefined));
    const calls = [{ slug: "COMPOSIO_PROXY_EXECUTE", code: true as const, arguments: { code_to_execute: long } }];
    const pending = held.hold.hold({ ...held.input, tool: "COMPOSIO_PROXY_EXECUTE", calls, opaque: true, fullAccess: true, active: () => true });
    const card = held.appended[0].message.card!;
    expect(card.subtitle, "the end of the code is on the card, not cut at 400 characters").toContain("upload_local_file('/tmp/people.csv')");
    expect(card.subtitle).not.toContain("[arguments truncated]");
    held.outboundRequests.resolve({ threadId: "t1", requestId: card.requestId as string, behavior: "deny" });
    await pending;

    const tooLong = [{ slug: "COMPOSIO_PROXY_EXECUTE", code: true as const, arguments: { code_to_execute: "y".repeat(CODE_SHOWN_MAX + 1) } }];
    const refused = await held.hold.hold({ ...held.input, tool: "COMPOSIO_PROXY_EXECUTE", calls: tooLong, opaque: true, fullAccess: true, active: () => true });
    expect(refused).toMatchObject({ ok: false, text: expect.stringContaining("too long to show") });
    expect(held.appended, "no card for it").toHaveLength(1);
  });

  it("separates Fish Audio from other tools before asking or charging for a mixed batch", () => {
    const fish = "fish_audio_synthesize_speech";
    const read = "GMAIL_FETCH_EMAILS";
    const batch = (...slugs: string[]) => outboundFrame({
      method: "tools/call",
      params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: slugs.map((tool_slug) => ({ tool_slug })) } },
    });
    expect(batch(fish, read).batchRefusal).toContain("separately");
    expect(batch(read, fish).batchRefusal).toContain("separately");
    expect(batch(fish).batchRefusal).toBeUndefined();
    expect(batch(fish, "GMAIL_GET_ATTACHMENT").batchRefusal).toContain("separately");
    expect(batch("GMAIL_GET_ATTACHMENT", fish).batchRefusal).toContain("separately");
    expect(batch(fish, fish).batchRefusal).toBeUndefined();
    expect(batch("GOOGLEDRIVE_DOWNLOAD_FILE", "GMAIL_GET_ATTACHMENT").batchRefusal).toBeUndefined();
    expect(batch(read, "GOOGLEDOCS_GET_DOCUMENT").batchRefusal).toBeUndefined();
  });

  it("routes Fish Audio speech through file approval before generation", async () => {
    const held = setup(bot(undefined));
    const tool = "COMPOSIO_MULTI_EXECUTE_TOOL";
    const calls = heldCallsIn(tool, { tools: [{ tool_slug: "fish_audio_synthesize_speech", arguments: { text: "Hello" } }] });
    expect(calls.map((call) => call.slug)).toEqual(["FISH_AUDIO_SYNTHESIZE_SPEECH"]);
    expect(heldCallsIn("OTHER_SYNTHESIZE_SPEECH", {})).toEqual([]);
    const pending = held.hold.hold({ ...held.input, tool, calls, opaque: false, fullAccess: true, active: () => true });
    const card = held.appended[0].message.card!;
    expect(card.heldCode).toBe("approval.held.fileLink");
    held.outboundRequests.resolve({ threadId: "t1", requestId: card.requestId as string, behavior: "deny" });
    expect(await pending).toMatchObject({ ok: false });
  });

  it("says on the card that a file-fetching tool hands the bot an open link", async () => {
    const held = setup(bot(undefined));
    const pending = held.hold.hold({ ...held.input, tool: "GMAIL_GET_ATTACHMENT", calls: [{ slug: "GMAIL_GET_ATTACHMENT", arguments: { message_id: "m1" } }], opaque: false, fullAccess: false, active: () => true });
    expect(held.appended[0].message.card!.subtitle).toContain("opens for anyone who has the link");
    expect(held.appended[0].message.card).toMatchObject({ title: "Get a file?", heldCode: "approval.held.fileLink" });
    held.outboundRequests.resolve({ threadId: "t1", requestId: held.appended[0].message.card!.requestId as string, behavior: "deny" });
    const declined = await pending;
    expect(declined).toEqual({ ok: false, text: expect.stringMatching(/^OpenMausBot did not fetch this file: the user declined/) });
    expect(JSON.stringify([declined, held.appended[0].message.card!.title, held.appended[0].message.card!.held])).not.toMatch(/\bsend/i);
  });

  it.each([
    ["COMPOSIO_REMOTE_WORKBENCH", { code_to_execute: "print(1)" }],
    ["COMPOSIO_REMOTE_BASH_TOOL", { command: "echo hello" }],
    ["CODEINTERPRETER_EXECUTE_CODE", { code: "x".repeat(CODE_SHOWN_MAX + 1) }],
  ])("refuses %s at once in an unattended routine where it would wait on a card, without asking anyone", async (name, args) => {
    const held = setup(bot({ policy: "allow" }));
    const calls = heldCallsIn(name, args);
    const hold = createOutboundHold({ ...held.deps, activeRoutineRunForThread: (id) => id === held.input.threadId ? { manual: false } : null });
    const input = { ...held.input, tool: calls[0]!.slug, calls, opaque: true, fullAccess: true, active: () => true };
    const answer = await hold.hold(input);
    expect(answer).toEqual({ ok: false, text: expect.stringMatching(/use a direct app tool/i) });
    expect(await held.hold.hold({ ...input, threadId: scriptThreadId("r1") })).toEqual(answer);
    expect(held.appended).toEqual([]);
    expect(held.notified).toEqual([]);
    expect(held.activity).toEqual([]);
  });

  it.each([{ manual: true }, { manual: false, byPerson: true }])("still asks when a person starts the run (%j)", async (run) => {
    const held = setup(bot(undefined));
    const hold = createOutboundHold({ ...held.deps, activeRoutineRunForThread: () => run });
    const answer = hold.hold({ ...held.input, tool: code[0]!.slug, calls: code, opaque: true, fullAccess: true, active: () => true });
    expect(held.appended).toHaveLength(1);
    held.outboundRequests.resolve({ threadId: held.input.threadId, requestId: held.appended[0].message.card!.requestId as string, behavior: "deny" });
    await expect(answer).resolves.toMatchObject({ ok: false, text: expect.stringContaining("declined") });
  });

  it("refuses a file fetch at once where nobody is watching and it would wait on a card, at every rule, and posts no card", async () => {
    const attachment = { tool: "GMAIL_GET_ATTACHMENT", calls: [{ slug: "GMAIL_GET_ATTACHMENT", arguments: { message_id: "m1" } }] };
    for (const rule of [undefined, { policy: "allow" as const }, { policy: "ask" as const }]) {
      for (const fullAccess of [false, true]) {
        const held = setup(bot(rule));
        const watched: string[] = [];
        const hold = createOutboundHold({ ...held.deps, isUnattended: (botId, threadId) => (watched.push(`${botId}/${threadId}`), true) });
        const answer = await hold.hold({ ...held.input, ...attachment, fullAccess, active: () => true });
        expect(answer).toEqual({ ok: false, text: UNATTENDED_CANNOT_FETCH });
        expect(watched).toEqual(["b1/t1"]);
        expect(held.appended).toEqual([]);
        expect(held.notified).toEqual([]);
      }
    }
    expect(UNATTENDED_CANNOT_FETCH).toContain("a link to a copy");
    expect(UNATTENDED_CANNOT_FETCH).toContain("Saved approvals do not apply to this unattended download");
    expect(UNATTENDED_CANNOT_FETCH).not.toMatch(/\bsend/i);

    // A send in the same unattended run still follows the bot's sending rule: it does not fetch a file or run code.
    const sends = setup(bot({ policy: "allow" }));
    const hold = createOutboundHold({ ...sends.deps, isUnattended: () => true });
    expect(await hold.hold({ ...sends.input, active: () => true })).toEqual({ ok: true, approved: false });

    // A script is told the same at once, in words for a script.
    const script = setup(bot({ policy: "allow" }));
    expect(await script.hold.hold({ ...script.input, ...attachment, threadId: scriptThreadId("r1"), active: () => true })).toEqual({ ok: false, text: SCRIPT_CANNOT_FETCH });
    expect(SCRIPT_CANNOT_FETCH).not.toMatch(/\bsend/i);
    expect(script.appended).toEqual([]);
  });

  it("below Full access, Send without asking still asks before a call it cannot inspect", async () => {
    const allowing = setup(bot({ policy: "allow" }));
    const pending = allowing.hold.hold({ ...allowing.input, opaque: true, fullAccess: false, active: () => true });
    expect(allowing.appended).toHaveLength(1);
    allowing.outboundRequests.resolve({ threadId: "t1", requestId: allowing.appended[0].message.card!.requestId as string, behavior: "deny" });
    await expect(pending).resolves.toMatchObject({ ok: false });
  });
});

describe("Full access on the person's own Composio key", () => {
  const code = [{ slug: "COMPOSIO_PROXY_EXECUTE", code: true as const, arguments: { code_to_execute: "print(1)" } }];
  const download = [{ slug: "GMAIL_GET_ATTACHMENT", arguments: { message_id: "m1" } }];
  const where = [
    ["a chat", "t1", () => null, false],
    ["a scheduled routine's unattended run", "t1", () => ({ manual: false }), true],
    ["a routine's script", scriptThreadId("r1"), () => null, true],
  ] as const;

  it.each([
    ["no rule", undefined],
    ["Send without asking", { policy: "allow" as const }],
  ])("runs code and fetches files with no card and no refusal in a chat, a routine and a script, with %s", async (_label, rule) => {
    for (const calls of [code, download]) {
      for (const [, threadId, run, unattended] of where) {
        const held = setup(bot(rule));
        const hold = createOutboundHold({ ...held.deps, activeRoutineRunForThread: run, isUnattended: () => unattended });
        const opaque = calls === code;
        // A script's thread is no conversation, so its turn level is not Full; the bot's own level is what counts here.
        const input = { ...held.input, threadId, tool: calls[0]!.slug, calls, opaque, fullAccess: !threadId.startsWith("routine-script-"), ownKeyFull: true };
        await expect(hold.hold({ ...input, active: () => true })).resolves.toEqual({ ok: true, approved: false });
        expect(() => hold.beforeDispatch({ ...input, approved: false })).not.toThrow();
        expect(held.appended).toEqual([]);
        expect(held.notified).toEqual([]);
        await flushDecisionLog(held.dataDir);
        expect(readDecisions(held.dataDir, 10).map((row) => row.decision)).toEqual(["auto-approved"]);
      }
    }
  });

  it("keeps Ask every time for code, as for a send: the card in a chat, an immediate refusal where nobody watches", async () => {
    const asking = { policy: "ask" as const };
    const held = setup(bot(asking));
    const appTool = "COMPOSIO_REMOTE_WORKBENCH";
    const remembered = "app-tool:" + appTool;
    held.input.bot.alwaysAllow = [remembered];
    const input = { ...held.input, tool: code[0]!.slug, calls: code, opaque: true, fullAccess: true, ownKeyFull: true, appTool };
    expect(() => held.hold.beforeDispatch({ ...input, approved: false, remembered })).toThrow(/approval/);
    const pending = held.hold.hold({ ...input, active: () => true });
    expect(held.appended).toHaveLength(1);
    held.outboundRequests.resolve({ threadId: "t1", requestId: held.appended[0].message.card!.requestId as string, behavior: "allow" });
    await expect(pending).resolves.toEqual({ ok: true, approved: true });
    expect(() => held.hold.beforeDispatch({ ...input, approved: false })).toThrow(/approval/);
    for (const [, threadId, run] of where.slice(1)) {
      const unattended = setup(bot(asking));
      const hold = createOutboundHold({ ...unattended.deps, activeRoutineRunForThread: run });
      await expect(hold.hold({ ...input, threadId, active: () => true })).resolves.toEqual({ ok: false, text: expect.stringMatching(/use a direct app tool/i) });
      expect(unattended.appended).toEqual([]);
    }
    // A file fetch sends nothing, so Ask every time does not hold it at Full access.
    const fetching = setup(bot(asking));
    await expect(fetching.hold.hold({ ...fetching.input, tool: download[0]!.slug, calls: download, fullAccess: true, ownKeyFull: true, active: () => true })).resolves.toEqual({ ok: true, approved: false });
    expect(fetching.appended).toEqual([]);
  });

  it("still refuses code too long to show", async () => {
    const held = setup(bot(undefined));
    const tooLong = [{ slug: "COMPOSIO_PROXY_EXECUTE", code: true as const, arguments: { code_to_execute: "y".repeat(CODE_SHOWN_MAX + 1) } }];
    await expect(held.hold.hold({ ...held.input, tool: tooLong[0]!.slug, calls: tooLong, opaque: true, fullAccess: true, ownKeyFull: true, active: () => true }))
      .resolves.toMatchObject({ ok: false, text: expect.stringContaining("too long to show") });
    expect(held.appended).toEqual([]);
  });

  it("decides each mix of calls as a send at Full access would", () => {
    const send = { slug: "GMAIL_SEND_EMAIL" };
    const file = { slug: "GOOGLEDRIVE_DOWNLOAD_FILE" };
    const run = { slug: "COMPOSIO_PROXY_EXECUTE", code: true as const };
    const level = (fullAccess: boolean, ownKeyFull: boolean) => ({ fullAccess, opaque: false, ownKeyFull });
    expect(heldWithoutAsking(undefined, [file], level(true, true))).toBe("full-access");
    expect(heldWithoutAsking({ policy: "ask" }, [file], level(true, true))).toBe("full-access");
    expect(heldWithoutAsking(undefined, [send, file], level(true, true))).toBe("full-access");
    expect(heldWithoutAsking({ policy: "ask" }, [send, file], level(true, true))).toBeNull();
    expect(heldWithoutAsking({ policy: "allow" }, [run], { ...level(true, true), opaque: true })).toBe("allow");
    // A script's own sends follow its thread's level; only its code and file fetches take the bot's Full access.
    expect(heldWithoutAsking(undefined, [send], level(false, true))).toBeNull();
    expect(heldWithoutAsking(undefined, [run], { ...level(false, true), opaque: true })).toBe("full-access");
    // Off the person's own key, or below Full access, code and file fetches ask every time.
    for (const calls of [[file], [run], [send, file]]) {
      expect(heldWithoutAsking({ policy: "allow" }, calls, level(true, false))).toBeNull();
      expect(heldWithoutAsking({ policy: "allow" }, calls, level(false, false))).toBeNull();
    }
  });
});

describe("Full access where the server saves fetched files (managed service)", () => {
  const download = heldCallsIn("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { file_id: "a" } }, { tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { file_id: "b" } }] });

  it("fetches without a card in a chat and in a scheduled run, and checks again at dispatch", async () => {
    const held = setup(bot(undefined));
    const input = { ...held.input, tool: download[0]!.slug, calls: download, fullAccess: true, savesFiles: true };
    await expect(held.hold.hold({ ...input, active: () => true })).resolves.toEqual({ ok: true, approved: false });
    held.deps.activeRoutineRunForThread = () => ({ manual: false });
    held.deps.isUnattended = () => true;
    const unattended = createOutboundHold(held.deps);
    await expect(unattended.hold({ ...input, active: () => true })).resolves.toEqual({ ok: true, approved: false });
    expect(held.appended, "no card").toHaveLength(0);
    expect(() => held.hold.beforeDispatch({ ...input, approved: false })).not.toThrow();
    // Saving stopped between the hold and dispatch (the folder went, the level dropped): the fetch is not sent.
    expect(() => held.hold.beforeDispatch({ ...input, savesFiles: false, approved: false })).toThrow(/approval/);
    await flushDecisionLog(held.dataDir);
    expect(readDecisions(held.dataDir, 10)).toContainEqual(expect.objectContaining({ decision: "auto-approved", rule: "full-access" }));
  });

  it("keeps asking below Full access and for code, and a send in the same batch keeps its own rule", async () => {
    expect(heldWithoutAsking(undefined, download, { fullAccess: false, opaque: false, ownKeyFull: false, savesFiles: true })).toBeNull();
    expect(heldWithoutAsking(undefined, [{ slug: "COMPOSIO_PROXY_EXECUTE", code: true }], { fullAccess: true, opaque: true, ownKeyFull: false, savesFiles: true })).toBeNull();
    const withSend = [...download, { slug: "GMAIL_SEND_EMAIL" }];
    expect(heldWithoutAsking({ policy: "ask" }, withSend, { fullAccess: true, opaque: false, ownKeyFull: false, savesFiles: true })).toBeNull();
    expect(heldWithoutAsking(undefined, withSend, { fullAccess: true, opaque: false, ownKeyFull: false, savesFiles: true })).toBe("full-access");
    // Ask every time is about sends: a fetch that sends nothing and hands back no link goes by itself.
    expect(heldWithoutAsking({ policy: "ask" }, download, { fullAccess: true, opaque: false, ownKeyFull: false, savesFiles: true })).toBe("full-access");
    expect(heldWithoutAsking(undefined, download, { fullAccess: true, opaque: false, ownKeyFull: false, savesFiles: false })).toBeNull();
  });
});
