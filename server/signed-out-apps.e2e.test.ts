import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";
import { startBrokerFake, type BrokerFake } from "./testing/broker-fake.ts";

// An app its provider signed out, end to end on a real server (temporary home, scripted engine) against the
// connected-apps service's own code with a fake Composio behind it: the person is told once, in the chat of the bot that
// needs the app, and after the sign-in everything that was set up on the old account goes on with the new one.
// The person is told by day only, so their zone is one where it is midday when this starts.
const MIDDAY_ZONE = (() => { const offset = 12 - new Date().getUTCHours(); return offset === 0 ? "UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`; })();
/** The server looks once a minute. */
const WITHIN_TWO_MINUTES = { timeout: 120_000, interval: 250 };

let broker: BrokerFake;
let owner: { id: string; token: string; userId: string };
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  broker = await startBrokerFake();
  owner = await broker.install();
  fixture = await launchVerificationServer({ ...process.env, TZ: MIDDAY_ZONE, OMB_COMPOSIO_BROKER_URL: broker.url, OMB_COMPOSIO_BROKER_TOKEN: owner.token });
}, 60_000);

afterAll(async () => {
  await fixture?.close();
  await broker?.close();
  vi.restoreAllMocks();
});

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json() as any;
  expect(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(value)}`).toBe(true);
  return value;
}

it("tells the person once where the app was used, and goes on with the account they sign in to again", async () => {
  const old = broker.account(owner.userId, "gmail", "sales");
  const { bot } = await api("POST", "/api/bots", { name: "Scout" });
  await api("PATCH", `/api/bots/${bot.id}`, { connectorScopes: { apps: { gmail: "write" }, accounts: { gmail: [old] } } });
  const { trigger } = await api("POST", "/api/app-triggers", { botId: bot.id, name: "New email", prompt: "Sum it up.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: old });
  const { routine } = await api("POST", "/api/routines", { botId: bot.id, name: "Morning mail", prompt: "Read my mail.", checks: ["mail"], accounts: { gmail: old },
    schedule: { type: "cron", expression: "30 7 * * *", timeZone: "UTC" } });
  const automation = async () => (await api("GET", "/api/app-triggers")).triggers.find((one: any) => one.id === trigger.id);
  const morning = async () => (await api("GET", "/api/routines")).routines.find((one: any) => one.id === routine.id);
  const cards = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).messages as any[]).filter((message) => message.kind === "connector");
  expect(await automation()).toMatchObject({ accountId: old, remote: { state: "active" } });
  expect(await cards()).toEqual([]);

  await broker.expire(old);
  await expect.poll(async () => (await cards()).length, WITHIN_TWO_MINUTES).toBe(1);
  const [card] = await cards();
  expect(card).toMatchObject({ role: "bot", connector: { slug: "gmail", label: "Gmail (sales)", alias: "sales", status: "required", signedOut: true } });
  expect((await automation()).problem).toMatchObject({ kind: "reconnect" });
  expect((await morning()).signedOut).toMatchObject([{ app: "gmail", name: "Gmail" }]);
  const notices = ((await api("GET", "/api/notifications")).notifications as any[]).filter((one) => one.kind === "sign-in");
  expect(notices).toEqual([expect.objectContaining({ botId: bot.id, threadId: bot.threadId })]);

  const press = `/api/bots/${bot.id}/connector-cards/${card.id}`;
  expect(await api("POST", `${press}/authorize`, { threadId: bot.threadId })).toHaveProperty("url");
  expect(broker.harness.composio.accounts).toEqual([]);
  expect(broker.harness.composio.calls.find((call) => call.method === "DELETE" && call.path === `/connected_accounts/${old}`)).toBeDefined();
  const fresh = broker.account(owner.userId, "gmail", "sales");
  expect(await api("GET", `${press}/status?threadId=${bot.threadId}`)).toMatchObject({ connected: true });

  await expect.poll(automation, { timeout: 20_000 }).toMatchObject({ accountId: fresh, accountLabel: "sales", enabled: true, remote: { state: "active" } });
  expect((await automation()).problem).toBeUndefined();
  await expect.poll(morning, { timeout: 20_000 }).not.toHaveProperty("signedOut");
  expect((await morning()).accounts).toEqual({ gmail: fresh });
  const limits = ((await api("GET", "/api/bots")).bots as any[]).find((one) => one.id === bot.id).connectorScopes;
  expect(limits).toEqual({ apps: { gmail: "write" }, accounts: { gmail: [fresh] } });
  expect((await cards()).map((message) => message.connector.status)).toEqual(["connected"]);

  const { remote } = await automation();
  expect((await broker.deliver(remote.triggerId, { sender: "Bo <bo@acme.com>", subject: "Where is mine?" })).status).toBe(200);
  await expect.poll(async () => (await automation()).received, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => {
    const { lastRunId } = await automation();
    return ((await api("GET", "/api/routines")).runs as any[]).find((run) => run.id === lastRunId)?.status;
  }, { timeout: 30_000 }).toBe("completed");
}, 240_000);
