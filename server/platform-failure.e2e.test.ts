// Why a tenant's chat run failed, on a real server with real engine drivers: a provider that refuses the key, has no such
// model or is out of quota, and an engine that is not installed. The SDK's backend client reads a code and nothing else.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { createPlatformClient, createSessionClient } from "../packages/mausbot-sdk/src/index.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const context = { subject: "staff-27", resource: "case-18" };
/** What the stand-in provider answers, by the model asked for. */
const REFUSALS: Record<string, { status: number; message: string }> = {
  "refused-key": { status: 401, message: "Incorrect API key provided: sk-fixt**-key. You can find your API key at https://provider.example.test/keys." },
  "no-such-model": { status: 404, message: "The model `no-such-model` does not exist or you do not have access to it." },
  "no-credit": { status: 429, message: "You exceeded your current quota, please check your plan and billing details." },
};

it("gives the backend a code for each cause, and neither it nor a session any of the provider's words", async () => {
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const refusal = raw ? REFUSALS[JSON.parse(raw).model as string] : undefined;
    res.writeHead(refusal?.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(refusal ? { error: { message: refusal.message } } : { data: Object.keys(REFUSALS).map((id) => ({ id })) }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const closeUpstream = async () => { upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); };
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284" }, undefined, undefined, undefined, undefined, undefined, [],
    undefined, undefined, (config, dataDir) => {
      config.instances.gone = { driver: "claudeAgent", enabled: true, config: { cli: join(dataDir, "no-such-claude") } };
    }).catch(async (error) => { await closeUpstream(); throw error; });
  const { url, dataDir } = fixture.info;
  const admin = async (method: string, path: string, body: object) => {
    const response = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify(body) });
    const value = await response.json() as any;
    expect(response.ok, `${path}: ${JSON.stringify(value)}`).toBe(true);
    return value;
  };
  try {
    await admin("PATCH", "/api/config", { openaiCompat: { key: "sk-fixture-secret-key", url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`, model: "refused-key" } });
    for (const [index, [instanceId, model, failure]] of [
      ["openaiCompat", "refused-key", "engine_auth"], ["openaiCompat", "no-such-model", "model_unknown"],
      ["openaiCompat", "no-credit", "provider_limit"], ["gone", "claude-sonnet-5-5", "engine_missing"],
    ].entries()) {
      const { bot } = await admin("POST", "/api/bots", { id: `tenant-bot-${index}`, settings: { name: "Piper", modelSelection: { instanceId, model } } });
      const path = `/api/bots/${bot.id}/bot-api`;
      await admin("POST", path, { enabled: true });
      const { endpoint, key: token } = await admin("POST", path + "/platform", { action: "enable", tenant: "north" });
      const client = createPlatformClient({ endpoint, token, tenant: "north" });
      const { id } = await client.send({ ...context, message: "My private question" }, { idempotencyKey: "first" });
      await expect.poll(() => client.get(id), { timeout: hostTimeout(40_000), interval: 150 }).toMatchObject({ status: "failed", failure });
      const run = await client.get(id);
      expect(Object.keys(run).sort()).toEqual(["createdAt", "failure", "id", "kind", "resource", "status", "subject", "updatedAt"]);
      const grant = await client.createSession({ ...context, permissions: ["read"] });
      const seen = await createSessionClient({ endpoint, token: grant.token, tenant: "north" }).get(id);
      expect(seen.status).toBe("failed");
      expect(seen).not.toHaveProperty("failure");
      const said = JSON.stringify([run, seen, await client.list(), await client.events()]);
      for (const secret of ["sk-fix", "provider.example.test", "private question", dataDir, "no-such-claude", "HTTP", "exceeded"]) expect(said).not.toContain(secret);
    }
  } finally { await fixture.close(); await closeUpstream(); }
}, hostTimeout(200_000));
