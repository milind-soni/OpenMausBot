import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import type { WireBot } from "../shared/wire.ts";

const GOOD = "hsk_good_0123456789abcdefghij";
const MEMORY = "The launch venue is the Blue Room on Pier 7.";

it("allows switching off memory with an invalid saved address but refuses to activate it", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined,
    config => { config.hindsight = { enabled: true, url: "not a URL" }; });
  try {
    const save = (hindsight: object) => fetch(`${fixture.info.url}/api/config`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ hindsight }),
    });
    const off = await save({ enabled: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ hindsight: { enabled: false, configured: false } });
    expect((await save({ enabled: true })).status).toBe(400);
    expect((await save({ enabled: false, url: "still invalid" })).status).toBe(400);
  } finally {
    await fixture.close();
  }
}, 60_000);

async function body(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
}

it("turned on with a checked key, Hindsight's memories reach a 1:1 turn, the exchange is kept, and its tools are mounted", async () => {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const stub = createServer(async (req, res) => {
    const path = req.url ?? "";
    calls.push({ method: req.method ?? "", path, body: await body(req) });
    res.setHeader("content-type", "application/json");
    if (path.startsWith("/proxy/") && !req.headers.authorization) {
      return res.end(JSON.stringify({ results: [{ text: MEMORY }] }));
    }
    if (req.headers.authorization !== `Bearer ${GOOD}`) return res.writeHead(401).end(JSON.stringify({ detail: "Invalid or expired API key" }));
    if (path.endsWith("/v1/default/banks")) return res.end(JSON.stringify({ banks: [] }));
    if (path.endsWith("/memories/recall")) return res.end(JSON.stringify({ results: [{ id: "m1", text: MEMORY, type: "world", mentioned_at: "2026-12-01T10:00:00Z" }] }));
    if (path.endsWith("/memories")) return res.end(JSON.stringify({ success: true }));
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const scratch = mkdtempSync(join(tmpdir(), "omb-hindsight-"));
  const prompts = join(scratch, "prompts.jsonl");
  const fixture = await launchVerificationServer({ ...process.env, OMB_HINDSIGHT_API_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, FAKE_CLAUDE_PROMPTS: prompts });
  const control = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]);
  const api = async (path: string, method = "GET", payload?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const sent = () => { try { return readFileSync(prompts, "utf8"); } catch { return ""; } };
  const turn = async (bot: WireBot, text: string) => {
    await control("send", "--bot", bot.id, "--task", bot.threadId, "--text", text);
    expect(await control("wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30")).toMatchObject({ status: "settled" });
  };
  try {
    const refused = await api("/api/config", "PUT", { hindsight: { key: "hsk_wrong_0123456789abcdefghij" } });
    expect(refused).toMatchObject({ status: 400, body: { code: "key_rejected" } });
    expect(refused.body.error).toContain("Hindsight didn't accept this key");

    const saved = await api("/api/config?secretStorage=external", "PUT", { hindsight: { key: GOOD } });
    expect(saved.status).toBe(200);
    expect(saved.body.hindsight).toEqual({ configured: true, last4: "ghij", enabled: false });
    expect(JSON.stringify(saved.body)).not.toContain(GOOD);
    const disk = JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8"));
    expect(disk.hindsight, "the desktop's store holds the key, not config.json").toEqual({ key: "" });

    const { body: { bot } } = await api("/api/bots", "POST", { name: "Memo" }) as { body: { bot: WireBot } };
    await turn(bot, "Where is the launch party happening?");
    expect(calls.filter((call) => call.path.includes("/banks/")), "nothing reaches Hindsight while it is off").toEqual([]);

    expect((await api("/api/config", "PATCH", { hindsight: { enabled: true } })).body.hindsight).toEqual({ configured: true, last4: "ghij", enabled: true });
    const before = sent().length;
    await turn(bot, "Where is the launch party happening?");
    const turnText = sent().slice(before);
    expect(turnText).toContain("Recalled from Hindsight");
    expect(turnText).toContain(MEMORY);
    const bank = `mausbot-${bot.id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    expect(calls.find((call) => call.path === `/v1/default/banks/${bank}/memories/recall`)?.body).toMatchObject({ query: "Where is the launch party happening?" });
    await expect.poll(() => calls.find((call) => call.path === `/v1/default/banks/${bank}/memories`)?.body, { timeout: 10_000 }).toMatchObject({
      async: true,
      items: [{ content: expect.stringContaining("User: Where is the launch party happening?\nMemo: "), context: "MausBot conversation with Memo" }],
    });
    const launched = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
    expect(Object.keys(launched.mcpConfig?.mcpServers ?? {})).toContain("hindsight-memory");

    const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/proxy`;
    const save = (hindsight: object) => api("/api/config", "PATCH", { hindsight });
    calls.length = 0;
    expect(await save({ url: `${url}?token=secret`, key: GOOD })).toMatchObject({ status: 400, body: { code: "hindsight_bad_url" } });
    expect(await save({ url })).toMatchObject({ status: 400, body: { code: "hindsight_key_required_for_change" } });
    expect(calls).toHaveLength(0);
    expect((await save({ url: `${url}/`, key: GOOD })).status).toBe(200);
    const stored = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).hindsight;
    expect(stored().enabled).not.toBe(true);
    expect((await api("/api/config", "GET")).body.hindsight.enabled).toBe(true);
    expect((await save({ key: GOOD })).status).toBe(200);
    expect(calls.map(call => call.path)).toEqual(["/proxy/v1/default/banks", "/proxy/v1/default/banks"]);
    expect((await save({ url: "https://api.hindsight.ai.", key: "" })).body.hindsight.configured).toBe(false);
    expect((await save({ url })).body.hindsight).toMatchObject({ enabled: true, configured: true, url });
    const start = sent().length;
    await turn(bot, "Please remind me of the party venue again?");
    expect(sent().slice(start)).toContain(MEMORY);
    await expect.poll(() => calls.map(call => call.path)).toContain(`/proxy/v1/default/banks/${bank}/memories`);
    expect(calls.map(call => call.path)).toContain(`/proxy/v1/default/banks/${bank}/memories/recall`);
    const proxied = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
    expect(proxied.mcpConfig.mcpServers["hindsight-memory"].url).toBe(`${url}/mcp/${bank}/`);
    expect((await save({ enabled: false })).body.hindsight.enabled).toBe(false);
    expect((await save({ enabled: true })).body.hindsight.enabled).toBe(true);
    expect((await save({ url: "" })).body.hindsight.enabled).toBe(true);
    expect(stored().enabled).toBe(true);
  } finally {
    await fixture.close();
    await new Promise((resolve) => stub.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
}, 180_000);
