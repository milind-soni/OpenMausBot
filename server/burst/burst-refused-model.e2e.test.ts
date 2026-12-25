// A swarm's parts start on the engine's small model. When the key may not use it, every part runs on the model of the
// chat that asked instead, and neither that chat nor the bot is left on another model.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../../scripts/control-omb.ts";
import { request } from "../../scripts/mcp-server.ts";
import { readUsage } from "../usage-ledger.ts";

const SOL = "gpt-6.2-sol", TERRA = "gpt-6.1-terra", LUNA = "gpt-6-luna";
const PARTS = ["Acme", "Globex"];
const on = (model: string) => ({ instanceId: "openai", model });

type Item = { role: string; content?: unknown };
const textOf = (item: Item | undefined): string => typeof item?.content === "string" ? item.content
  : Array.isArray(item?.content) ? item.content.map((part: { text?: string }) => part.text ?? "").join("") : "";

/** An OpenAI key whose project may not use Luna. `asked` holds the bot's turns, not the background text calls. */
async function openAI() {
  const asked: Array<{ model: string; user: string }> = [];
  const server = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
    if (req.url === "/v1/models") return json(200, { data: [SOL, TERRA, LUNA].map((id, age) => ({ id, created: 2_000_000_000 - age })) });
    if (req.url !== "/v1/chat/completions") return json(404, { error: { message: "Not found" } });
    let text = "";
    for await (const chunk of req) text += chunk;
    const { model, messages, tools, stream } = JSON.parse(text) as { model: string; messages: Item[]; tools?: Array<{ function: { name: string } }>; stream?: boolean };
    const user = textOf(messages.findLast((message) => message.role === "user"));
    if (tools?.length) asked.push({ model, user });
    if (model === LUNA) return json(403, { error: { message: `Project \`proj_fixture\` does not have access to model \`${LUNA}\``, type: "invalid_request_error", param: null, code: "model_not_found" } });
    // A server on this machine is given the agents tools behind use_tool.
    const useTool = /SWARM-JOB[^\n]*$/.test(user) && messages.at(-1)!.role === "user" ? tools?.find((tool) => tool.function.name.endsWith("use_tool"))?.function.name : undefined;
    const plan = { name: "swarm", arguments: { task: "Research companies", instructions: "Find when it was founded.", items: PARTS } };
    const message = useTool
      ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${asked.length}`, type: "function", function: { name: useTool, arguments: JSON.stringify(plan) } }] }
      : { role: "assistant", content: `Answered by ${model}.` };
    const finish_reason = useTool ? "tool_calls" : "stop", usage = { prompt_tokens: 1_000, completion_tokens: 10, total_tokens: 1_010 };
    if (!stream) return json(200, { choices: [{ index: 0, message, finish_reason }], usage });
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of [{ choices: [{ index: 0, delta: message, finish_reason }] }, { choices: [], usage }]) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    async close() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

it("runs every part on the chat's own model when the key may not use the small one", async () => {
  const provider = await openAI();
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, (config) => {
    config.instances.openai = { driver: "openai-compat", displayName: "OpenAI", config: { url: provider.url, key: "fixture-key", catalog: "openai" } };
  }).catch(async (error: unknown) => { await provider.close(); throw error; });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (method: string, path: string, body?: unknown) =>
    request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, session.info.url) as Promise<any>;
  const modelsFor = (text: string) => provider.asked.filter((one) => one.user.includes(text)).map((one) => one.model);
  try {
    await api("POST", "/api/instances/openai/refresh-models", {});
    const { id, activeTaskId: chat } = (await cli("new-bot", "--name", "Researcher")).bot;
    // The chat is on Terra. The bot is on Sol, and so are its new threads: the last model picked for a thread is Sol.
    await api("PATCH", `/api/bots/${id}`, { modelSelection: on(SOL) });
    await api("PATCH", `/api/bots/${id}/tasks/${chat}`, { modelSelection: on(TERRA), updateBotDefault: false });
    const other = (await api("POST", `/api/bots/${id}/tasks`, { title: "Another thread" })).task.threadId;
    await api("PATCH", `/api/bots/${id}/tasks/${other}`, { modelSelection: on(SOL), updateBotDefault: false });
    const saved = async () => (await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === id);
    const cards = async () => (await api("GET", `/api/threads/${chat}/messages?limit=200`)).messages.filter((message: any) => message.kind === "burst").map((message: any) => message.burst);

    await cli("send", "--bot", id, "--task", chat, "--text", "SWARM-JOB: research these two");
    await expect.poll(cards, { timeout: 20_000 }).toMatchObject([{ phase: "preview", total: 2, modelName: `OpenAI · ${LUNA}` }]);
    const { burstId } = (await cards())[0];
    await api("POST", `/api/bursts/${burstId}/run`, {});
    await expect.poll(async () => (await cards())[0].phase, { timeout: 30_000 }).toBe("done");
    expect((await api("GET", `/api/bursts/${burstId}`)).children.map((part: any) => [part.title, part.status, part.error])).toEqual(PARTS.map((name) => [name, "done", undefined]));
    for (const name of PARTS) expect(modelsFor(`This part: ${name}`), name).toEqual([LUNA, TERRA]);
    expect(modelsFor("The swarm you ran")).toEqual([TERRA]);

    const bot = await saved(), parts = bot.tasks.filter((task: any) => task.openedBy?.burstId === burstId);
    expect({ bot: bot.modelSelection, newThreads: bot.newThreadModel, chat: bot.tasks.find((task: any) => task.threadId === chat).modelSelection, parts: parts.map((task: any) => task.modelSelection) })
      .toEqual({ bot: on(SOL), newThreads: undefined, chat: on(TERRA), parts: [on(TERRA), on(TERRA)] });
    const booked = async () => (await readUsage(session.info.dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) }))
      .filter((row) => parts.some((task: any) => task.threadId === row.threadId)).map((row) => row.model);
    await expect.poll(booked, { timeout: 10_000 }).toEqual([TERRA, TERRA]);

    // The refusal is remembered: the chat still answers on its own model, and its next swarm is planned on it.
    expect((await cli("wait", "--bot", id, "--task", chat, "--timeout", "20")).status).toBe("settled");
    await cli("send", "--bot", id, "--task", chat, "--text", "SWARM-JOB: and these two");
    await expect.poll(cards, { timeout: 20_000 }).toMatchObject([{ phase: "done" }, { phase: "preview", modelName: `OpenAI · ${TERRA}` }]);
    expect(new Set(modelsFor("SWARM-JOB: and these two"))).toEqual(new Set([TERRA]));
  } finally {
    await session.close();
    await provider.close();
  }
}, 120_000);
