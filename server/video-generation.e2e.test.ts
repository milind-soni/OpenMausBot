import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { VIDEO_DAY_FILE } from "./video-daily-cap.ts";

const botSchema = z.object({ bot: z.object({ id: z.string(), activeTaskId: z.string() }) });
const evidenceSchema = z.object({
  botId: z.string(),
  evidence: z.array(z.object({
    step: z.unknown().optional(),
    result: z.object({ tools: z.array(z.object({ name: z.string() })).optional() }).optional(),
    response: z.object({ result: z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })) }) }).optional(),
  })),
});
const roomsSchema = z.object({ groups: z.array(z.object({ id: z.string(), messages: z.array(z.object({ kind: z.string(), goalRun: z.object({ status: z.string() }).optional() })) })) });

interface VideoFixture {
  api: (path: string, body?: unknown, method?: string) => Promise<unknown>;
  newBot: (name: string) => Promise<z.infer<typeof botSchema>["bot"]>;
  ask: (bot: { id: string; activeTaskId: string }, text: string) => Promise<void>;
  savePlan: (plan: Record<string, unknown>) => void;
  turnOf: (botId: string) => z.infer<typeof evidenceSchema>;
  spentAnything: () => boolean;
}

async function withVideoFixture(test: (f: VideoFixture) => Promise<void>) {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } });
  const planPath = join(session.info.dataDir, "room-plan.json");
  try {
    await test({
      api: (path, body, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url),
      newBot: async (name) => botSchema.parse(await cli("new-bot", "--name", name)).bot,
      ask: async (bot, text) => {
        await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", text);
        await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30");
      },
      savePlan: (plan) => writeFileSync(planPath, JSON.stringify(plan)),
      turnOf: (botId) => {
        const lines = existsSync(`${planPath}.evidence.jsonl`) ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean) : [];
        const turn = lines.map((line) => evidenceSchema.parse(JSON.parse(line))).find((entry) => entry.botId === botId);
        if (!turn) throw new Error(`no scripted turn was recorded for ${botId}`);
        return turn;
      },
      spentAnything: () => existsSync(join(session.info.dataDir, VIDEO_DAY_FILE)),
    });
  } finally {
    await session.close();
  }
}

const listedTools = (turn: z.infer<typeof evidenceSchema>) => turn.evidence[0]?.result?.tools?.map((tool) => tool.name) ?? [];
const FIXTURE_KEY = { openrouter: { key: "sk-or-v1-fixture-not-a-real-key" } };

it("shows generate_video to a bot before a key is saved, so it can ask for one, and after", async () => withVideoFixture(async (f) => {
  const before = await f.newBot("No clip bot");
  f.savePlan({ [before.id]: { steps: [], reply: "I need a key first." } });
  await f.ask(before, "Make a clip.");
  expect(listedTools(f.turnOf(before.id))).toContain("generate_video");

  await f.api("/api/config", FIXTURE_KEY, "PUT");
  const after = await f.newBot("Clip bot");
  f.savePlan({ [after.id]: { steps: [], reply: "Ready." } });
  await f.ask(after, "Make a clip.");
  expect(listedTools(f.turnOf(after.id))).toContain("generate_video");
}), 90_000);

it("makes no clip for a goal's coordinator, a turn no person's own message started, and spends nothing", async () => withVideoFixture(async (f) => {
  await f.api("/api/config", FIXTURE_KEY, "PUT");
  const lead = await f.newBot("Goal lead");
  const helper = await f.newBot("Goal helper");
  f.savePlan({
    [lead.id]: {
      steps: [{ tool: "generate_video", arguments: { prompt: "an owl lands on a brass compass" }, expectError: true }],
      reply: "Done.\n<openmaus-goal>{\"status\":\"completed\",\"detail\":\"No clip.\"}</openmaus-goal>",
    },
  });
  const room = z.object({ group: z.object({ id: z.string() }) }).parse(await f.api("/api/groups", {
    name: "Clip room", memberIds: [lead.id, helper.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
  })).group;
  await f.api(`/api/groups/${room.id}/messages`, { text: "Make a clip", mode: "goal", sendId: "goal_send_video_1234" });
  await expect.poll(async () => roomsSchema.parse(await f.api("/api/bots?messages=30", undefined, "GET")).groups
    .find((group) => group.id === room.id)?.messages.find((message) => message.kind === "goal.run")?.goalRun?.status, { timeout: 30_000 }).toBe("completed");
  const answer = f.turnOf(lead.id).evidence.find((entry) => entry.step)?.response?.result;
  expect(answer?.isError).toBe(true);
  expect(answer?.content[0]?.text).toContain("Clips are made only for a person's own message");
  expect(f.spentAnything()).toBe(false);
}), 90_000);
