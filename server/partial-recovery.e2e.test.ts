import { AUTO_RETRY_LEAD } from "./incidents.ts";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it.each([[503, true], [429, true], [503, false]] as const)("HTTP %i retries once with backup success=%s", async (code, succeeds) => {
  const calls: string[] = [];
  const promptCounts: number[] = [];
  const provider = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture/main" }, { id: "fixture/backup" }] }));
      return;
    }
    if (req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, messages, stream } = JSON.parse(body);
    if (!stream && messages.length === 1 && /title/i.test(messages[0].content)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Greeting" } }] }));
      return;
    }
    promptCounts.push(messages.filter((m: { role: string; content: string }) =>
      m.role === "user" && JSON.stringify(m.content).includes("short greeting")).length);
    calls.push(JSON.stringify(messages).includes(AUTO_RETRY_LEAD) ? model + ":incident" : model);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(model === "fixture/main" || !succeeds
      ? 'data: {"choices":[{"delta":{"content":"I started the reply."}}]}\n\ndata: {"error":{"code":' + code + ',"message":"provider unavailable"}}\n\n'
      : 'data: {"choices":[{"delta":{"content":"Completed by backup."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, config => {
      for (const id of ["first", "second"]) config.instances[id] = {
        driver: "openai-compat", displayName: id,
        config: { url: "http://127.0.0.1:" + address.port + "/v1", key: "fixture-key", tools: false },
      };
    });
    try {
      const { url } = fixture.info;
      const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
      const api = async (method: string, path: string, body: unknown) => {
        const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, body: JSON.stringify(body) });
        expect(response.ok, path + " " + response.status).toBe(true);
      };
      for (const id of ["first", "second"]) await api("POST", "/api/instances/" + id + "/refresh-models", {});
      const { bot } = await control("new-bot", "--name", "Interrupted reply");
      const threadId = bot.activeTaskId;
      await api("PATCH", "/api/bots/" + bot.id + "/tasks/" + threadId, { modelSelection: { instanceId: "first", model: "fixture/main" }, updateBotDefault: true });
      await api("PATCH", "/api/bots/" + bot.id, { fallback: [{ instanceId: "second", model: "fixture/backup" }] });
      const args = ["--bot", bot.id, "--task", threadId];
      const text = "Reply with a short greeting.";
      await control("send", ...args, "--text", text);
      const result = await control("wait", ...args, "--timeout", "30");
      const { messages } = await control("messages", ...args, "--limit", "30");
      // The Chief can independently retry a failed backup after the incident is filed.
      const incident = !succeeds && calls.at(-1) === "fixture/backup:incident";
      expect(calls).toEqual(["fixture/main", "fixture/backup", ...(incident ? ["fixture/backup:incident"] : [])]);
      expect(promptCounts).toEqual(calls.map(() => 1));
      expect(result.status).toBe(succeeds ? "settled" : "failed");
      expect(messages.filter((m: any) => m.role === "user" && m.text === text)).toHaveLength(1);
      expect(messages.some((m: any) => m.text === "Completed by backup.")).toBe(succeeds);
    } finally { await fixture.close(); }
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
}, 90_000);
