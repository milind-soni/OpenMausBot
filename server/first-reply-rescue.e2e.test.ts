// Real server, the repository's fake Claude held silent: the first-reply rescue end to end.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { openSse } from "./testing/sse.ts";

it("posts one rescue notice into a silent first reply, readable as plain text, and settles it when the reply starts", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-first-reply-"));
  const release = join(scratch, "release");
  const fixture = await launchVerificationServer({
    ...process.env, FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_RELEASE: release, OMB_FIRST_REPLY_NOTICE_MS: "1500",
  });
  const { url } = fixture.info;
  const control = (args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const api = async (method: string, path: string) => {
    const response = await fetch(`${url}${path}`, { method, headers: { origin: url } });
    const result = await response.json() as any;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
  const stream = await openSse(`${url}/api/events`, { origin: url });
  try {
    const { bot } = await control(["new-bot", "--name", "Maus"]);
    const threadId = bot.activeTaskId;
    const instanceId = bot.modelSelection.instanceId;
    const ai = ((await api("GET", "/api/instances")).instances as any[]).find((instance) => instance.instanceId === instanceId).displayName;
    expect(ai).toBeTruthy();
    expect(ai).not.toBe(instanceId);
    expect((await control(["send", "--bot", bot.id, "--task", threadId, "--text", "Hello?"])).success).toBe(true);

    const notice = await vi.waitFor(async () => {
      const row = (await messages(threadId)).find((message) => message.tool?.rescue);
      if (!row) throw new Error("waiting for the rescue notice");
      return row;
    }, { timeout: 20_000, interval: 200 });
    expect(notice).toMatchObject({ role: "bot", kind: "activity", turnId: expect.any(String) });
    const asked = (await messages(threadId)).find((message) => message.role === "user" && message.text === "Hello?");
    expect(notice.tool).toEqual({
      name: `notice: Maus hasn't heard back from ${ai} yet.`,
      ok: true,
      rescue: { botId: bot.id, threadId, turnId: notice.turnId, requestMessageId: asked.id, instanceId, ai },
    });
    // A client that only prints tool names (the phones) gets the whole sentence in the live frame.
    expect(stream.frames.some((frame) => frame.kind === "message" && frame.message?.tool?.name === notice.tool.name)).toBe(true);

    writeFileSync(release, "go");
    expect((await control(["wait", "--bot", bot.id, "--task", threadId, "--timeout", "30"])).status).toBe("settled");
    const after = await messages(threadId);
    expect(after.filter((message) => message.tool?.rescue)).toHaveLength(1);
    expect(after.find((message) => message.id === notice.id).tool).toEqual({
      name: `notice: ${ai} answered after a slow start.`,
      ok: true,
      rescue: { botId: bot.id, threadId, turnId: notice.turnId, requestMessageId: asked.id, instanceId, ai, settled: true },
    });
    expect(after.some((message) => message.kind === "text" && message.text === "released")).toBe(true);
  } finally {
    stream.close();
    await fixture.close();
    removeTempDir(scratch);
  }
}, 120_000);

it("offers a room's message again only to a bot it asked, and checks a new AI for it without stopping the turn", async () => {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_MODE: "hang", OMB_FIRST_REPLY_NOTICE_MS: "1500" },
    undefined, undefined, undefined, undefined, undefined, ["codex"]);
  const { url } = fixture.info;
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { origin: url, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const result = await request(method, path, body);
    expect(result.status, JSON.stringify(result.body)).toBeLessThan(300);
    return result.body;
  };
  const codexModel = ((await api("GET", "/api/instances")).instances as any[]).find((instance) => instance.instanceId === "codex").models.options[0].id;
  const codex = { instanceId: "codex", model: codexModel };
  const newBot = async (name: string, fields = {}) => (await api("POST", "/api/bots", { name, ...fields })).bot;
  /** Sends `text` to a new room of these bots and returns the notice of the one that stays quiet. */
  const quiet = async (members: any[], text: string) => {
    const { group } = await api("POST", "/api/groups", { name: "Task", memberIds: members.map((bot) => bot.id), setup: { defaultResponder: { kind: "everyone" }, bulletin: "" } });
    await api("POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text });
    const messages = await vi.waitFor(async () => {
      const list = (await api("GET", `/api/threads/${group.threadId}/messages?limit=100`)).messages as any[];
      if (!list.some((message) => message.tool?.rescue)) throw new Error("waiting for the rescue notice");
      return list;
    }, { timeout: 20_000, interval: 200 });
    return { group, asked: messages.find((message) => message.role === "user"), rescue: messages.find((message) => message.tool?.rescue).tool.rescue };
  };
  try {
    const pip = await newBot("Pip"), scout = await newBot("Scout");
    const both = await quiet([pip, scout], "Draft a lead tracker");
    expect(both.rescue).toMatchObject({ botId: pip.id, groupId: both.group.id, requestMessageId: both.asked.id });

    const model = `/api/bots/${pip.id}/tasks/${pip.threadId}`;
    const check = { modelSelection: codex, updateBotDefault: true, checkBeforeStopping: both.group.threadId };
    const pipNow = async () => (await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === pip.id);
    expect(await request("PATCH", model, { modelSelection: codex, updateBotDefault: true })).toMatchObject({ status: 409 });
    expect(await request("PATCH", model, check)).toEqual({ status: 200, body: { ok: true } });
    expect((await pipNow()).modelSelection).toEqual(pip.modelSelection);
    expect(await request("PATCH", model, { ...check, checkBeforeStopping: "another-thread" })).toMatchObject({ status: 409 });
    expect(await request("PATCH", model, { checkBeforeStopping: both.group.threadId })).toMatchObject({ status: 400 });
    await api("POST", `/api/bots/${pip.id}/messages`, { text: "Are you there?" });
    expect(await request("PATCH", model, check)).toMatchObject({ status: 409, body: { errorKey: "serverError.model.botBusy" } });

    const ada = await newBot("Ada", { modelSelection: codex }), ben = await newBot("Ben");
    expect((await quiet([ada, ben], "Plan my week")).rescue).toMatchObject({ botId: ben.id, requestMessageId: expect.any(String) });
    const tagged = await quiet([ada, ben], "@Ada email the client. @Ben draft the plan");
    expect(tagged.rescue).toMatchObject({ botId: ben.id, groupId: tagged.group.id });
    expect(tagged.rescue.requestMessageId).toBeUndefined();
  } finally {
    await fixture.close();
  }
}, 120_000);
