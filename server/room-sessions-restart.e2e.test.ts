import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { runControlOmb } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";

const NOTE = "[Messages this conversation received since your last turn in this room, oldest first. Your session already holds the conversation before them.]";

it("resumes a room member's recorded session after the server restarts", async () => {
  const promptsDir = mkdtempSync(join(tmpdir(), "omb-room-sessions-restart-"));
  const promptsPath = join(promptsDir, "prompts.jsonl");
  const previous = {
    version: process.env.FAKE_CLAUDE_VERSION,
    prompts: process.env.FAKE_CLAUDE_PROMPTS,
  };
  process.env.FAKE_CLAUDE_VERSION = "2.1.270";
  process.env.FAKE_CLAUDE_PROMPTS = promptsPath;
  const server = await launchRestartableServer({ scripted: true });
  try {
    const control = (...args: string[]) => runControlOmb([...args, "--url", server.url]) as Promise<any>;
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(server.url + path, {
        method, headers: body ? { "content-type": "application/json" } : undefined,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: await response.json().catch(() => null) as any };
    };
    const { bot } = await control("new-bot", "--name", "Editor");
    const { channel } = await control("new-channel", "--name", "Edit bay", "--members", bot.id);
    expect((await api("PATCH", "/api/config", { context: { roomSessions: true } })).status).toBe(200);

    writeFileSync(server.planPath, JSON.stringify({ [bot.id]: { reply: "Intro cut. BRAVO_R" } }));
    await control("send-channel", "--channel", channel.id, "--text", "@Editor Cut the intro. ALPHA_R");
    expect(await control("wait", "--channel", channel.id, "--timeout", "40")).toMatchObject({ status: "settled" });

    const threadId = channel.activeTaskId as string;
    const savedPath = join(server.dataDir, "room-sessions.json");
    const saved = JSON.parse(readFileSync(savedPath, "utf8"));
    const session = saved.threads[threadId][bot.id].handed.session;
    expect(session).toEqual(expect.any(String));
    expect(readFileSync(promptsPath, "utf8").trim().split("\n")).toHaveLength(1);

    await server.stop();
    await server.start();
    writeFileSync(server.planPath, JSON.stringify({ [bot.id]: { reply: "Middle trimmed. DELTA_R" } }));
    await control("send-channel", "--channel", channel.id, "--text", "@Editor Trim the middle. CHARLIE_R");
    expect(await control("wait", "--channel", channel.id, "--timeout", "40")).toMatchObject({ status: "settled" });

    const prompts = readFileSync(promptsPath, "utf8").trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { message?: { content?: unknown } });
    expect(prompts).toHaveLength(2);
    const content = prompts[1]!.message?.content;
    const text = typeof content === "string" ? content
      : Array.isArray(content) ? content.map((block: any) => typeof block === "string" ? block : block?.text ?? "").join("\n") : "";
    expect(text).toContain(NOTE);
    expect(text).toContain("CHARLIE_R");
    expect(text).not.toContain("ALPHA_R");
    expect(text).not.toContain("BRAVO_R");
    expect(JSON.parse(readFileSync(savedPath, "utf8")).threads[threadId][bot.id].handed.session).toBe(session);
  } finally {
    await server.close().catch(() => {});
    if (previous.version === undefined) delete process.env.FAKE_CLAUDE_VERSION;
    else process.env.FAKE_CLAUDE_VERSION = previous.version;
    if (previous.prompts === undefined) delete process.env.FAKE_CLAUDE_PROMPTS;
    else process.env.FAKE_CLAUDE_PROMPTS = previous.prompts;
    rmSync(promptsDir, { recursive: true, force: true });
  }
}, hostTimeout(120_000));
