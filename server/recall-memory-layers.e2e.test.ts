import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("hands a private turn the matching topic from each readable memory layer", async () => {
  type ChatRequest = { messages: Array<{ role: string; content?: unknown }>; stream?: boolean };
  const requests: ChatRequest[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "recall-fixture" }] }));
      return;
    }
    if (req.method === "GET") { res.writeHead(404).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body) as ChatRequest;
    if (!request.stream) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Project deadline" }, finish_reason: "stop" }] }));
      return;
    }
    requests.push(request);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Received the notes." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("fixture provider address missing");
  const closeUpstream = async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  };
  const fixture = await launchCloudSendFixture({
    onePasswordToken: "ops_fake-recall-memory-layers",
    team: { id: "team-recall-layers", name: "Recall team" },
  }).catch(async (error: unknown) => { await closeUpstream(); throw error; });
  try {
    const team = fixture.team!;
    const configPath = join(team.home, ".openmausbot", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.recallFixture = {
      driver: "openai-compat", displayName: "Recall fixture",
      config: { url: `http://127.0.0.1:${address.port}/v1`, key: "synthetic-recall-key", tools: false },
    };
    writeFileSync(configPath, JSON.stringify(config));
    await team.relaunch();
    const owner = (await team.pair({ email: "owner@recall.test", role: "owner" })).token!;
    const alice = (await team.pair({ email: "alice@recall.test", role: "member" })).token!;
    const bob = (await team.pair({ email: "bob@recall.test", role: "member" })).token!;
    expect((await team.as(owner, "POST", "/api/instances/recallFixture/refresh-models", {})).status).toBe(200);
    const created = await team.as(owner, "POST", "/api/bots", { name: "Recall", visibility: "everyone" });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; mainThreadId: string };
    expect((await team.as(owner, "PATCH", `/api/bots/${bot.id}`, { memoryUpkeep: false })).status).toBe(200);
    expect((await team.as(owner, "PATCH", `/api/bots/${bot.id}/tasks/${bot.mainThreadId}`, {
      modelSelection: { instanceId: "recallFixture", model: "recall-fixture" }, updateBotDefault: true, requireAvailableModel: true,
    })).status).toBe(200);
    const opened = await team.as(alice, "POST", `/api/bots/${bot.id}/tasks`, { title: "Alice's project" });
    expect(opened.status).toBe(201);
    const privateThread = opened.body.task.threadId as string;
    for (const [token, scope, marker] of [
      [owner, "", "team-FRIDAY"], [alice, "/mine", "personal-TUESDAY"], [bob, "/mine", "other-member-MONDAY"],
    ]) {
      const saved = await team.as(token!, "PUT", `/api/bots/${bot.id}/memory${scope}/file`, {
        path: "memory/project.md", text: `- The project deadline is ${marker}\n`,
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    }
    const turn = async (token: string, threadId: string) => {
      const before = requests.length;
      const sent = await team.as(token, "POST", `/api/bots/${bot.id}/messages`, { threadId, text: "What is the project deadline?" });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await expect.poll(async () => {
        const bots = (await team.as(token, "GET", "/api/bots")).body.bots as Array<{ id: string; activity?: string; busy?: boolean }>;
        const current = bots.find(entry => entry.id === bot.id);
        return requests.length > before && current?.activity !== "working" && !current?.busy;
      }, { timeout: 60_000 }).toBe(true).catch(async (error: unknown) => {
        const state = await team.as(token, "GET", `/api/threads/${threadId}/messages?limit=20`);
        throw new Error(`${JSON.stringify(state.body)}\n${fixture.logs()}`, { cause: error });
      });
      const delivered = requests.slice(before).find(request => request.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("What is the project deadline?")));
      expect(delivered).toBeDefined();
      return JSON.stringify(delivered!.messages);
    };
    const privatePrompt = await turn(alice, privateThread);
    expect(privatePrompt.match(/personal-TUESDAY/g)).toHaveLength(1);
    expect(privatePrompt.match(/team-FRIDAY/g)).toHaveLength(1);
    expect(privatePrompt).not.toContain("other-member-MONDAY");
    const teamPrompt = await turn(owner, bot.mainThreadId);
    expect(teamPrompt).toContain("team-FRIDAY");
    expect(teamPrompt).not.toContain("personal-TUESDAY");
    expect(teamPrompt).not.toContain("other-member-MONDAY");
  } finally {
    await fixture.close();
    await closeUpstream();
  }
}, hostTimeout(120_000));
