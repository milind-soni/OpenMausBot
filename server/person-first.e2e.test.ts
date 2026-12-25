// A person writes to a bot that is stuck in a long tool call (a CI poll): the fake Claude CLI's scripted Bash call holds
// until it is stopped, so the steered message is never read. With the wait set to 1.5 s, the server stops that turn and
// the bot answers in a new turn that leads with the person's words and says what was stopped.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const POLL = { name: "Bash", input: { command: "gh run view 42; sleep 30" }, hold: true };
const QUESTION = "Is the PR up yet?";
const ANSWER = "Yes: PR #42 is up. CI is still running, and I will tell you when it is done.";
const HELD_COMMAND = "omb-hold-ci --until-stopped";
const INDETERMINATE_QUESTION = "Did the steer land yet?";

it("stops a turn that keeps the person's message unread in a long tool call, and answers it next", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-person-first-"));
  const calls = join(folder, "calls.json"), markers = join(folder, "markers.json");
  writeFileSync(markers, JSON.stringify({ [QUESTION]: ANSWER }));
  const owner = randomBytes(32).toString("base64url");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => realFetch(input, { ...init,
    headers: { ...Object.fromEntries(new Headers(init.headers)), "x-openmausbot-desktop-owner": owner } });
  const fixture = await launchVerificationServer({ ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner, OMB_PERSON_FIRST_MS: "1500",
    FAKE_CLAUDE_TOOL_CALLS_FILE: calls, FAKE_CLAUDE_MARKER_REPLIES: markers });
  try {
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const bot = ((await runControlOmb(["new-bot", "--name", "Scout", "--url", fixture.info.url])) as { bot: { id: string; activeTaskId: string } }).bot;
    const threadId = bot.activeTaskId;
    const transcript = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages;
    const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id)?.busy === true;
    writeFileSync(calls, JSON.stringify([POLL]));

    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open the PR and watch CI", threadId })).status).toBe(202);
    await expect.poll(async () => (await transcript()).some((message) => message.kind === "activity" && JSON.stringify(message.tool ?? {}).includes("gh run view 42")),
      { timeout: hostTimeout(20_000) }).toBe(true);
    rmSync(calls, { force: true });

    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: QUESTION, threadId });
    expect(sent.status).toBe(202);
    expect(sent.body.steered).toBe(true);

    await expect.poll(async () => (await transcript()).some((message) => message.role === "bot" && message.kind === "text" && message.text === ANSWER),
      { timeout: hostTimeout(30_000) }).toBe(true);
    await expect.poll(busy, { timeout: hostTimeout(15_000) }).toBe(false);
    const rows = await transcript();
    const asked = rows.filter((message) => message.role === "user" && message.text === QUESTION);
    expect(asked, "the person's message stays one row").toHaveLength(1);
    const stopped = rows.findIndex((message) => message.kind === "activity" && /^Stopped a step that had run for \d+ s, to answer you first$/.test(message.tool?.name ?? ""));
    const answered = rows.findIndex((message) => message.role === "bot" && message.text === ANSWER);
    expect(rows.indexOf(asked[0])).toBeLessThan(stopped);
    expect(stopped).toBeLessThan(answered);
    const content = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).prompt?.message?.content;
    const prompt = typeof content === "string" ? content : (content as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n");
    expect(prompt).toContain(QUESTION);
    expect(prompt).toContain('[OpenMausBot: your step "Bash: gh run view 42; sleep 30" had run for');
  } finally {
    globalThis.fetch = realFetch;
    await fixture.close();
    await removeTempDir(folder);
  }
}, hostTimeout(90_000));

it("answers a message the engine read between two calls, when the second runs long and is stopped", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-person-first-read-"));
  const release = join(folder, "first.done");
  const scout = await heldScout({ [QUESTION]: ANSWER }, [{ ...POLL, release }, { name: "Bash", input: { command: "npm test" }, hold: true }]);
  try {
    const sent = await scout.send({ text: QUESTION });
    expect(sent.body.steered).toBe(true);
    writeFileSync(release, "");
    await expect.poll(async () => (await scout.transcript()).some((message) => message.role === "bot" && message.text === ANSWER),
      { timeout: hostTimeout(30_000) }).toBe(true);
    await expect.poll(scout.busy, { timeout: hostTimeout(15_000) }).toBe(false);
    const rows = await scout.transcript();
    expect(rows.filter((message) => message.role === "user" && message.text === QUESTION)).toHaveLength(1);
    expect(rows.filter((message) => message.role === "bot" && message.text === ANSWER)).toHaveLength(1);
    const stops = rows.filter((message) => message.kind === "activity" && (message.tool?.name ?? "").startsWith("Stopped a step that had run for"));
    expect(stops).toHaveLength(1);
    const second = rows.findIndex((message) => message.kind === "activity" && JSON.stringify(message.tool ?? {}).includes("npm test"));
    expect(second, "the second call is the one stopped").toBeGreaterThan(-1);
    expect(second).toBeLessThan(rows.indexOf(stops[0]));
  } finally {
    await scout.close();
    await removeTempDir(folder);
  }
}, hostTimeout(90_000));

// A page from the person's browser rides with their words but does not make them less the person's own: queued while the
// bot works, the line goes first; steered into a long tool call, it still stops that step; and a typed stop with only
// the tab stops the work.
const TAB = { url: "https://shop.example/item?id=4", title: "Blue kettle" };
const PAGE = { ...TAB, text: "Blue kettle, 1.7 litres, in stock" };
const PAGE_QUESTION = "Is this kettle a good price?";
const PAGE_ANSWER = "It is a fair price for a 1.7 litre kettle.";

async function heldScout(markers: Record<string, string>, script: unknown[] = [POLL], firstMs = 1_500) {
  const folder = mkdtempSync(join(tmpdir(), "omb-person-first-page-"));
  const calls = join(folder, "calls.json"), markerFile = join(folder, "markers.json");
  writeFileSync(markerFile, JSON.stringify(markers));
  const owner = randomBytes(32).toString("base64url");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => realFetch(input, { ...init,
    headers: { ...Object.fromEntries(new Headers(init.headers)), "x-openmausbot-desktop-owner": owner } });
  let fixture: VerificationServer | undefined;
  const close = async () => {
    globalThis.fetch = realFetch;
    await fixture?.close();
    await removeTempDir(folder);
  };
  try {
    fixture = await launchVerificationServer({ ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner, OMB_PERSON_FIRST_MS: String(firstMs),
      FAKE_CLAUDE_TOOL_CALLS_FILE: calls, FAKE_CLAUDE_MARKER_REPLIES: markerFile });
    const url = fixture.info.url, dataDir = fixture.info.dataDir;
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const bot = ((await runControlOmb(["new-bot", "--name", "Scout", "--url", url])) as { bot: { id: string; activeTaskId: string } }).bot;
    const threadId = bot.activeTaskId;
    const transcript = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages;
    const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id)?.busy === true;
    const send = (body: Record<string, unknown>) => api("POST", `/api/bots/${bot.id}/messages`, { threadId, ...body });
    writeFileSync(calls, JSON.stringify(script));
    expect((await send({ text: "Open the PR and watch CI" })).status).toBe(202);
    await expect.poll(async () => (await transcript()).some((message) => message.kind === "activity" && JSON.stringify(message.tool ?? {}).includes("gh run view 42")),
      { timeout: hostTimeout(20_000) }).toBe(true);
    rmSync(calls, { force: true });
    const queued = (text: string) => {
      const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
      try {
        return (db.prepare("SELECT payload FROM chat_followups WHERE kind = 'bot'").all() as Array<{ payload: string }>)
          .map((row) => JSON.parse(row.payload) as { text: string; first?: boolean }).find((payload) => payload.text === text);
      } finally { db.close(); }
    };
    /** The text of the last prompt the engine was handed. */
    const prompt = () => {
      const content = JSON.parse(readFileSync(fixture!.fixtureDumpPath, "utf8")).prompt?.message?.content;
      return typeof content === "string" ? content : (content as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n");
    };
    const steer = (queueId: string) => api("POST", `/api/bots/${bot.id}/queue/${queueId}/steer`, { threadId });
    const remove = (queueId: string) => api("DELETE", `/api/bots/${bot.id}/queue/${queueId}?threadId=${threadId}`);
    const stop = (body: Record<string, unknown> = {}) => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId, ...body });
    return { send, transcript, busy, queued, prompt, steer, remove, stop, close };
  } catch (error) {
    await close();
    throw error;
  }
}

it("keeps a line with a page from the browser the person's own: it queues first and stops a long tool call", async () => {
  const scout = await heldScout({ [PAGE_QUESTION]: PAGE_ANSWER });
  try {
    const later = await scout.send({ text: "Then check the reviews", followUp: "queue", page: TAB });
    expect(later.status, JSON.stringify(later.body)).toBe(202);
    expect(later.body).toMatchObject({ queued: true, page: true });
    expect(scout.queued("Then check the reviews"), "a person's queued line goes ahead of the bot's own work").toMatchObject({ first: true });

    const sent = await scout.send({ text: PAGE_QUESTION, page: PAGE });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    expect(sent.body).toMatchObject({ steered: true, page: true });
    await expect.poll(async () => (await scout.transcript()).some((message) => message.kind === "activity" && /^Stopped a step that had run for \d+ s, to answer you first$/.test(message.tool?.name ?? "")),
      { timeout: hostTimeout(30_000) }).toBe(true);
    await expect.poll(async () => (await scout.transcript()).some((message) => message.role === "bot" && message.text === PAGE_ANSWER),
      { timeout: hostTimeout(30_000) }).toBe(true);
    await expect.poll(scout.busy, { timeout: hostTimeout(15_000) }).toBe(false);
  } finally {
    await scout.close();
  }
}, hostTimeout(90_000));

it("tells the model which step was stopped for a command that waited in the queue", async () => {
  const scout = await heldScout({ "The person used /swarm": "Press Run." });
  try {
    expect((await scout.send({ text: "/swarm check both shops" })).body).toMatchObject({ queued: true });
    await expect.poll(async () => (await scout.transcript()).some((message) => message.role === "bot" && message.text === "Press Run."),
      { timeout: hostTimeout(30_000) }).toBe(true);
    const prompt = scout.prompt();
    expect(prompt).toContain("The person used /swarm for this request: check both shops\n\nCall the swarm tool");
    expect(prompt).toContain('[OpenMausBot: your step "Bash: gh run view 42; sleep 30" had run for');
    expect((await scout.transcript()).filter((message) => message.role === "user").map((message) => message.text), "the note is for the model only")
      .toEqual(["Open the PR and watch CI", "/swarm check both shops"]);
  } finally {
    await scout.close();
  }
}, hostTimeout(90_000));

it.each([
  ["the waiting command ends the step", 8_000],
  ["the person presses Stop and send", 120_000],
] as const)("runs a message steered in beside a waiting command, unread when %s", async (_how, firstMs) => {
  const scout = await heldScout({ "The person used /swarm": "Press Run.", "use euros": "Euros it is." }, [POLL], firstMs);
  try {
    expect((await scout.send({ text: "/swarm check both shops" })).body).toMatchObject({ queued: true });
    const { queueId } = (await scout.send({ text: "use euros", followUp: "queue" })).body;
    expect((await scout.steer(queueId)).body).toMatchObject({ steered: true, queueIds: [queueId] });
    if (firstMs > 60_000) expect((await scout.stop({ sendQueued: true })).status).toBe(200);
    const said = async () => (await scout.transcript()).filter((message) => message.role === "bot" && message.kind === "text").map((message) => message.text);
    await expect.poll(said, { timeout: hostTimeout(30_000) }).toEqual(expect.arrayContaining(["Press Run.", "Euros it is."]));
    await expect.poll(scout.busy, { timeout: hostTimeout(15_000) }).toBe(false);
    expect((await scout.transcript()).filter((message) => message.role === "user").map((message) => message.text).sort(), "each message stays one row")
      .toEqual(["/swarm check both shops", "Open the PR and watch CI", "use euros"]);
  } finally {
    await scout.close();
  }
}, hostTimeout(90_000));

it("takes back an unread steered message with a plain Stop, though another message waits and runs next", async () => {
  const scout = await heldScout({ "delete the old invoices": "Deleted.", "then write the summary": "Summary written." }, [POLL], 120_000);
  try {
    expect((await scout.send({ text: "then write the summary", followUp: "queue" })).body).toMatchObject({ queued: true });
    expect((await scout.send({ text: "delete the old invoices" })).body).toMatchObject({ steered: true });
    expect((await scout.stop()).status).toBe(200);
    const said = async () => (await scout.transcript()).filter((message) => message.role === "bot" && message.kind === "text").map((message) => message.text);
    await expect.poll(said, { timeout: hostTimeout(30_000) }).toContain("Summary written.");
    await expect.poll(scout.busy, { timeout: hostTimeout(15_000) }).toBe(false);
    expect(scout.queued("delete the old invoices")).toBeUndefined();
    expect(await said()).not.toContain("Deleted.");
  } finally {
    await scout.close();
  }
}, hostTimeout(90_000));

it("does not stop the step for a command deleted from the queue", async () => {
  const firstMs = 6_000;
  const scout = await heldScout({}, [POLL], firstMs);
  try {
    const { queueId } = (await scout.send({ text: "/swarm check both shops" })).body;
    expect((await scout.remove(queueId)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, firstMs + 2_000));
    expect(await scout.busy()).toBe(true);
    expect((await scout.transcript()).filter((message) => (message.tool?.name ?? "").startsWith("Stopped a step"))).toEqual([]);
  } finally {
    await scout.close();
  }
}, hostTimeout(90_000));

it("stops the work for a typed stop that carries only the tab the person is on", async () => {
  const scout = await heldScout({});
  try {
    const stopped = await scout.send({ text: "stop", page: TAB });
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(202);
    expect(stopped.body.message).toMatchObject({ role: "user", text: "stop" });
    expect(stopped.body.message.steered, "a stop is recorded, never steered into the turn it ends").toBeUndefined();
    await expect.poll(scout.busy, { timeout: hostTimeout(15_000) }).toBe(false);
  } finally {
    await scout.close();
  }
}, hostTimeout(90_000));

// The codex fake never answers turn/steer (FAKE_CODEX_STEER_HANG), so the driver times out and reports the steer as
// "indeterminate": the words may already be in the running turn. Person-first still stops the held tool call that kept
// the person waiting, but must not queue the words again, or the same message runs a second time.
it("never queues an indeterminate steer again through person-first", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-person-first-indeterminate-"));
  const gate = join(folder, "hold.never");
  const owner = randomBytes(32).toString("base64url");
  const realFetch = globalThis.fetch;
  let launched: VerificationServer | undefined;
  try {
    globalThis.fetch = (input, init = {}) => realFetch(input, { ...init,
      headers: { ...Object.fromEntries(new Headers(init.headers)), "x-openmausbot-desktop-owner": owner } });
    const fixture = (launched = await launchVerificationServer({ ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner, OMB_PERSON_FIRST_MS: "1500",
      FAKE_CODEX_COMMAND: HELD_COMMAND, FAKE_CODEX_COMMAND_GATE: gate, FAKE_CODEX_STEER_HANG: "1" },
      undefined, undefined, undefined, undefined, undefined, ["codex"]));
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const instances = (await api("GET", "/api/instances")).body.instances as Array<{ instanceId: string; models?: { default?: string } }>;
    const model = instances.find((entry) => entry.instanceId === "codex")?.models?.default ?? "gpt-fake-default";
    const created = await api("POST", "/api/bots", { name: "Watcher", modelSelection: { instanceId: "codex", model } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    const threadId = bot.threadId;
    const transcript = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages;
    const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id)?.busy === true;
    const held = (rows: any[]) => rows.filter((message) => message.kind === "activity" && JSON.stringify(message.tool ?? {}).includes(HELD_COMMAND));
    const wasStopped = (rows: any[]) => rows.some((message) => message.kind === "activity" && /^Stopped a step that had run for \d+ s, to answer you first$/.test(message.tool?.name ?? ""));
    // A re-queue is written to the follow-ups before person-first's stop line is appended, and a queued turn that is
    // still running keeps its row, so the stop line is the event that makes this read final.
    const queuedWords = (): string[] => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (db.prepare("SELECT payload FROM chat_followups WHERE kind = 'bot'").all() as Array<{ payload: string }>).map((row) => JSON.parse(row.payload).text as string); }
      finally { db.close(); }
    };

    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open the PR and watch CI", threadId })).status).toBe(202);
    await expect.poll(async () => held(await transcript()).length, { timeout: hostTimeout(20_000) }).toBe(1);

    const followUp = { text: INDETERMINATE_QUESTION, threadId, sendId: "indeterminate-question" };
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, followUp);
    expect(sent.status).toBe(202);
    expect(sent.body.steered).toBe(true);
    expect(sent.body.message.steerUnconfirmed).toBe(true);
    const retry = await api("POST", `/api/bots/${bot.id}/messages`, followUp);
    expect(retry.body.message).toMatchObject({ id: sent.body.message.id, steerUnconfirmed: true });
    expect((await transcript()).filter((row) => row.steerUnconfirmed)).toHaveLength(1);

    await expect.poll(async () => wasStopped(await transcript()), { timeout: hostTimeout(30_000) }).toBe(true);
    // The person-first stop alone must not start a new turn for words that may already be in the interrupted one.
    expect(queuedWords(), "the indeterminate steer is not queued again").not.toContain(INDETERMINATE_QUESTION);
    await expect.poll(busy, { timeout: hostTimeout(15_000) }).toBe(false);
    expect(held(await transcript()), "the indeterminate steer is not run again").toHaveLength(1);
  } finally {
    globalThis.fetch = realFetch;
    await launched?.close();
    await removeTempDir(folder);
  }
}, hostTimeout(90_000));
