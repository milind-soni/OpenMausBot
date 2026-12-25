import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { createAdminClient, createPlatformClient, createSessionClient } from "../packages/mausbot-sdk/src/index.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { tenantLicence } from "./testing/tenant-licence.ts";

const layer = existsSync(join(import.meta.dirname, "..", "enterprise", "server", "index.ts"));

it.skipIf(!layer)("adds up what each customer costs, keeps a removed one's spend under its name, and shows none of it to a customer", async () => {
  const licence = tenantLicence(2);
  const answers = join(licence.dir, "answers");
  writeFileSync(answers, "");
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: answers }, undefined, undefined, undefined, licence);
  const { url } = fixture.info;
  const post = async (path: string, body: object) => {
    const res = await fetch(url + path, { method: "POST", headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(res.ok, await res.clone().text()).toBe(true);
    return res.json() as Promise<any>;
  };
  const pair = async (label: string, scopes: string[]) => (await post("/api/auth/pair", { label, code: (await post("/api/auth/pairing", { label, scopes })).code })).token as string;
  try {
    const admin = createAdminClient({ endpoint: url, token: await pair("Billing job", ["admin", "client"]) });
    const customer = async (id: string, tenant: string) => {
      const { installation } = await admin.bots.provision({ id, name: `${tenant} help`, tenant, instructions: "Answer briefly." });
      return { installation, api: createPlatformClient({ endpoint: installation.endpoint, tenant, token: installation.key }) };
    };
    const wait = { timeout: hostTimeout(40_000), interval: 120 };
    const chat = async (api: ReturnType<typeof createPlatformClient>, key: string) => {
      const run = await api.send({ subject: "user-1", resource: "booking-1", message: "Can I still get a refund?" }, { idempotencyKey: key });
      await expect.poll(() => api.get(run.id), wait).toMatchObject({ status: "completed" });
      return run;
    };
    const north = await customer("north001", "north");
    const stock = await customer("north002", "north");
    const south = await customer("south001", "south");
    const asked = await chat(north.api, "north-1");
    await chat(north.api, "north-2");
    await chat(south.api, "south-1");
    await stock.api.setSenders([north.installation.id]);
    const handedOn = await north.api.delegate({ target: stock.installation.id, sourceRunId: asked.id, instruction: "Check the booking" }, { idempotencyKey: "handed-on" });
    await expect.poll(() => north.api.get(handedOn.id), wait).toMatchObject({ status: "completed" });
    const own = (await runControlOmb(["new-bot", "--name", "Own work", "--url", url]) as { bot: { id: string } }).bot.id;
    await runControlOmb(["send", "--bot", own, "--text", "Tidy my notes", "--url", url]);
    await runControlOmb(["wait", "--bot", own, "--timeout", "30", "--url", url]);

    const today = new Date().toISOString().slice(0, 10);
    const days = { from: today, to: today };
    const spent = async () => (await admin.usage.tenants(days)).tenants.map(({ tenant, turns, costUsd }) => [tenant, turns, Number(costUsd?.toFixed(6))]);
    await expect.poll(spent, wait).toEqual([["north", 3, 0.03], ["south", 1, 0.01], [null, 1, 0.01]]);

    rmSync(answers);
    const cutOff = await south.api.send({ subject: "user-1", resource: "booking-1", message: "And by when?" }, { idempotencyKey: "south-2" });
    await expect.poll(() => south.api.get(cutOff.id), wait).toMatchObject({ status: "running" });
    await admin.bots.disable("south001", "south");
    writeFileSync(answers, "");
    await expect.poll(spent, wait).toEqual([["north", 3, 0.03], ["south", 2, 0.02], [null, 1, 0.01]]);
    await admin.bots.remove("south001");
    expect(await spent()).toEqual([["north", 3, 0.03], ["south", 2, 0.02], [null, 1, 0.01]]);

    const query = `from=${today}&to=${today}`;
    const insights = await (await fetch(`${url}/api/usage/insights?${query}&tz=UTC`)).json() as any;
    expect(insights.customers.map((entry: any) => [entry.label, entry.turns])).toEqual([["north", 3], ["south", 2], ["", 1]]);
    const csv = (await (await fetch(`${url}/api/usage.csv?${query}`)).text()).trim().split("\n").map((line) => line.split(",").at(-1));
    expect([csv[0], ...csv.slice(1).sort()]).toEqual(["customer", "", "north", "north", "north", "south", "south"]);

    const { token: session } = await north.api.createSession({ subject: "user-1", resource: "booking-1", permissions: ["read", "chat"] });
    expect((await createSessionClient({ endpoint: north.installation.endpoint, tenant: "north", token: session }).list()).runs).not.toHaveLength(0);
    const { key, workerKey, monitorKey } = north.installation;
    for (const token of [key, workerKey, monitorKey, session, await pair("Chat only", ["client"])]) {
      for (const path of [`/api/usage?${query}&groupBy=customer`, `/api/usage.csv?${query}`, `/api/usage/insights?${query}&tz=UTC`]) {
        const res = await fetch(url + path, { headers: { authorization: `Bearer ${token}` } });
        expect(res.status, path).toBe(403);
        expect(await res.text()).not.toContain("south");
      }
    }
  } finally {
    try { await fixture.close(); } finally { await removeTempDir(licence.dir); }
  }
}, hostTimeout(150_000));
