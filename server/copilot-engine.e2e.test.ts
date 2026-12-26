import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("moves one bot and one conversation between Claude, GitHub Copilot and a custom ACP agent through the picker's routes", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, ["copilot", "customAcp"]);
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const lines = (file: string): any[] => {
    const path = join(dataDir, file);
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  };
  /** The model of every message Copilot was sent. */
  const copilotModels = () => lines("copilot-calls.jsonl").reduce<{ model?: string; sent: Array<string | undefined> }>(({ model, sent }, { call, modelId }) =>
    call === "switchTo" ? { model: modelId, sent } : { model, sent: call === "send" ? [...sent, model] : sent }, { sent: [] }).sent;
  const customPrompts = () => lines("custom-acp-launch.json.prompts.jsonl");
  const turn = async (botId: string, threadId: string, text: string) => {
    await cli("send", "--bot", botId, "--task", threadId, "--text", text);
    expect((await cli("wait", "--bot", botId, "--task", threadId, "--timeout", "25")).status).toBe("settled");
  };
  try {
    const copilot = (await api("POST", "/api/instances/githubCopilot/refresh-models", {})).instances
      .find((entry: any) => entry.instanceId === "githubCopilot");
    expect(copilot).toMatchObject({ driverKind: "copilotAgent", access: "subscription", snapshot: { state: "available" } });
    expect(copilot.snapshot.authenticated).toBe(true);
    expect(copilot.models.options.map((option: any) => option.id)).toEqual(["auto", "gpt-5.4", "claude-haiku-4.5"]);
    const custom = (await api("POST", "/api/instances/myAgent/refresh-models", {})).instances
      .find((entry: any) => entry.instanceId === "myAgent");
    expect(custom.models.options).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "agent-default", custom: true }), expect.objectContaining({ id: "fixture-deep", custom: true }),
    ]));
    for (const starter of (await api("GET", "/api/bots")).bots.filter((bot: any) => bot.chiefOfStaff)) {
      await api("PATCH", `/api/bots/${starter.id}`, { chiefOfStaff: false });
    }
    const bot = (await cli("new-bot", "--name", "Engine hopper")).bot;
    const thread: string = bot.activeTaskId ?? bot.threadId;
    const claude = bot.modelSelection;
    expect(claude.instanceId).toBe("claude");
    await turn(bot.id, thread, "on claude");

    // The bot's own engine, as the picker saves it with no conversation open.
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "githubCopilot", model: "gpt-5.4" } });
    await turn(bot.id, thread, "on copilot");
    expect(copilotModels().at(-1)).toBe("gpt-5.4");
    // The strict route checks the id against the refreshed catalog.
    await api("PATCH", `/api/bots/${bot.id}/model`, { instanceId: "githubCopilot", model: "claude-haiku-4.5" });
    await api("PATCH", `/api/bots/${bot.id}/model`, { instanceId: "githubCopilot", model: "not-offered" }, 400);
    await turn(bot.id, thread, "on haiku");
    expect(copilotModels().at(-1)).toBe("claude-haiku-4.5");

    // One conversation, as the picker saves it with that conversation open.
    await api("PATCH", `/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "myAgent", model: "fixture-deep" } });
    await turn(bot.id, thread, "on custom");
    expect(customPrompts().at(-1)).toMatchObject({ model: "fixture-deep" });

    await api("PATCH", `/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: claude });
    const copilotTurns = copilotModels().length, customTurns = customPrompts().length;
    await turn(bot.id, thread, "back on claude");
    expect(copilotModels()).toHaveLength(copilotTurns);
    expect(customPrompts()).toHaveLength(customTurns);
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: claude });
    const saved = (await api("GET", "/api/bots")).bots.find((row: any) => row.id === bot.id);
    expect(saved.modelSelection).toMatchObject({ instanceId: "claude", model: claude.model });
    const messages = (await api("GET", `/api/threads/${thread}/messages?limit=50`)).messages;
    expect(messages.filter((message: any) => message.role === "bot" && message.kind === "text" && message.turnId).map((message: any) => message.text)).toEqual([
      "hello from fake claude", "Hello from Copilot", "Hello from Copilot", "hello from fake acp", "hello from fake claude",
    ]);
  } finally {
    await fixture.close();
  }
}, 120_000);

/** Verifies routine create and update calls through the MCP server of the bot's own chat. */
async function createAndUpdateRoutineThroughCopilotTools() {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, ["copilot"]);
  const { url, dataDir, logPath } = fixture.info;
  const evidence: unknown[] = [{ fixture: fixture.info }];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(200);
    return result;
  };
  const cli = async (...args: string[]) => {
    const result = await runControlOmb([...args, "--url", url]) as any;
    evidence.push({ command: args, result });
    return result;
  };
  try {
    expect((await cli("doctor")).ok).toBe(true);
    const bot = (await cli("new-bot", "--name", "Copilot routines")).bot;
    const threadId = bot.activeTaskId;
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "githubCopilot", model: "auto" } });
    const schedule = { type: "cron", expression: "0 9 1 * *", timeZone: "UTC" };
    const turn = async (text: string, args: object) => {
      writeFileSync(join(dataDir, "copilot.json"), JSON.stringify({ turns: { [text]: [{ mcp: "agents", call: "trigger", args }] } }));
      await cli("send", "--bot", bot.id, "--task", threadId, "--text", text);
      expect((await cli("wait", "--bot", bot.id, "--task", threadId, "--timeout", "25")).status).toBe("settled");
      evidence.push({ messages: await cli("messages", "--bot", bot.id, "--task", threadId) });
    };
    await turn("Create a monthly report routine.", { action: "create", when: "schedule", name: "Copilot report",
      instructions: "Summarize synthetic fixture activity without external services.", schedule });
    const routine = (await api("GET", "/api/routines")).routines.find((routine: any) => routine.botId === bot.id);
    expect(routine).toMatchObject({ name: "Copilot report", enabled: true, schedule });
    await turn("Rename the report routine.", { action: "update", trigger_id: routine.id, name: "Updated Copilot report" });
    const saved = (await api("GET", "/api/routines")).routines.find((row: any) => row.id === routine.id);
    expect(saved).toMatchObject({ name: "Updated Copilot report", schedule });
    const persisted = JSON.parse(readFileSync(join(dataDir, "routines.json"), "utf8"));
    expect(persisted.routines.find((row: any) => row.id === routine.id)).toMatchObject({ name: "Updated Copilot report", schedule });
    evidence.push({ saved });
  } finally {
    const evidencePath = `${logPath}.copilot-tools.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.info(JSON.stringify({ logPath, evidencePath }));
    await fixture.close();
  }
}

it("creates and updates a routine through the tools of a Copilot chat", createAndUpdateRoutineThroughCopilotTools, 90_000);
