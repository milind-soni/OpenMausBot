// The emails a bot follows, moved to My Cloud and home again on real servers: main's own wiring between them, and the
// connected-apps service with a fake Gmail behind it (disposable homes, the fake Claude CLI, no network).
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture } from "../../scripts/testing/cloud-send-fixture.ts";
import { startBrokerFake, type BrokerFake } from "../testing/broker-fake.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { startFakeConnectedApps, type FakeConnectedApps } from "../testing/fake-connected-apps.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import type { WatchData } from "./state.ts";

// Midday, so nothing is held for the morning.
const TZ = (() => { const offset = 12 - new Date().getUTCHours(); return offset === 0 ? "UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`; })();
const SEND = "GMAIL_SEND_EMAIL", TOLD = { title: "Dana accepts", text: "Dana says yes.", reply: "Thank you, Dana." };
const WAIT = { timeout: hostTimeout(60_000), interval: 250 };
/** News is gathered for ten seconds before it is told; this long without a second message, and none comes. */
const QUIET_MS = 15_000;

const scratch = mkdtempSync(join(tmpdir(), "omb-app-watch-move-"));
const routes = join(scratch, "routes.json"), toolCalls = join(scratch, "tool-calls.json");
let broker: BrokerFake, apps: FakeConnectedApps, fx: CloudSendFixture;

type Side = CloudSendFixture["local"];
type Chat = { id: string; threadId: string };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ok = async (side: Side, method: string, path: string, body?: unknown) => {
  const answer = await side(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const messages = async (side: Side, chat: Chat) => (await ok(side, "GET", `/api/threads/${chat.threadId}/messages?limit=200`)).messages as any[];
/** How often the bot told of an answer. */
const told = async (side: Side, chat: Chat) => (await messages(side, chat)).filter((message) => message.widget && JSON.stringify(message.widget).includes(TOLD.text)).length;
const state = (place: "desktop" | "cloud"): WatchData | null => {
  const file = join(fx.root, place, ".openmausbot", "app-watch.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as WatchData : null;
};
const follows = (place: "desktop" | "cloud") => (state(place)?.followed ?? []).filter((one) => !one.closed).map((one) => one.title).sort();
/** The person asks, and the bot sends this email itself. */
async function sends(side: Side, chat: Chat, subject: string): Promise<void> {
  const text = `Send ${subject}`, before = (await messages(side, chat)).length;
  writeFileSync(toolCalls, JSON.stringify({ [text]: [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", server: "composio", input: { tools: [{ tool_slug: SEND, arguments: { recipient_email: "dana@acme.test", subject, body: "Hello." } }] } }] }));
  await ok(side, "POST", `/api/bots/${chat.id}/messages`, { threadId: chat.threadId, text });
  await expect.poll(async () => (await messages(side, chat)).slice(before).some((message) => message.role === "bot" && message.kind === "text"), WAIT).toBe(true);
}
/** An answer lies in the inbox; what it returns is the event Gmail's trigger sends of it. */
function answered(subject: string) {
  const mail = { messageId: `mail-${randomBytes(4).toString("hex")}`, threadId: `conversation of ${subject}`, sender: "Dana <dana@acme.test>", subject: `Re: ${subject}`, messageText: "Yes.", messageTimestamp: new Date().toISOString() };
  apps.emails.push({ ...mail, payload: { headers: [{ name: "From", value: mail.sender }, { name: "To", value: "me@example.test" }, { name: "Subject", value: mail.subject }] } });
  return { message_id: mail.messageId, thread_id: mail.threadId, sender: mail.sender, subject: mail.subject, message_text: mail.messageText, message_timestamp: mail.messageTimestamp };
}
const triggers = () => [...broker.harness.composio.instances.values()].filter((one) => one.trigger_name === "GMAIL_NEW_GMAIL_MESSAGE" && !one.disabled_at).map(({ id }) => id);
/** My Cloud's next trigger is made only after `first`. */
function beforeItListens(first: () => Promise<void>): void {
  const { harness } = broker, serve = harness.fetch;
  harness.fetch = async (path, init) => {
    if (path !== "/v1/triggers" || init?.method !== "POST") return serve.call(harness, path, init);
    harness.fetch = serve;
    await first();
    return serve.call(harness, path, init);
  };
}
/** Gmail tells every trigger there is of it, whichever home it was made for. */
async function deliver(mail: ReturnType<typeof answered>): Promise<void> {
  await expect.poll(() => triggers().length, WAIT).toBeGreaterThan(0);
  for (const id of triggers()) await broker.deliver(id, mail);
}
async function until(phase: string): Promise<void> {
  const at = () => (existsSync(fx.journalFile) ? JSON.parse(readFileSync(fx.journalFile, "utf8"))?.phase : null);
  for (let round = 0; round < 240 && at() !== phase; round += 1) { await fx.oneHome.kick(); if (at() !== phase) await sleep(500); }
  expect(at(), readFileSync(fx.journalFile, "utf8")).toBe(phase);
}

// Each try begins with homes of its own.
beforeEach(async () => {
  writeFileSync(routes, JSON.stringify({ "You are a person's bot. Something happened in an app you watch for them": JSON.stringify(TOLD) }));
  apps = await startFakeConnectedApps();
  apps.answers[SEND] = (args) => ({ id: `sent-${randomBytes(4).toString("hex")}`, threadId: `conversation of ${(args as { subject: string }).subject}`, labelIds: ["SENT"] });
  broker = await startBrokerFake();
  broker.toolsFrom = apps.url;
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-watch-${randomBytes(8).toString("hex")}`, broker, env: { TZ, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TOOL_CALLS_FILE: toolCalls } });
  broker.account(fx.desktopInstallation!.userId, "gmail");
}, hostTimeout(120_000));
afterEach(async () => {
  await fx?.close();
  await broker?.close();
  await apps?.close();
});
afterAll(() => removeTempDir(scratch));

it("an email followed here is told of on My Cloud once, and one followed there is told of here once, after the way home", async () => {
  const { local, onCloud } = fx;
  // On My Cloud nobody ever chose: what was on here is on there.
  await ok(local, "PUT", "/api/config", { features: { appWatch: "on" } });
  // As the app says it when the person opens it: a Cloud home does not know their hours by itself.
  for (const side of [local, onCloud]) await ok(side, "POST", "/api/presence/active", { source: "desktop", timeZone: TZ });
  // The built-in routines read the inbox too.
  for (const { id } of (await ok(local, "GET", "/api/routines")).routines) await ok(local, "PATCH", `/api/routines/${id}`, { enabled: false });
  const { bot } = await ok(local, "POST", "/api/bots", { name: "Scout", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  const scout: Chat = { id: bot.id, threadId: bot.threadId };
  await ok(local, "PATCH", `/api/bots/${scout.id}`, { approvalMode: "full" });
  await sends(local, scout, "The quote");
  await expect.poll(() => follows("desktop"), WAIT).toEqual(["The quote"]);

  // The answer comes while the bot changes homes: the service tells only the one it leaves of it.
  const quote = answered("The quote");
  let early = false;
  await expect.poll(() => triggers().length, WAIT).toBe(1);
  beforeItListens(async () => { await deliver(quote); early = true; });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  await until("done");
  expect(follows("cloud"), "on there").toEqual(["The quote"]);
  expect((await ok(onCloud, "GET", "/api/config")).features?.appWatch).toBe("on");
  await expect.poll(() => told(onCloud, scout), WAIT).toBe(1);
  expect(early).toBe(true);
  await sends(onCloud, scout, "The boat");
  await expect.poll(() => follows("cloud"), WAIT).toEqual(expect.arrayContaining(["The boat"]));
  await sleep(QUIET_MS);
  expect([await told(onCloud, scout), await told(local, scout)], "once, and not by the home it left").toEqual([1, 0]);

  expect(await fx.call("one-home:keep-set", "cloud", true)).toMatchObject({ on: true });
  await until("back");
  expect(follows("cloud"), "off there before this computer opens").toEqual([]);
  await fx.relaunch({ kill: false });
  await fx.oneHome.kick();
  await expect.poll(() => follows("desktop"), WAIT).toEqual(expect.arrayContaining(["The boat"]));
  await deliver(quote);
  await deliver(answered("The boat"));
  await expect.poll(() => told(local, scout), WAIT).toBe(2);
  await sleep(QUIET_MS);
  expect([await told(local, scout), await told(onCloud, scout)], "what was told there came home with the chat").toEqual([2, 1]);
}, hostTimeout(300_000));
