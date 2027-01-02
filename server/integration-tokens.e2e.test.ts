import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fixture: VerificationServer | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

it("serves scoped integration tokens on /v1 through the real server routing", async () => {
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284" });
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const bot = (await runControlOmb(["new-bot", "--name", "Scout", "--url", url]) as { bot: { id: string } }).bot;

  expect(await api("GET", "/api/integration-tokens")).toMatchObject({ status: 200, body: { enabled: false, tokens: [] } });
  expect(await api("POST", "/api/integration-tokens/settings", { enabled: true })).toMatchObject({ status: 200, body: { enabled: true } });
  const created = await api("POST", "/api/integration-tokens", { name: "E2E", botIds: [bot.id], actions: ["send", "read"], expiresInDays: 1 });
  expect(created.status).toBe(201);
  const secret = created.body.secret as string;
  expect(secret).toMatch(/^omb_int_/);
  expect(readFileSync(join(dataDir, "integration-tokens.json"), "utf8")).not.toContain(secret);

  const me = await fetch(`${url}/v1/me`, {
    headers: { authorization: `Bearer ${secret}`, cookie: "omb_session=not-a-session", "x-forwarded-for": "203.0.113.5" },
  });
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({ token: { id: created.body.token.id, botIds: [bot.id], actions: ["send", "read"] } });
  expect((await fetch(`${url}/v1/me`, { headers: { cookie: "omb_session=not-a-session" } })).status).toBe(401);

  expect((await api("DELETE", `/api/integration-tokens/${created.body.token.id}`)).status).toBe(200);
  expect((await fetch(`${url}/v1/me`, { headers: { authorization: `Bearer ${secret}` } })).status).toBe(401);
}, hostTimeout(180_000));
