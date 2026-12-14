import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { monthToDateSpend } from "./spend.ts";

it("books a local OpenAI-compatible turn without counting its estimate as billed", async () => {
  const provider = createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "claude-sonnet-5" }] }));
      return;
    }
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as { stream?: boolean };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Local title" }, finish_reason: "stop" }] }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      'data: {"choices":[{"index":0,"delta":{"content":"Local reply."},"finish_reason":"stop"}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":40}}}\n\n' +
      "data: [DONE]\n\n",
    );
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("fixture provider address missing");
  const closeProvider = async () => {
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  };
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, (config) => {
    config.instances.local = {
      driver: "openai-compat", displayName: "Local fixture",
      config: { url: `http://127.0.0.1:${address.port}/v1`, key: "fixture-key", model: "claude-sonnet-5", tools: false },
    };
  }).catch(async (error: unknown) => { await closeProvider(); throw error; });
  try {
    const control = (args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
    const created = await control(["new-bot", "--name", "Local usage"]);
    await control(["set-model", "--bot", created.bot.id, "--instance", "local", "--model", "claude-sonnet-5"]);
    await control(["send", "--bot", created.bot.id, "--text", "Book this local turn"]);
    expect((await control(["wait", "--bot", created.bot.id, "--timeout", "30"])).status).toBe("settled");

    const file = join(fixture.info.dataDir, "usage", `${new Date().toISOString().slice(0, 7)}.jsonl`);
    const rows = () => !existsSync(file) ? [] : readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    await expect.poll(() => rows().length).toBe(2);
    const row = rows().find((entry) => entry.botId === created.bot.id && entry.input === 100);
    const expectedCost = (60 * 2 + 40 * 0.2 + 20 * 10) / 1_000_000;
    expect(row).toMatchObject({
      botId: created.bot.id, instanceId: "local", driverKind: "openai-compat", model: "claude-sonnet-5",
      input: 100, cachedInput: 40, output: 20, billing: "local", costSource: "estimated",
    });
    expect(row.costUsd).toBeCloseTo(expectedCost, 12);
    expect(monthToDateSpend(fixture.info.dataDir)).toBeCloseTo(expectedCost, 12);
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ trigger: { kind: "bot" }, input: 0, output: 0, costUsd: null, billing: "local" });

    const today = new Date().toISOString().slice(0, 10);
    const insights = await (await fetch(`${fixture.info.url}/api/usage/insights?from=${today}&to=${today}&tz=UTC`)).json() as any;
    expect(insights.totals).toMatchObject({ turns: 2, unpriced: 1, input: 60, cachedInput: 40, output: 20, billedCostUsd: 0, planCostUsd: 0 });
    expect(insights.totals.costUsd).toBeCloseTo(expectedCost, 12);
    expect(insights.models[0]).toMatchObject({ turns: 2, input: 60, cachedInput: 40, output: 20, billedCostUsd: 0, planCostUsd: 0 });

    const usage = await (await fetch(`${fixture.info.url}/api/usage?groupBy=model`)).json() as any;
    expect(usage.total).toMatchObject({ turns: 2, unpriced: 1, input: 100, cachedInput: 40, output: 20 });
    expect(usage.notBilled).toEqual({ usd: expectedCost, turns: 1, localUsd: expectedCost, localTurns: 1 });

    const chatUsage = async () => {
      const bot = (await (await fetch(`${fixture.info.url}/api/bots?messages=0`)).json() as any).bots.find((entry: any) => entry.id === created.bot.id);
      return bot.tasks.find((one: any) => one.threadId === bot.threadId)?.usage;
    };
    await expect.poll(async () => (await chatUsage())?.billing).toBe("local");
    expect((await chatUsage()).costUsd).toBeCloseTo(expectedCost, 12);
    console.info(JSON.stringify(fixture.info));
  } finally {
    await fixture.close();
    await closeProvider();
  }
}, 120_000);
