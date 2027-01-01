import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DECIDER_LOG_DIR, type DeciderLogRow } from "./decider/log.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

// The decision model points at a fake Jev-compatible endpoint (decider.baseUrl), then a fake OpenRouter
// (decider.openrouterBaseUrl), both on this machine; the Jev key reaches the server only through its env, as the desktop delivers it.

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const KEY = "tsk_e2e_secret_value_7f3a9c2e41d8";

type JevRequest = { auth?: string; body: any };
type RouteScript = { status?: number; choice?: string; p?: number; hold?: Promise<void> };

let child: ChildProcess;
let jev: Server;
let openrouter: Server | undefined;
let home = "";
let data = "";
let base = "";
let output = "";
let engineDump = "";
let titleFile = "";
let titleDump = "";
let fallbackTitleDump = "";
const jevRequests: JevRequest[] = [];
const openrouterRequests: JevRequest[] = [];
let script: RouteScript = {};
let openrouterScript: RouteScript = {};

const routeRequests = () => jevRequests.filter((request) => request.body?.questions?.answer?.type === "choice");
const keyChecks = () => jevRequests.filter((request) => request.body?.questions?.answer?.type === "noul");

async function expectDeciderLog(...expected: Partial<DeciderLogRow>[]): Promise<string> {
  const dir = join(data, DECIDER_LOG_DIR);
  let log = "";
  await expect.poll(() => {
    if (!existsSync(dir)) return [];
    log = readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8")).join("");
    return log.split("\n").slice(0, -1).map((line) => JSON.parse(line));
  }, { timeout: 5_000 }).toEqual(expect.arrayContaining(expected.map((row) => expect.objectContaining(row))));
  return log;
}

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
};

beforeAll(async () => {
  jev = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      const body = JSON.parse(raw || "{}");
      jevRequests.push({ auth: req.headers.authorization, body });
      const send = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      const question = body.questions?.answer;
      if (req.url !== "/v1/systemone" || body.model !== "jev-latest" || !question) return send(422, { detail: "bad request shape" });
      if (question.type === "noul") {
        return req.headers.authorization === "Bearer tsk_bad"
          ? send(401, { detail: `invalid key ${req.headers.authorization}` })
          : send(200, { model: "jev-1.13.0", answers: { answer: { type: "noul", noul: 0.96 } }, usage: { input_tokens: 40 } });
      }
      const current = script;
      if (current.hold) await current.hold;
      if (current.status && current.status !== 200) return send(current.status, { detail: "overloaded" });
      const keys = Object.keys(question.criteria);
      const choice = current.choice!;
      const other = keys.find((key) => key !== choice)!;
      send(200, {
        model: "jev-1.13.0",
        answers: { ...(body.questions.several ? { several: { type: "noul", noul: 0.01 } } : {}), answer: { type: "choice", choice, confidence: current.p, probabilities: { [choice]: current.p, [other]: Math.round((1 - current.p!) * 100) / 100 } } },
        usage: { input_tokens: 700 },
      });
    });
  });
  await new Promise<void>((resolve) => jev.listen(0, "127.0.0.1", resolve));
  const jevUrl = `http://127.0.0.1:${(jev.address() as AddressInfo).port}`;

  home = mkdtempSync(join(tmpdir(), "omb-decider-rooms-"));
  data = join(home, ".openmausbot");
  const staticDir = join(home, "static");
  mkdirSync(data, { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Decider rooms test</title>");
  writeFileSync(join(staticDir, "assets", "smoke.css"), "body{}");
  engineDump = join(home, "engine-dump.json");
  titleDump = join(home, "title-dump.json");
  fallbackTitleDump = join(home, "fallback-title-dump.json");
  titleFile = join(home, "title.txt");
  writeFileSync(titleFile, "Safari footer fix");
  writeFileSync(join(data, "config.json"), JSON.stringify({
    // a room task's first message is titled by the engine of whoever answers it
    instances: {
      quick: {
        driver: "claudeAgent", displayName: "Quick fixture", config: { cli: FAKE_CLAUDE },
        environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP: engineDump, FAKE_CLAUDE_TEXT_DUMP: fallbackTitleDump, FAKE_CLAUDE_TEXT_FILE: titleFile },
      },
      titled: {
        driver: "claudeAgent", displayName: "Titled fixture", config: { cli: FAKE_CLAUDE },
        environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_TEXT_DUMP: titleDump, FAKE_CLAUDE_TEXT_FILE: titleFile },
      },
    },
    decider: { enabled: true, baseUrl: jevUrl, jobs: { roomRouting: true } },
  }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(port + 1),
      OMB_STATIC_DIR: staticDir,
      OMB_JEV_API_KEY: KEY,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${output}`);
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) break;
    } catch {
    }
    if (Date.now() >= deadline) throw new Error(`server never became healthy: ${output}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, 30_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  await new Promise<void>((resolve) => (jev ? jev.close(() => resolve()) : resolve()));
  await new Promise<void>((resolve) => (openrouter ? openrouter.close(() => resolve()) : resolve()));
  if (home) await removeTempDir(home);
});

type RoomMessage = { id: string; kind: string; role: string; text?: string; from?: { botId: string; name: string }; routedBy?: { provider: string; probability: number } };

const roomState = async (roomId: string) => {
  const state = (await api("GET", "/api/bots?messages=200")).body;
  const room = state.groups.find((group: { id: string }) => group.id === roomId);
  return { room, messages: (room?.messages ?? []) as RoomMessage[] };
};

async function round(roomId: string, text: string): Promise<{ post: any; replies: RoomMessage[] }> {
  const before = new Set((await roomState(roomId)).messages.map((message) => message.id));
  const post = await api("POST", `/api/groups/${roomId}/messages`, { text });
  expect(post.status).toBe(202);
  let replies: RoomMessage[] = [];
  await expect.poll(async () => {
    const { room, messages } = await roomState(roomId);
    replies = messages.filter((message) => !before.has(message.id) && message.kind === "text" && message.role === "bot");
    return !room?.working && replies.length > 0;
  }, { timeout: 20_000, interval: 150 }).toBe(true);
  const firstBySpeaker = new Map<string, RoomMessage>();
  for (const reply of replies) if (!firstBySpeaker.has(reply.from!.botId)) firstBySpeaker.set(reply.from!.botId, reply);
  return { post: post.body, replies: [...firstBySpeaker.values()] };
}

describe("Auto rooms ask the decision model who answers", { timeout: 90_000 }, () => {
  let room: { id: string };
  const bots: Record<string, { id: string }> = {};

  it("reports only booleans in the config, and new rooms default to Auto", async () => {
    const config = await api("GET", "/api/config");
    expect(config.body.decider).toEqual({ provider: "jev", configured: true, enabled: true, jobs: { roomRouting: true }, meetings: { by: "key", enabled: true }, timeouts: { roomRoutingMs: 1_500, turnEffortMs: 1_500 } });
    expect(config.text).not.toContain(KEY);

    for (const name of ["Maya", "Theo", "Ravi"]) {
      bots[name] = (await api("POST", "/api/bots", {
        name, title: `${name} title`, modelSelection: { instanceId: name === "Theo" ? "titled" : "quick", model: "claude-sonnet-5" }, requireAvailableModel: true,
      })).body.bot;
    }
    const created = await api("POST", "/api/groups", { name: "Launch", memberIds: [bots.Maya!.id, bots.Theo!.id, bots.Ravi!.id] });
    expect(created.body.group).toMatchObject({ defaultResponder: { kind: "auto", fallbackBotId: bots.Maya!.id }, setupCompletedAt: expect.any(Number) });
    room = created.body.group;
  });

  it("the Test action makes one tiny call and never echoes the key", async () => {
    const saved = await api("POST", "/api/decider/test", {});
    expect(saved.body).toMatchObject({ ok: true });
    expect(keyChecks().at(-1)?.auth).toBe(`Bearer ${KEY}`);
    const draft = await api("POST", "/api/decider/test", { key: "tsk_bad" });
    expect(draft.body).toEqual({ ok: false, reason: "rejected", status: 401 });
    expect(saved.text + draft.text).not.toContain(KEY);
  });

  it("a confident pick answers alone, and the send does not wait for the decision", async () => {
    let release!: () => void;
    script = { choice: bots.Theo!.id, p: 0.94, hold: new Promise<void>((resolve) => (release = resolve)) };
    const asked = routeRequests().length;
    const text = "The signup button overlaps the footer on Safari mobile.";
    const sent = api("POST", `/api/groups/${room.id}/messages`, { text });
    // Jev has the question and is holding its answer: the send has already
    // been answered and the message appended, synchronously, before it
    await expect.poll(() => routeRequests().length, { timeout: 5_000 }).toBe(asked + 1);
    const early = await Promise.race([sent, new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), 1_000))]);
    expect(early).not.toBe("still waiting");
    expect((early as Awaited<typeof sent>).status).toBe(202);
    expect((early as Awaited<typeof sent>).body.message).toMatchObject({ role: "user", text });
    expect((await roomState(room.id)).messages.some((message) => message.role === "user" && message.text === text)).toBe(true);
    release();
    let replies: RoomMessage[] = [];
    await expect.poll(async () => {
      const { room: current, messages } = await roomState(room.id);
      replies = messages.filter((message) => message.kind === "text" && message.role === "bot");
      return !current?.working && replies.length > 0;
    }, { timeout: 20_000, interval: 150 }).toBe(true);
    expect([...new Set(replies.map((reply) => reply.from!.name))]).toEqual(["Theo"]);
    expect(replies[0]!.routedBy).toEqual({ provider: "jev", probability: 0.94 });
    expect(replies.slice(1).every((reply) => reply.routedBy === undefined)).toBe(true);
    await expect.poll(() => existsSync(titleDump), { timeout: 10_000 }).toBe(true);
    expect(existsSync(fallbackTitleDump)).toBe(false);

    const request = routeRequests().at(-1)!;
    expect(request.auth).toBe(`Bearer ${KEY}`);
    expect(Object.keys(request.body.questions.answer.criteria)).toEqual([bots.Maya!.id, bots.Theo!.id, bots.Ravi!.id, "__everyone__"]);
    expect(request.body.questions.answer.criteria[bots.Theo!.id]).toMatch(/^Theo, Theo title bot\./);
    expect(request.body.state.new_message.text).toBe("The signup button overlaps the footer on Safari mobile.");
    expect(request.body.state.bots_in_room).toEqual(["Maya", "Theo", "Ravi"]);
  });

  it("__everyone__ sends it to every member, each reply marked", async () => {
    script = { choice: "__everyone__", p: 0.9 };
    const { replies } = await round(room.id, "Everyone, post your status for Friday's launch.");
    expect(replies.map((reply) => reply.from!.name).sort()).toEqual(["Maya", "Ravi", "Theo"]);
    expect(replies.every((reply) => reply.routedBy?.probability === 0.9)).toBe(true);
  });

  it("an unsure answer falls back to the room's lead (its first member), unmarked", async () => {
    script = { choice: bots.Ravi!.id, p: 0.41 };
    const { replies } = await round(room.id, "hmm, what do we think?");
    expect(replies.map((reply) => reply.from!.name)).toEqual(["Maya"]);
    expect(replies[0]!.routedBy).toBeUndefined();
  });

  it("a failing decision model falls back too", async () => {
    script = { status: 529 };
    const { replies } = await round(room.id, "Stripe webhooks return 500 since the deploy.");
    expect(replies.map((reply) => reply.from!.name)).toEqual(["Maya"]);
    expect(replies[0]!.routedBy).toBeUndefined();
  });

  it("an @mention bypasses the decision model", async () => {
    script = { choice: bots.Maya!.id, p: 0.99 };
    const asked = routeRequests().length;
    const { replies } = await round(room.id, "@Ravi can you check the usage API latency?");
    expect(replies.map((reply) => reply.from!.name)).toEqual(["Ravi"]);
    expect(replies[0]!.routedBy).toBeUndefined();
    expect(routeRequests().length).toBe(asked);
  });

  it("a lead-mode room never asks", async () => {
    expect((await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "member", botId: bots.Theo!.id } })).status).toBe(200);
    const asked = routeRequests().length;
    const { replies } = await round(room.id, "Rewrite the launch email.");
    expect(replies.map((reply) => reply.from!.name)).toEqual(["Theo"]);
    expect(routeRequests().length).toBe(asked);
    expect((await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "auto", fallbackBotId: bots.Ravi!.id } })).body.group.defaultResponder)
      .toEqual({ kind: "auto", fallbackBotId: bots.Ravi!.id });
  });

  it("routes speech with the meeting question and typed lines with the room question", async () => {
    script = { choice: bots.Theo!.id, p: 0.95 };
    const asked = routeRequests().length;
    const client = "decider-window-0001";
    const started = await api("POST", `/api/groups/${room.id}/meetings`, { sendId: "decider-meeting-0001", title: "Meeting · 18 Dec", client });
    expect(started.status, started.text).toBe(201);
    const meeting = started.body.meeting as { id: string; threadId: string };
    const spoken = await api("POST", `/api/groups/${room.id}/messages`, { text: "Where are we on the launch email?", threadId: meeting.threadId, meetingId: meeting.id, sendId: "decider-meeting-line-0001" });
    expect(spoken.status, spoken.text).toBe(202);
    await expect.poll(async () => {
      const messages = (await api("GET", `/api/threads/${meeting.threadId}/messages?limit=50`)).body.messages as RoomMessage[];
      return messages.filter((message) => message.kind === "text" && message.role === "bot").map((message) => message.from!.name);
    }, { timeout: 20_000, interval: 150 }).toEqual(["Theo"]);
    expect(routeRequests().length).toBe(asked + 1);
    expect(routeRequests().at(-1)?.body.questions.answer.criteria).not.toHaveProperty("__everyone__");
    const check = await api("POST", `/api/groups/${room.id}/messages`, { text: "So are there any pending", threadId: meeting.threadId, meetingId: meeting.id, sendId: "decider-pending-0002" });
    expect(check.status, check.text).toBe(202);
    await expect.poll(async () => {
      const messages = (await api("GET", `/api/threads/${meeting.threadId}/messages?limit=50`)).body.messages as RoomMessage[];
      return messages.filter(message => message.kind === "text" && message.role === "bot").slice(1).map(message => message.from!.name);
    }, { timeout: 20_000, interval: 150 }).toEqual(["Maya", "Theo", "Ravi"]);
    expect(routeRequests()).toHaveLength(asked + 1);
    // Jev refuses the line, so the lead's own model chooses.
    script = { status: 402 };
    writeFileSync(titleFile, '{"answer":[2]}');
    const refused = await api("POST", `/api/groups/${room.id}/messages`, { text: "What is holding up the budget?", threadId: meeting.threadId, meetingId: meeting.id, sendId: "decider-refused-0003" });
    expect(refused.status, refused.text).toBe(202);
    await expect.poll(async () => {
      const messages = (await api("GET", `/api/threads/${meeting.threadId}/messages?limit=50`)).body.messages as RoomMessage[];
      return messages.filter(message => message.kind === "text" && message.role === "bot").slice(4).map(message => message.from!.name);
    }, { timeout: 20_000, interval: 150 }).toEqual(["Theo"]);
    script = { choice: bots.Theo!.id, p: 0.95 };
    expect((await api("POST", `/api/groups/${room.id}/meetings/${meeting.id}/end`, { client })).status).toBe(200);
    const meetingsOff = await api("PUT", "/api/config", { decider: { jobs: { meetingRouting: false } } });
    expect(meetingsOff.body.decider).toMatchObject({ enabled: true, jobs: { roomRouting: true }, meetings: { by: "key", enabled: false } });
    const { replies } = await round(room.id, "The signup button overlaps the footer again.");
    expect(replies.map((reply) => reply.from!.name)).toEqual(["Theo"]);
    expect(routeRequests().length).toBe(asked + 3);
    expect((await api("PUT", "/api/config", { decider: { jobs: { meetingRouting: true } } })).body.decider.meetings).toEqual({ by: "key", enabled: true });
  });

  it("engines never see the key; the decision log holds no text and no key", async () => {
    expect(existsSync(engineDump)).toBe(true);
    const dump = readFileSync(engineDump, "utf8");
    expect(JSON.parse(dump).env).not.toHaveProperty("OMB_JEV_API_KEY");
    expect(dump).not.toContain(KEY);
    const log = await expectDeciderLog(
      { seam: "roomRouting", ok: true, choice: bots.Theo!.id },
      { seam: "roomRouting", ok: false, reason: "overloaded" },
    );
    expect(log).not.toContain(KEY);
    expect(log).not.toContain("Safari");
    expect(output).not.toContain(KEY);
  });

  it("saving a key turns it on with the room job; a rejected key is not saved", async () => {
    const off = await api("PUT", "/api/config", { decider: { enabled: false, jobs: { roomRouting: false } } });
    expect(off.body.decider).toMatchObject({ enabled: false, jobs: { roomRouting: false } });
    const rejected = await api("PUT", "/api/config", { decider: { key: "tsk_bad" } });
    expect(rejected.status).toBe(400);
    expect((await api("GET", "/api/config")).body.decider).toMatchObject({ enabled: false });
    // the desktop's path: the key goes to its encrypted store, config.json keeps an empty placeholder
    const saved = await api("PUT", "/api/config?secretStorage=external", { decider: { key: "tsk_new_valid_key" } });
    expect(saved.status).toBe(200);
    expect(saved.body.decider).toEqual({ provider: "jev", configured: true, enabled: true, jobs: { roomRouting: true }, meetings: { by: "key", enabled: true }, timeouts: { roomRoutingMs: 1_500, turnEffortMs: 1_500 } });
    expect(keyChecks().at(-1)?.auth).toBe("Bearer tsk_new_valid_key");
    expect(saved.text).not.toContain("tsk_new_valid_key");
    const disk = readFileSync(join(data, "config.json"), "utf8");
    expect(JSON.parse(disk).decider).toMatchObject({ key: "", enabled: true, jobs: { roomRouting: true } });
    expect(disk).not.toContain("tsk_new_valid_key");
    expect((await api("PUT", "/api/config", { decider: { key: "" } })).body.decider).toMatchObject({ configured: false, enabled: false });
  });

  describe("with OpenRouter as the provider", () => {
    const OR_KEY = "sk-or-v1-e2e-secret-value-5b1d8e";
    const MODEL = "openai/gpt-4o-mini";
    const CURATED = "openai/gpt-4.1-nano";
    const DECISIONS_MODEL = "typesafe/jev-1.13";

    it("lists models from OpenRouter's catalog, with no key", async () => {
      openrouter = createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          const send = (status: number, value: unknown) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(value));
          };
          if (req.method === "GET" && req.url === "/api/v1/models?output_modalities=decisions") {
            const decisions = (id: string, name: string) => ({ id, name, architecture: { output_modalities: ["decisions"] } });
            // a chat model in the same body is not offered; a decisions model OpenRouter added since is, under "more"
            return send(200, { data: [decisions(DECISIONS_MODEL, "TypeSafe: Jev 1.13"), decisions("acme/zippy", "Acme: Zippy"), { id: CURATED, name: "OpenAI: GPT-4.1 Nano", architecture: { output_modalities: ["text"] } }] });
          }
          if (req.method === "POST" && req.url === "/api/alpha/decisions") {
            // the Decisions API: Jev's request as it is, Jev's answers back
            const asked = JSON.parse(raw || "{}");
            openrouterRequests.push({ auth: req.headers.authorization, body: { ...asked, question: asked.questions?.answer } });
            return send(200, { answers: { answer: { type: "noul", noul: 0.96 } }, model: `${asked.model}-2026`, usage: { input_tokens: 410, output_tokens: 5 } });
          }
          const body = JSON.parse(raw || "{}");
          const question = JSON.parse(body.messages?.[1]?.content ?? "{}").questions?.answer;
          if (req.method !== "POST" || req.url !== "/api/v1/chat/completions" || !question) return send(404, { error: "bad request shape" });
          openrouterRequests.push({ auth: req.headers.authorization, body: { ...body, question } });
          const answer = (value: unknown) => send(200, {
            model: `${body.model}-2026`,
            choices: [{ message: { role: "assistant", content: JSON.stringify({ answers: { answer: value } }) } }],
            usage: { prompt_tokens: 410 },
          });
          if (question.type === "noul") {
            return req.headers.authorization === "Bearer sk-or-bad" ? send(401, { error: { message: `invalid key ${req.headers.authorization}` } }) : answer({ noul: 0.96 });
          }
          const current = openrouterScript;
          if (current.status && current.status !== 200) return send(current.status, { error: { message: "no credits" } });
          const keys = Object.keys(question.criteria);
          const choice = current.choice!;
          const other = keys.find((key) => key !== choice)!;
          answer({ choice, probabilities: { [choice]: current.p, [other]: Math.round((1 - current.p!) * 100) / 100 } });
        });
      });
      await new Promise<void>((resolve) => openrouter!.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(openrouter!.address() as AddressInfo).port}/api/v1`;
      expect((await api("PUT", "/api/config", { decider: { openrouterBaseUrl: url } })).status).toBe(200);
      const models = await api("GET", "/api/decider/models");
      expect(models.status).toBe(200);
      expect(models.body.source).toBe("openrouter");
      expect(models.body.models).toEqual([
        { id: DECISIONS_MODEL, name: "TypeSafe: Jev 1.13", group: "recommended", api: "decisions" },
        { id: "acme/zippy", name: "Acme: Zippy", group: "more", api: "decisions" },
      ]);
    });

    it("saving a rejected key is refused with OpenRouter's name on it; a good one turns it on", async () => {
      const rejected = await api("PUT", "/api/config", { decider: { provider: "openrouter", openrouterModel: MODEL, openrouterKey: "sk-or-bad" } });
      expect(rejected.status).toBe(400);
      expect(rejected.body).toMatchObject({ code: "decider_rejected", error: expect.stringContaining("OpenRouter rejected this key") });
      expect(rejected.text).not.toContain("sk-or-bad");
      expect((await api("GET", "/api/config")).body.decider).toMatchObject({ provider: "jev", enabled: false });

      const saved = await api("PUT", "/api/config?secretStorage=external", { decider: { provider: "openrouter", openrouterModel: MODEL, openrouterKey: OR_KEY } });
      expect(saved.status).toBe(200);
      expect(saved.body.decider).toEqual({ provider: "openrouter", model: MODEL, api: "chat", reasoning: "default", configured: true, keySource: "own", enabled: true, jobs: { roomRouting: true }, meetings: { enabled: false }, timeouts: { roomRoutingMs: 1_500, turnEffortMs: 1_500 } });
      expect(saved.text).not.toContain(OR_KEY);
      const check = openrouterRequests.at(-1)!;
      expect(check.auth).toBe(`Bearer ${OR_KEY}`);
      expect(check.body.model).toBe(MODEL);
      const disk = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
      expect(disk.decider).toMatchObject({ provider: "openrouter", openrouterModel: MODEL, openrouterKey: "", enabled: true });
      expect(JSON.stringify(disk)).not.toContain(OR_KEY);
      expect(await api("POST", "/api/decider/test", {})).toMatchObject({ body: { ok: true } });
      expect((await api("POST", "/api/decider/test", { key: "sk-or-bad" })).body).toEqual({ ok: false, reason: "rejected", status: 401 });
    });

    it("a confident pick answers alone, stamped with the provider; the log has the model and no text", async () => {
      openrouterScript = { choice: bots.Theo!.id, p: 0.91 };
      const asked = openrouterRequests.length;
      const { replies } = await round(room.id, "The pricing page shows the wrong currency on Safari.");
      expect([...new Set(replies.map((reply) => reply.from!.name))]).toEqual(["Theo"]);
      expect(replies[0]!.routedBy).toEqual({ provider: "openrouter", probability: 0.91 });
      expect(openrouterRequests.length).toBeGreaterThan(asked);
      const request = openrouterRequests.at(-1)!;
      expect(request.auth).toBe(`Bearer ${OR_KEY}`);
      expect(request.body).toMatchObject({ model: MODEL, temperature: 0, provider: { require_parameters: true } });
      expect(request.body.response_format.json_schema.strict).toBe(true);
      expect(request.body.response_format.json_schema.schema.properties.answers.properties.answer.properties.choice.enum)
        .toEqual([bots.Maya!.id, bots.Theo!.id, bots.Ravi!.id, "__everyone__"]);
      expect(jevRequests.every((jevRequest) => jevRequest.auth !== `Bearer ${OR_KEY}`)).toBe(true);

      const log = await expectDeciderLog({ provider: "openrouter", model: MODEL, seam: "roomRouting", ok: true, choice: bots.Theo!.id });
      expect(log).not.toContain(OR_KEY);
      expect(log).not.toContain("pricing page");
      expect(output).not.toContain(OR_KEY);
    });

    it("a failing OpenRouter (out of credits) falls back to the lead, unmarked", async () => {
      openrouterScript = { status: 402 };
      const { replies } = await round(room.id, "Who owns the invoice emails?");
      expect(replies.map((reply) => reply.from!.name)).toEqual(["Ravi"]);
      expect(replies[0]!.routedBy).toBeUndefined();
      await expectDeciderLog({ provider: "openrouter", ok: false, reason: "http_error", status: 402 });
    });

    it("a decisions model is tested through the Decisions API, and saved with its API", async () => {
      const saved = await api("PUT", "/api/config", { decider: { openrouterModel: DECISIONS_MODEL, openrouterApi: "decisions" } });
      expect(saved.body.decider).toMatchObject({ provider: "openrouter", model: DECISIONS_MODEL, api: "decisions" });
      expect(await api("POST", "/api/decider/test", {})).toMatchObject({ body: { ok: true } });
      const check = openrouterRequests.at(-1)!;
      expect(check.auth).toBe(`Bearer ${OR_KEY}`);
      expect(check.body).toMatchObject({ model: DECISIONS_MODEL, state: expect.anything(), question: { type: "noul" } });
      expect((await api("PUT", "/api/config", { decider: { openrouterModel: MODEL } })).body.decider).toMatchObject({ model: MODEL, api: "chat" });
    });

    it("the OpenRouter key from API keys is never sent to an operator's base URL; a key of its own still is", async () => {
      const SHARED = "sk-or-v1-e2e-shared-value-4c7a1f";
      // No own key of any kind: the Jev key saved earlier would otherwise come first.
      const cleared = await api("PUT", "/api/config", { decider: { openrouterKey: "", key: "" } });
      expect(cleared.body.decider).toMatchObject({ configured: false, enabled: false });

      const keyed = await api("PUT", "/api/config", { openrouter: { key: SHARED } });
      expect(keyed.status).toBe(200);
      // OpenRouter stays the chosen provider in Settings, still with no key of its own.
      expect(keyed.body.decider).toEqual({ provider: "openrouter", model: MODEL, api: "chat", reasoning: "default", configured: false, enabled: false, jobs: { roomRouting: true }, meetings: { enabled: false }, timeouts: { roomRoutingMs: 1_500, turnEffortMs: 1_500 } });
      expect((await api("PUT", "/api/config", { decider: { enabled: true } })).status).toBe(400);
      expect(await api("POST", "/api/decider/test", {})).toMatchObject({ body: { ok: false, reason: "no_key" } });

      const own = await api("PUT", "/api/config", { decider: { openrouterKey: OR_KEY } });
      expect(own.body.decider).toMatchObject({ configured: true, keySource: "own", enabled: true });
      expect(await api("POST", "/api/decider/test", {})).toMatchObject({ body: { ok: true } });
      expect(openrouterRequests.at(-1)!.auth).toBe(`Bearer ${OR_KEY}`);

      expect(openrouterRequests.every((request) => request.auth !== `Bearer ${SHARED}`)).toBe(true);
      for (const response of [cleared, keyed, own]) expect(response.text).not.toContain(SHARED);
      expect((await api("GET", "/api/config")).text).not.toContain(SHARED);
      expect(output).not.toContain(SHARED);
    });

    it("engines never see the OpenRouter decision key", () => {
      const dump = readFileSync(engineDump, "utf8");
      expect(JSON.parse(dump).env).not.toHaveProperty("OMB_OPENROUTER_DECIDER_KEY");
      expect(dump).not.toContain(OR_KEY);
    });
  });
});
