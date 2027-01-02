import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("asks /btw side questions beside a chat, leaves the chat as it was, and keeps one as a fork", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-side-question-"));
  const routes = join(scratch, "routes.json");
  const log = join(scratch, "text-log.jsonl");
  // The fake answers with the first marker a prompt holds, and a follow-up's prompt repeats the earlier question.
  writeFileSync(routes, JSON.stringify({ "Do we use one?": "Yes, every Tuesday.", "What is a release train?": "A release train ships on a fixed schedule." }));
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_LOG: log });
  const { url } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as Array<{ id: string; role: string; kind: string; text?: string }>;
  const prompts = () => readFileSync(log, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { prompt: string }).prompt).filter((prompt) => prompt.includes("<side-question>"));

  try {
    const bot = (await runControlOmb(["new-bot", "--name", "Side Tester", "--url", url]) as any).bot;
    const threadId = bot.activeTaskId as string;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Plan the release", threadId })).status).toBe(202);
    await expect.poll(async () => (await messages(threadId)).some((message) => message.role === "bot" && message.kind === "text" && message.text?.includes("hello from fake claude")), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: any) => candidate.id === bot.id)?.busy, { timeout: 20_000 }).toBe(false);
    const before = await messages(threadId);
    const anchor = before.findLast((message) => message.kind === "text")!;

    const first = await api("POST", "/api/side-question", { botId: bot.id, threadId, text: "What is a release train?" });
    expect(first).toMatchObject({ status: 200, body: { sideId: expect.any(String), text: "A release train ships on a fixed schedule." } });
    const sideId = first.body.sideId as string;
    const followUp = await api("POST", "/api/side-question", { botId: bot.id, threadId, sideId, text: "Do we use one?" });
    expect(followUp).toMatchObject({ status: 200, body: { sideId, text: "Yes, every Tuesday." } });
    expect(await messages(threadId)).toEqual(before);
    expect(prompts()[0]).toContain("Plan the release");
    expect(prompts()[1]).toContain("<side-conversation>\n<person>\nWhat is a release train?");

    expect((await api("POST", `/api/bots/${bot.id}/tasks/${threadId}/forks`, { side: "not-a-side" })).status).toBe(404);
    const forked = await api("POST", `/api/bots/${bot.id}/tasks/${threadId}/forks`, { side: sideId });
    expect(forked).toMatchObject({ status: 201, body: { task: { origin: { threadId, messageId: anchor.id } } } });
    const forkMessages = await messages(forked.body.task.threadId);
    const copied = before.findIndex((message) => message.id === anchor.id) + 1;
    expect(forkMessages.map((message) => message.id).slice(0, copied)).toEqual(before.slice(0, copied).map((message) => message.id));
    expect(forkMessages.slice(copied).map((message) => [message.role, message.text])).toEqual([
      ["user", "What is a release train?"], ["bot", "A release train ships on a fixed schedule."],
      ["user", "Do we use one?"], ["bot", "Yes, every Tuesday."],
    ]);
    expect(await messages(threadId)).toEqual(before);
    expect(await api("POST", "/api/side-question", { botId: bot.id, threadId, sideId, text: "Still there?" })).toMatchObject({
      status: 404, body: { errorKey: "serverError.sideQuestion.ended" },
    });

    const dismissed = await api("POST", "/api/side-question", { botId: bot.id, threadId, text: "What is a release train?" });
    expect((await api("DELETE", `/api/side-question/${dismissed.body.sideId}`, { botId: bot.id, threadId })).status).toBe(200);

    // A guest's questions keep their name in the new chat: a line with nobody's name is the owner's.
    const { code } = (await api("POST", "/api/auth/pairing", { scopes: ["client"], label: "Tom" })).body;
    const { token } = (await api("POST", "/api/auth/pair", { code, label: "Tom" })).body;
    const asGuest = async (path: string, body: unknown) => (await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).json() as Promise<any>;
    const theirs = await asGuest("/api/side-question", { botId: bot.id, threadId, text: "What is a release train?" });
    const kept = await asGuest(`/api/bots/${bot.id}/tasks/${threadId}/forks`, { side: theirs.sideId });
    expect((await messages(kept.task.threadId)).slice(copied)).toMatchObject([{ role: "user", sender: { name: "Tom" } }, { role: "bot" }]);
    expect((await api("POST", `/api/bots/${bot.id}/tasks/${threadId}/forks`, { side: dismissed.body.sideId })).status).toBe(404);
    expect(await messages(threadId)).toEqual(before);
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);

it("asks a /btw side question in a room of a member, names the other members' lines, and leaves the room as it was", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-side-question-room-"));
  const routes = join(scratch, "routes.json");
  const log = join(scratch, "text-log.jsonl");
  writeFileSync(routes, JSON.stringify({ "Who answered first?": "Room Lead did." }));
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_LOG: log });
  const { url } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as Array<{ id: string; role: string; kind: string; text?: string }>;
  const prompts = () => readFileSync(log, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { prompt: string }).prompt).filter((prompt) => prompt.includes("<side-question>"));

  try {
    const lead = (await runControlOmb(["new-bot", "--name", "Room Lead", "--url", url]) as any).bot;
    const helper = (await runControlOmb(["new-bot", "--name", "Room Helper", "--url", url]) as any).bot;
    const outsider = (await runControlOmb(["new-bot", "--name", "Outsider", "--url", url]) as any).bot;
    const { body: { group } } = await api("POST", "/api/groups", {
      name: "Launch room", memberIds: [lead.id, helper.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
    });
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "Plan the launch", threadId: group.threadId })).status).toBeLessThan(300);
    await expect.poll(async () => new Set((await messages(group.threadId)).filter((message) => message.role === "bot" && message.kind === "text").map((message: any) => message.from?.botId)).size, { timeout: 30_000 }).toBe(2);
    await runControlOmb(["wait", "--channel", group.id, "--timeout", "30", "--url", url]);
    const before = await messages(group.threadId);

    const asked = await api("POST", "/api/side-question", { botId: helper.id, threadId: group.threadId, text: "Who answered first?" });
    expect(asked).toMatchObject({ status: 200, body: { sideId: expect.any(String), text: "Room Lead did." } });
    expect(prompts()[0]).toContain("You are Room Helper");
    expect(prompts()[0]).toContain("<other-bot>\nRoom Lead: ");
    expect(prompts()[0]).toContain("Plan the launch");
    expect(await messages(group.threadId)).toEqual(before);
    expect((await api("POST", "/api/side-question", { botId: outsider.id, threadId: group.threadId, text: "Who answered first?" })).status).toBe(404);
    expect((await api("DELETE", `/api/side-question/${asked.body.sideId}`, { botId: helper.id, threadId: group.threadId })).status).toBe(200);
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);
