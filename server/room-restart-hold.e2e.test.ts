// While an update holds this server's restart, a message to a room, or the new thread a room feed line starts, is refused
// in plain words before it is accepted, on an isolated fixture; once the hold is let go the room takes both.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";
import { RESTARTING_REFUSAL } from "./restart-hold.ts";

const owner = randomBytes(32).toString("base64url");
const realFetch = globalThis.fetch;
let fixture: VerificationServer;

beforeAll(async () => {
  globalThis.fetch = (input, init = {}) => realFetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "x-openmausbot-desktop-owner": owner } });
  fixture = await launchVerificationServer({ ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner });
}, 90_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await fixture?.close();
});

const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
};

it("refuses a room message while the restart is held, and takes it once the hold is let go", async () => {
  const { body: { bots } } = await call("GET", "/api/bots");
  const created = await call("POST", "/api/groups", { name: "Garage", memberIds: [bots[0].id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[0].id } } });
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
  const room = created.body.group as { id: string; threadId: string };
  const lines = async () => (await call("GET", `/api/threads/${room.threadId}/messages`)).body.messages.length as number;
  const before = await lines();

  expect(await call("POST", "/api/updates/hold", { by: "update-all" })).toMatchObject({ status: 200, body: { held: true } });
  const refused = await call("POST", `/api/groups/${room.id}/messages`, { text: "Sort the shelf list", threadId: room.threadId });
  expect(refused).toMatchObject({ status: 409, body: { error: RESTARTING_REFUSAL } });
  expect(await lines()).toBe(before);
  const threads = async () => (await call("GET", `/api/groups/${room.id}/threads/summary`)).body.threads.length as number;
  const threadsBefore = await threads();
  const noThread = await call("POST", `/api/groups/${room.id}/tasks`, { activate: false });
  expect(noThread).toMatchObject({ status: 409, body: { error: RESTARTING_REFUSAL, code: "restarting" } });
  expect(await threads()).toBe(threadsBefore);

  expect(await call("DELETE", "/api/updates/hold", { by: "update-all" })).toMatchObject({ status: 200, body: { held: false } });
  const taken = await call("POST", `/api/groups/${room.id}/messages`, { text: "Sort the shelf list", threadId: room.threadId });
  expect(taken.status, JSON.stringify(taken.body)).toBeLessThan(300);
  expect((await call("POST", `/api/groups/${room.id}/tasks`, { activate: false })).status).toBe(201);
}, 90_000);

it("answers the repeat of a stored message with its receipt while the restart is held, and refuses a new one", async () => {
  const { body: { bots: [bot] } } = await call("GET", "/api/bots");
  const send = (sendId: string) => call("POST", `/api/bots/${bot.id}/messages`, { text: "Sort the shelf list", threadId: bot.activeTaskId, sendId });
  const first = await send("sent-before-the-hold");
  expect(first.status, JSON.stringify(first.body)).toBe(202);
  await expect.poll(async () => (await call("POST", "/api/updates/hold", { by: "update-all" })).body.held, { timeout: 30_000 }).toBe(true);
  try {
    expect(await send("sent-before-the-hold")).toMatchObject({ status: 202, body: { message: { id: first.body.message.id } } });
    expect(await send("sent-during-the-hold")).toMatchObject({ status: 409, body: { error: RESTARTING_REFUSAL, code: "restarting" } });
  } finally {
    await call("DELETE", "/api/updates/hold", { by: "update-all" });
  }
}, 90_000);
