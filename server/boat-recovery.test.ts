// A loopback stand-in for the Cloud's relay (the box dialect, as included cloud computers reach Boat) plays a computer
// whose machine is gone, or that stopped answering. No network, no real computer; the data folder is the test's own.
// The automatic path sets a computer aside (stopped and renamed, with its files) and never deletes it, except one the
// provider reports broken that it will not even stop: every DELETE here is checked against that.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "./config.ts";
import type { MissRecord } from "./host/cloud-computer-lifecycle.ts";
import { otherTurnRunning } from "./host/cloud-computer-users.ts";

type Box = { id: string; name: string; state: string; error?: string; hydrated?: boolean; lastSnapshotStatus?: string; stateSince?: string; resumedAt?: string };
type Seen = { method: string; path: string; headers: IncomingMessage["headers"] };

const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
let made = 0;
const newId = () => `bx_${String(made++).padStart(8, "0").split("").map((digit) => ALPHABET[Number(digit)]).join("")}`;
const opId = (boxId: string) => `bdop_${Buffer.from(boxId.padEnd(16, "x")).toString("hex").slice(0, 32)}`;

let server: Server;
let boxes: Box[] = [];
let requests: Seen[] = [];
let commandStatus = new Map<string, number>();
let boxReadStatus = new Map<string, number>();
let listStatus = 200;
let deleteCompletes = true;
let resumeAnswers = new Set<string>();
let deleteDelayMs = 0;
let autoOn = true;
/** Computers the provider refuses to stop. */
let stopRefused = new Set<string>();
/** Computers that run on although the provider took their stop. */
let stopIgnored = new Set<string>();
/** Computers whose rename the provider refuses (one still archiving, say). */
let renameRefused = new Set<string>();
/** Creates by Idempotency-Key, as the provider keeps them; and how many creates still answer 503 after making their computer. */
const keyedCreates = new Map<string, Box>();
let createFailures = 0;
/** Computers the relay was told are set aside. */
const asideAt = new Set<string>();
/** Computers the relay does not answer about when they are taken back. */
let takeBackUnanswered = new Set<string>();
/** Hears each request before it is answered: what happens while the recovery waits for that answer. */
let meanwhile: ((method: string, path: string) => void) | null = null;
/** The relay holds every app's automatic replacements (`replace: "hold"` on computer reads). */
let replaceHold = false;
/** A relay from before the set-aside route: it answers 403 `not_available` and keeps counting the computer. */
let oldRelay = false;
/** Only the person's Replace computer, and a broken computer the provider will not stop, may send a DELETE. */
let deletesAllowed = false;
const teamOwners = new Set<string>();
const watched = new Set<string>();
const deleteSpans: Array<{ boxId: string; start: number; end: number }> = [];
/** The recovery's requests to the stand-in: each answer is read whole before the recovery sees it. */
let inFlight = 0, sent = 0;
const pendingDeletes = new Set<string>();

const send = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://relay.test");
      const path = url.pathname.replace(/^\/relay\/api\/box\/v1/, "");
      requests.push({ method: req.method ?? "GET", path, headers: req.headers });
      meanwhile?.(req.method ?? "GET", path);
      const body = raw ? JSON.parse(raw) : {};
      const method = req.method;
      if (path === "/boxes" && method === "GET") {
        if (listStatus !== 200) return send(res, listStatus, { ok: false, code: "upstream_unavailable", message: "Cloud computers could not be reached." });
        return send(res, 200, { ok: true, boxes, pageInfo: { nextCursor: null } });
      }
      if (path === "/boxes" && method === "POST") {
        const key = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : "";
        let box = key ? keyedCreates.get(key) : undefined;
        if (!box) { box = { id: newId(), name: "", state: "ready" }; boxes.push(box); if (key) keyedCreates.set(key, box); }
        if (createFailures > 0) { createFailures--; return send(res, 503, { ok: false, code: "upstream_unavailable", message: "Cloud computers could not be reached." }); }
        return send(res, 200, { ok: true, box });
      }
      const operation = /^\/deletion-operations\/([^/]+)$/.exec(path);
      if (operation && method === "GET") {
        const target = [...pendingDeletes].find((id) => opId(id) === operation[1]);
        const status = target && !deleteCompletes ? "pending" : "completed";
        if (target && status === "completed") { pendingDeletes.delete(target); boxes = boxes.filter((box) => box.id !== target); }
        return send(res, 200, { ok: true, operation: { id: operation[1], kind: "box", targetId: target ?? "", status } });
      }
      const match = /^\/boxes\/([^/]+)(?:\/(stop|resume|commands|desktop|set-aside))?$/.exec(path);
      const box = match ? boxes.find((candidate) => candidate.id === match[1]) : undefined;
      if (!match || !box) return send(res, 404, { ok: false, code: "not_found", message: "That cloud computer does not exist." });
      const action = match[2];
      if (!action && method === "GET") {
        const status = boxReadStatus.get(box.id) ?? 200;
        return status === 200 ? send(res, 200, { ok: true, box: replaceHold ? { ...box, replace: "hold" } : box }) : send(res, status, { ok: false, code: "upstream_unavailable" });
      }
      if (!action && method === "PATCH") {
        if (renameRefused.has(box.id)) return send(res, 409, { ok: false, code: "invalid_state", message: "The computer is still archiving." });
        box.name = body.name;
        return send(res, 200, { ok: true, box });
      }
      if (!action && method === "DELETE") {
        if (req.headers["x-ascii-confirm-delete"] !== box.id) return send(res, 409, { ok: false, code: "confirmation_required" });
        const start = Date.now();
        setTimeout(() => {
          if (deleteCompletes) boxes = boxes.filter((candidate) => candidate.id !== box.id);
          else pendingDeletes.add(box.id);
          deleteSpans.push({ boxId: box.id, start, end: Date.now() });
          send(res, 202, { ok: true, operation: { id: opId(box.id), kind: "box", targetId: box.id, status: deleteCompletes ? "completed" : "pending" } });
        }, deleteDelayMs);
        return;
      }
      if (action === "stop") {
        if (stopRefused.has(box.id)) return send(res, 500, { ok: false, code: "upstream_error", message: "The stop failed." });
        box.state = stopIgnored.has(box.id) ? "ready" : "archived";
        return send(res, 200, { ok: true, box });
      }
      if (action === "resume") {
        box.state = "ready";
        if (resumeAnswers.has(box.id)) commandStatus.delete(box.id);
        return send(res, 200, { ok: true, box });
      }
      if (action === "commands") {
        const status = commandStatus.get(box.id) ?? 200;
        // The relay's answer when Boat's gateway cannot reach the machine.
        return status === 200 ? send(res, 200, { exitCode: 0, stdout: "captured", stderr: "" })
          : send(res, status, { ok: false, code: "upstream_unavailable", message: "Cloud computers could not be reached. Try again in a minute." });
      }
      if (action === "desktop") return send(res, 200, { desktopUrl: "https://desktop.test/view" });
      // The relay frees a set-aside computer's place at once (POST), or counts it again (DELETE).
      if (action === "set-aside" && oldRelay) return send(res, 403, { ok: false, code: "not_available", message: "This cloud computer action is not included." });
      if (action === "set-aside" && method === "DELETE" && takeBackUnanswered.has(box.id)) return send(res, 503, { ok: false, code: "upstream_unavailable", message: "Try later." });
      if (action === "set-aside") { if (method === "POST") asideAt.add(box.id); else asideAt.delete(box.id); return send(res, 200, { ok: true, aside: method === "POST" }); }
      return send(res, 404, { ok: false });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  vi.stubEnv("OMB_CLOUD_BOAT_URL", `http://127.0.0.1:${port}/relay/api/box/v1`);
  vi.stubEnv("OMB_CLOUD_BOAT_TOKEN", "box_omb_synthetic");
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
    inFlight++;
    try {
      const res = await realFetch(...args);
      return new Response(await res.arrayBuffer(), { status: res.status, statusText: res.statusText, headers: res.headers });
    } finally { inFlight--; sent++; }
  });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const cfg = {} as AppConfig;
let boat: typeof import("./boat.ts");
let recoveryModule: typeof import("./boat-recovery.ts");
let healthModule: typeof import("./boat-health.ts");
let words: typeof import("../shared/cloud-computer-recovery.ts");
let journal: typeof import("./boat-delete-journal.ts");
let at = 10_000_000;
const now = () => at;
let told: Array<[string, string]>;
let recovery: import("./boat-recovery.ts").BoatRecovery;
let health: import("./boat-health.ts").BoatHealth;
let file: string;

async function load() {
  vi.resetModules();
  boat = await import("./boat.ts");
  recoveryModule = await import("./boat-recovery.ts");
  healthModule = await import("./boat-health.ts");
  words = await import("../shared/cloud-computer-recovery.ts");
  journal = await import("./boat-delete-journal.ts");
}
/** The threads of each bot's running turns. */
const working = new Map<string, string[]>();
/** Bots whose computer is being changed elsewhere, and what the recovery claimed and released. */
const changing = new Set<string>();
let claims: string[] = [];
/** The new computers the recovery told of, each with its owner. */
let announced: Array<[string, string]> = [];
let stopWaitMs: number | undefined;
function start() {
  told = [];
  health = healthModule.createBoatHealth(now);
  recovery = recoveryModule.createBoatRecovery({ cfg: () => cfg, tell: (owner, line) => told.push([owner, line]), log: () => {}, file, now, health, pollMs: 5, recheckMs: 20,
    turnRunning: (owner, asking) => otherTurnRunning(working.get(owner) ?? [], asking),
    claim: (owner) => {
      if (changing.has(owner)) throw new Error("this bot's cloud computer is being changed");
      claims.push(`claim ${owner}`);
      return () => claims.push(`release ${owner}`);
    },
    created: (owner, boxId) => announced.push([owner, boxId]),
    get stopWaitMs() { return stopWaitMs; },
    setAsideRecheckMs: 20, stalled: () => false, autoReplace: () => autoOn, eligible: (owner) => !teamOwners.has(owner), personActive: (owner) => watched.has(owner),
    // One probe stands for the wait, so a restart that does not help is judged at once.
    readiness: { awaitAnswer: async (_cfg, boxId) => ((await boat.probeBoat(cfg, boxId)) === true ? { ok: true, waitedMs: 0 } : { ok: false, phase: "waking", waitedMs: 0 }) } });
}

beforeEach(async () => {
  boxes = []; requests = []; commandStatus = new Map(); boxReadStatus = new Map(); listStatus = 200; deleteCompletes = true; resumeAnswers = new Set();
  pendingDeletes.clear();
  deleteDelayMs = 0; autoOn = true; deleteSpans.length = 0; teamOwners.clear(); watched.clear(); stopRefused = new Set(); deletesAllowed = false;
  renameRefused = new Set(); keyedCreates.clear(); createFailures = 0; working.clear(); asideAt.clear(); replaceHold = false; oldRelay = false;
  stopIgnored = new Set(); takeBackUnanswered = new Set(); meanwhile = null; changing.clear(); claims = []; announced = []; stopWaitMs = undefined;
  at += 24 * 60 * 60_000;
  file = join(mkdtempSync(join(tmpdir(), "omb-repl-")), "boat-replacements.json");
  await load();
  start();
});
afterEach(async () => {
  recovery.close();
  await quiet();
  if (!deletesAllowed) expect(requests.filter((request) => request.method === "DELETE" && !request.path.endsWith("/set-aside"))).toEqual([]);
});

let bots = 0;
async function botWith(state: string, extra: Partial<Box> = {}) {
  const botId = `bot-dead-${bots++}`;
  const box = { id: newId(), name: await boat.boatNameFor(botId), state, ...extra };
  boxes.push(box);
  return { botId, box };
}
/** As a turn's start does: provision, then look the computer up. */
const provisioned = async (botId: string) => {
  const created = await boat.provisionBoat(cfg, botId, "Bot");
  await boat.findBoat(cfg, botId);
  return created;
};
const deletes = () => requests.filter((request) => request.method === "DELETE" && !request.path.endsWith("/set-aside"));
const creates = () => requests.filter((request) => request.method === "POST" && request.path === "/boxes");
// A wake's set-aside, like a take-back's, adds the time.
const SET_ASIDE_NAME = /^ogb-[a-f0-9]{12}-[a-z0-9]{1,8}-[a-f0-9]{6}-set-aside-\d{4}-\d{2}-\d{2}(?:-\d{6})?$/;
/** Set aside: still there, stopped, under a name that is no bot's. */
const setAside = (boxId: string) => {
  const box = boxes.find((candidate) => candidate.id === boxId);
  return Boolean(box && SET_ASIDE_NAME.test(box.name) && box.state === "archived");
};
/** While `check` is not yet true, moves the test's clock on and keeps `witness` answering, as other bots' work would. */
const ticking = (witness: string | null, stepMs = 30_000, stopAt = Infinity) => {
  const timer = setInterval(() => { if (at + stepMs <= stopAt) at += stepMs; if (witness) health.answered(witness); }, 15);
  return () => clearInterval(timer);
};
const until = async (check: () => boolean, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) if (check()) return;
  throw new Error("timed out");
};
/** A probe that is in flight while the clock jumps took that long, as far as the recovery can tell, so it counts as one
 * this process held up. The jump waits for a moment with no request in flight. */
const jump = async (ms: number) => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await until(() => inFlight === 0);
  at += ms;
};
/** A closed recovery's work under way still finishes: the next test starts once it has sent nothing for a while. */
const quiet = async () => {
  for (let seen = -1, end = Date.now() + 10_000; (seen !== sent || inFlight > 0) && Date.now() < end;) {
    seen = sent;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
/** Three probes with no answer over more than ten minutes, as the health check records them. */
const stopsAnswering = (boxId: string) => {
  health.unanswered(boxId);
  at += 30_000;
  health.unanswered(boxId);
  at += 11 * 60_000;
  health.unanswered(boxId);
};

const stops = () => requests.filter((request) => request.method === "POST" && request.path.endsWith("/stop"));
const DEAD_CONFIRM = 31 * 60_000;
/** The provider's `error` must be read twice, half an hour apart, before the computer is deleted by itself. */
async function deadTwice(botId: string) {
  const before = deletes().length;
  await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_DEAD_WAITING);
  expect(deletes()).toHaveLength(before);
  at += DEAD_CONFIRM;
}

describe("a cloud computer the provider reports in error", () => {
  it("is never shown or used as ready, is set aside once it stays in error, and the bot and the person are told once", async () => {
    const { botId, box } = await botWith("error", { error: "machine unreachable: 278 consecutive /health failures" });
    expect(await boat.findBoat(cfg, botId)).toBeNull();
    expect(boat.deadBoatOf(botId)).toEqual({ boxId: box.id, name: box.name });
    expect(boat.boatTurnLifecycleAction("error")).toBe("provision");
    expect((await boat.boatStatus(cfg, botId)).box).toBeNull();
    await expect(boat.joinBoat(cfg, botId)).rejects.toThrow(/no computer yet/);

    await deadTwice(botId);
    expect(told).toEqual([[botId, "needsPerson"]]);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(deletes()).toHaveLength(0);
    expect(setAside(box.id)).toBe(true);
    expect(creates()).toHaveLength(1);
    expect(told).toEqual([[botId, "needsPerson"], [botId, "setAside"]]);
    expect(recovery.status(botId)?.state).toBe("replaced");

    const created = await provisioned(botId);
    expect(created.boxId).not.toBe(box.id);
    expect(created.reused).toBe(true);
    expect(announced).toEqual([[botId, created.boxId]]);
    expect(recovery.notice(created.boxId)).toMatch(/set it aside and gave this bot a new one/);
    expect(recovery.notice(created.boxId)).toBeNull();
    expect(told).toHaveLength(2);
    expect(deletes()).toHaveLength(0);
  });

  it("is deleted, as before, only when the provider will not even stop it", async () => {
    deletesAllowed = true;
    const { botId, box } = await botWith("error");
    stopRefused.add(box.id);
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
    expect(told).toEqual([[botId, "needsPerson"], [botId, "replaced"]]);
    const created = await provisioned(botId);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED);
    expect(words.CLOUD_COMPUTER_REPLACED).toMatch(/sign-ins/);
  });

  it("is set aside, not deleted, when it cannot be read after its stop, and is left the bot's when it runs on", async () => {
    stopWaitMs = 40;
    const unread = await botWith("error");
    await boat.findBoat(cfg, unread.botId);
    await deadTwice(unread.botId);
    meanwhile = (_method, path) => { if (path === `/boxes/${unread.box.id}/stop`) boxReadStatus.set(unread.box.id, 503); };
    await expect(boat.provisionBoat(cfg, unread.botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(boxes.find((box) => box.id === unread.box.id)?.name).toMatch(SET_ASIDE_NAME);

    at += 2 * 60 * 60_000;
    const running = await botWith("error");
    stopIgnored.add(running.box.id);
    await boat.findBoat(cfg, running.botId);
    await deadTwice(running.botId);
    await expect(boat.provisionBoat(cfg, running.botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect(running.box.name).toBe(await boat.boatNameFor(running.botId));
    expect(deletes()).toHaveLength(0);
  });

  it("is not deleted while the provider's list fails", async () => {
    const { botId } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    listStatus = 502;
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow();
    expect(deletes()).toHaveLength(0);
  });

  it("is kept when it answered a command moments ago", async () => {
    const { botId, box } = await botWith("error");
    await boat.findBoat(cfg, botId);
    health.answered(box.id);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NOT_RESPONDING);
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([]);
  });

  it("is replaced at most once an hour per bot, then left and said so", async () => {
    const { botId } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    const second = await provisioned(botId);
    boxes.find((box) => box.id === second.boxId)!.state = "error";
    at += 60_000;
    expect(await boat.findBoat(cfg, botId)).toBeNull();
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(/at most once an hour/);
    expect(creates()).toHaveLength(1);
    expect(told.filter(([, line]) => line === "capped")).toHaveLength(1);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(/at most once an hour/);
    expect(told.filter(([, line]) => line === "capped")).toHaveLength(1);

    at += 30 * 60_000;
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(creates()).toHaveLength(2);
    expect(setAside(second.boxId)).toBe(true);
    expect(deletes()).toHaveLength(0);
  });

  it("is set aside by itself at most once an hour for the whole installation, whoever's computer it is", async () => {
    const first = await botWith("error");
    const second = await botWith("error");
    await boat.findBoat(cfg, first.botId);
    await boat.findBoat(cfg, second.botId);
    await expect(boat.provisionBoat(cfg, first.botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_DEAD_WAITING);
    await expect(boat.provisionBoat(cfg, second.botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_DEAD_WAITING);
    at += DEAD_CONFIRM;
    await expect(boat.provisionBoat(cfg, first.botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    await expect(boat.provisionBoat(cfg, second.botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect([setAside(first.box.id), setAside(second.box.id)]).toEqual([true, false]);
    at += 61 * 60_000;
    await expect(boat.provisionBoat(cfg, second.botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(setAside(second.box.id)).toBe(true);
    expect(deletes()).toHaveLength(0);
  });

  it("finishes after a crash between the delete of one that could not be stopped and the new computer, telling each side once", async () => {
    deletesAllowed = true;
    deleteCompletes = false;
    const { botId, box } = await botWith("error");
    stopRefused.add(box.id);
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETING });
    expect(told).toEqual([[botId, "needsPerson"], [botId, "replaced"]]);

    recovery.close();
    await load();
    start();
    deleteCompletes = true;
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    const created = await provisioned(botId);
    expect(created.boxId).not.toBe(box.id);
    expect(deletes()).toHaveLength(1);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED);
    expect(told).toEqual([]);
  });

  it("keeps every guard for a replacement recorded before its delete was sent, without counting it twice", async () => {
    const { botId, box } = await botWith("error");
    writeFileSync(file, JSON.stringify([{ owner: botId, boxId: box.id, at: now() - 60_000 }]));
    recovery.close();
    start();
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(deletes()).toHaveLength(0);
    expect(setAside(box.id)).toBe(true);
    const created = await provisioned(botId);
    expect(recovery.notice(created.boxId)).toMatch(/set it aside/);
  });
});

describe("a cloud computer that says it is ready but does not answer", () => {
  it("is restarted first, then set aside (stopped and renamed, never deleted) for a new one while another computer answers, and calls to it are refused meanwhile", async () => {
    const { botId, box } = await botWith("ready", { hydrated: true });
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    expect(recovery.refusal(box.id, "before")).toBe(words.CLOUD_COMPUTER_NOT_RESPONDING);
    await until(() => recovery.verdict(botId) === "restart-failed");
    // Minutes of probes after the restart, with the other computer answering throughout.
    const stop = ticking(witness.box.id, 10_000);
    try { await until(() => recovery.status(botId)?.state === "replaced"); } finally { stop(); }
    const order = requests.filter((request) => request.path.startsWith(`/boxes/${box.id}`)).map((request) => `${request.method} ${request.path.replace(`/boxes/${box.id}`, "") || "/"}`);
    expect(order.indexOf("POST /commands")).toBeLessThan(order.indexOf("POST /stop"));
    expect(order.indexOf("POST /resume")).toBeGreaterThan(order.indexOf("POST /stop"));
    expect(order.lastIndexOf("POST /stop")).toBeGreaterThan(order.indexOf("POST /resume"));
    expect(order.indexOf("PATCH /")).toBeGreaterThan(order.lastIndexOf("POST /stop"));
    expect(deletes()).toHaveLength(0);
    expect(setAside(box.id)).toBe(true);
    expect(creates()).toHaveLength(1);
    expect(told).toEqual([[botId, "setAside"]]);
    expect(recovery.refusal(box.id, "before")).toBe(words.CLOUD_COMPUTER_NOT_RESPONDING);
    expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_NOT_RESPONDING_UNANSWERED);
    expect(boxes.some((candidate) => candidate.id === witness.box.id)).toBe(true);
  });

  it("is kept when the restart brings it back, and the bot hears that once", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([[botId, "restarted"]]);
    expect(recovery.notice(box.id)).toBe(words.CLOUD_COMPUTER_RESTARTED);
    expect(recovery.notice(box.id)).toBeNull();
    expect(recovery.refusal(box.id, "before")).toBeNull();
    expect(recovery.stuck(botId)).toBe(false);
  });

  it("is not stopped when a fresh probe answers: three failed probes may have been this home's own outage", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId) === null && requests.some((request) => request.path === `/boxes/${box.id}/commands`));
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("whose command gateway is down while the provider's list works, with no other computer to compare against: restarted, and nothing set aside", async () => {
    const { botId, box } = await botWith("ready", { hydrated: true });
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "restart-failed");
    // Minutes more of silence, probed again and again: still no witness, and the clock stops well short of half an hour.
    const limit = health.silentSince(box.id)! + 25 * 60_000;
    const stop = ticking(null, 20_000, limit);
    try { await until(() => at + 20_000 > limit); } finally { stop(); }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stops().map((request) => request.path)).toEqual([`/boxes/${box.id}/stop`]);
    expect(requests.some((request) => request.method === "PATCH")).toBe(false);
    expect(creates()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([]);
    expect(recovery.replaced(box.id)).toBe(false);
    expect(boxes.find((candidate) => candidate.id === box.id)?.name).toBe(await boat.boatNameFor(botId));
  });

  it("is neither restarted nor deleted while the provider's list fails", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    listStatus = 502;
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "unreachable");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
    expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_UNREACHABLE);
  });

  it("is left alone, not even restarted, while the provider cannot say what it is", async () => {
    const { botId, box } = await botWith("ready");
    await boat.findBoat(cfg, botId);
    boxReadStatus.set(box.id, 502);
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "unreachable");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("is not restarted or deleted while a person has its desktop open or used it in the last ten minutes", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    watched.add(botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);

    const other = await botWith("ready");
    commandStatus.set(other.box.id, 502);
    await boat.findBoat(cfg, other.botId);
    stopsAnswering(other.box.id);
    health.personUsed(other.box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(other.botId)?.state === "needs-person");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("restarts at most one computer of the installation by itself in ten minutes", async () => {
    const first = await botWith("ready");
    const second = await botWith("ready");
    const witness = await botWith("ready");
    for (const { botId, box } of [first, second]) { commandStatus.set(box.id, 502); await boat.findBoat(cfg, botId); }
    for (const box of [first.box, second.box]) health.unanswered(box.id);
    at += 30_000;
    for (const box of [first.box, second.box]) health.unanswered(box.id);
    at += 11 * 60_000;
    health.answered(witness.box.id);
    for (const box of [first.box, second.box]) health.unanswered(box.id);
    await until(() => recovery.verdict(first.botId) !== null && recovery.verdict(second.botId) !== null);
    expect(stops()).toHaveLength(1);
    expect([recovery.verdict(first.botId), recovery.verdict(second.botId)].sort()).toEqual(["restart-failed", "restart-limited"]);
  });

  it("is set aside only once the provider's error is seen twice half an hour apart, and without a restart", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    await boat.findBoat(cfg, botId);
    box.state = "error";
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(stops()).toHaveLength(0);
    await jump(DEAD_CONFIRM);
    health.answered(witness.box.id);
    health.unanswered(box.id);
    await until(() => recovery.status(botId)?.state === "replaced");
    expect(requests.some((request) => request.path.endsWith("/resume"))).toBe(false);
    expect(stops()).toHaveLength(1);
    expect(setAside(box.id)).toBe(true);
    expect(deletes()).toHaveLength(0);
  });
});

describe("a cloud computer that is ready, silent, and still restoring its disk", () => {
  /** Three probes with no answer over a little more than a minute: silent, and not for long. */
  const justStoppedAnswering = (boxId: string) => {
    health.unanswered(boxId);
    at += 35_000;
    health.unanswered(boxId);
    at += 35_000;
    health.unanswered(boxId);
  };

  it("is waited for, not restarted, and the bot is told it is restoring", async () => {
    const { botId, box } = await botWith("ready", { hydrated: false, lastSnapshotStatus: "in_progress" });
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    justStoppedAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "restoring");
    expect(stops()).toHaveLength(0);
    expect(recovery.refusal(box.id, "before")).toBe(words.CLOUD_COMPUTER_RESTORING);
    expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_STILL_RESTORING);
    expect(recovery.verdict(botId)).toBeNull();
    expect(told).toEqual([]);
    expect(recovery.stuck(botId)).toBe(true);
  });

  it("is restarted once the restore has taken more than ten minutes", async () => {
    const { botId, box } = await botWith("ready", { hydrated: false, lastSnapshotStatus: "in_progress" });
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stops().map((request) => request.path)).toEqual([`/boxes/${box.id}/stop`]);
    expect(deletes()).toHaveLength(0);
  });

  it("is restarted without that wait when the provider does not say it is restoring", async () => {
    const { botId, box } = await botWith("ready", { hydrated: true });
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    justStoppedAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stops()).toHaveLength(1);
  });
});

describe("before a silent computer is restarted by itself", () => {
  const silentForAMinute = (boxId: string) => {
    health.unanswered(boxId);
    at += 35_000;
    health.unanswered(boxId);
    at += 35_000;
    health.unanswered(boxId);
  };

  it("nothing is restarted when the installation's other computers were probed and none answered: the trouble is the provider's", async () => {
    const { botId, box } = await botWith("ready");
    const other = await botWith("ready");
    commandStatus.set(box.id, 502);
    commandStatus.set(other.box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.unanswered(other.box.id);
    await until(() => recovery.status(botId)?.state === "unreachable");
    expect(stops()).toHaveLength(0);
    expect(told).toEqual([[botId, "unreachable"]]);
    expect(recovery.verdict(botId)).toBeNull();
  });

  it("with no other computer to compare against, it waits for five minutes of silence, looking again meanwhile", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    silentForAMinute(box.id);
    await until(() => requests.filter((request) => request.path === `/boxes/${box.id}/commands`).length >= 3);
    expect(recovery.status(botId)?.state).toBe("not-responding");
    expect(stops()).toHaveLength(0);
    await jump(5 * 60_000);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stops()).toHaveLength(1);
  });

  it("with another computer answering, it is restarted after the first minute", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    silentForAMinute(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stops()).toHaveLength(1);
  });

  it("a state that cannot be read is unknown, never a reason to restart", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    recovery.close();
    told = [];
    recovery = recoveryModule.createBoatRecovery({ cfg: () => cfg, tell: (owner, line) => told.push([owner, line]), log: () => {}, file, now, health, pollMs: 5, recheckMs: 20,
      autoReplace: () => false, read: async () => null,
      readiness: { awaitAnswer: async () => ({ ok: false, phase: "waking", waitedMs: 0 }) } });
    silentForAMinute(box.id);
    health.answered(witness.box.id);
    await until(() => requests.filter((request) => request.path === `/boxes/${box.id}/commands`).length >= 3);
    expect(recovery.status(botId)?.state).toBe("not-responding");
    expect(stops()).toHaveLength(0);
    await jump(11 * 60_000);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });
});

describe("why a silent computer was left as it is", () => {
  it("dates its answer, so a wait that began later does not take it for its own", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "restart-failed");
    expect(recovery.verdict(botId, at)).toBe("restart-failed");
    expect(recovery.verdict(botId, at + 1)).toBeNull();
  });

  it("says a person was using it", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    watched.add(botId);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "person-busy");
    expect(stops()).toHaveLength(0);
  });

  it("says a restart did not help, and keeps saying that while the computer stays silent", async () => {
    autoOn = false;
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "restart-failed" && recovery.status(botId)?.state === "needs-person");
    await jump(20 * 60_000);
    health.unanswered(box.id);
    await until(() => recovery.status(botId)?.state === "not-responding");
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(recovery.verdict(botId)).toBe("restart-failed");
    expect(stops()).toHaveLength(1);
  });

  it("says it was restarted too recently when it goes silent again within the hour, and nothing once it answers", async () => {
    autoOn = false;
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(recovery.verdict(botId)).toBeNull();
    resumeAnswers.delete(box.id);
    commandStatus.set(box.id, 502);
    await jump(20 * 60_000);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "restart-limited" && recovery.status(botId)?.state === "needs-person");
    expect(stops()).toHaveLength(1);
    commandStatus.delete(box.id);
    health.answered(box.id);
    await jump(61 * 60_000);
    expect(recovery.status(botId)).toBeNull();
    expect(recovery.verdict(botId)).toBeNull();
  });

  it("says a team's shared computer is never restarted by itself", async () => {
    const { botId, box } = await botWith("ready");
    teamOwners.add(botId);
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "shared");
    expect(stops()).toHaveLength(0);
  });
});

describe("a team's shared cloud computer", () => {
  for (const on of [false, true]) {
    it(`is never stopped or deleted by itself, with automatic replacement ${on ? "on" : "off"}`, async () => {
      autoOn = on;
      const { botId, box } = await botWith("ready");
      const witness = await botWith("ready");
      teamOwners.add(botId);
      commandStatus.set(box.id, 502);
      await boat.findBoat(cfg, botId);
      stopsAnswering(box.id);
      health.answered(witness.box.id);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(recovery.status(botId)?.state).toBe("needs-person");
      expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_TEAM_NOT_RESPONDING);

      box.state = "error";
      expect(await boat.findBoat(cfg, botId)).toBeNull();
      at += DEAD_CONFIRM;
      for (let i = 0; i < 2; i++) await expect(boat.provisionBoat(cfg, botId, "Team")).rejects.toThrow(words.CLOUD_COMPUTER_TEAM_NOT_RESPONDING);
      expect(stops()).toHaveLength(0);
      expect(deletes()).toHaveLength(0);
      expect(told).toEqual([[botId, "teamNotResponding"]]);
    });
  }
});

describe("what counts as an answer", () => {
  it("is only the computer's own: a refusal neither answers nor fails, so it never stands witness", async () => {
    const { box } = await botWith("ready");
    const other = await botWith("ready");
    commandStatus.set(other.box.id, 409);
    const refused = await boat.runCommand(cfg, other.box.id, "true");
    expect(refused.unanswered).toBeUndefined();
    expect(healthModule.boatHealth.answeredWithin(other.box.id, 60_000)).toBe(false);
    expect(healthModule.boatHealth.otherAnsweredWithin(box.id, 60_000)).toBe(false);
    expect(await boat.probeBoat(cfg, other.box.id)).toBeNull();
    commandStatus.delete(other.box.id);
    await boat.runCommand(cfg, other.box.id, "true");
    expect(healthModule.boatHealth.otherAnsweredWithin(box.id, 60_000)).toBe(true);
  });
});

describe("the desktop link", () => {
  it("still opens while a computer is marked not responding, so the person can save files first", async () => {
    const { botId, box } = await botWith("ready");
    await boat.findBoat(cfg, botId);
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      for (const offset of [0, 30_000, 70_000]) { clock.mockReturnValue(realNow + offset); healthModule.boatHealth.unanswered(box.id); }
    } finally { clock.mockRestore(); }
    expect(healthModule.boatHealth.notRespondingSince(box.id)).not.toBeNull();
    expect((await boat.joinReadyBoat(cfg, botId)).joinUrl).toBe("https://desktop.test/view");
  });
});

describe("one failed command", () => {
  it("changes nothing: the next call goes through and nothing is restarted or deleted", async () => {
    const { botId, box } = await botWith("ready");
    await boat.findBoat(cfg, botId);
    commandStatus.set(box.id, 502);
    const out = await boat.runCommand(cfg, box.id, "xdotool getdisplaygeometry");
    expect(out).toMatchObject({ ok: false, unanswered: true });
    commandStatus.delete(box.id);
    await until(() => requests.filter((request) => request.path.endsWith("/commands")).length >= 2);
    expect(recovery.status(botId)).toBeNull();
    expect(recovery.refusal(box.id, "before")).toBeNull();
    expect(requests.some((request) => request.path.endsWith("/stop") || request.method === "DELETE")).toBe(false);
    expect(healthModule.boatHealth.notRespondingSince(box.id)).toBeNull();
  });
});

describe("the computer panel's Restart computer and Replace computer", () => {
  it("restart stops and starts the computer and reports that it answers", async () => {
    const { botId, box } = await botWith("ready");
    expect(await recovery.restart(botId)).toEqual({ answers: true });
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual(expect.arrayContaining([`POST /boxes/${box.id}/stop`, `POST /boxes/${box.id}/resume`]));
    expect(recovery.status(botId)).toMatchObject({ state: "restarted", manual: true });
    expect(told).toEqual([]);
  });

  it("restart says when the computer still does not answer, and deletes nothing", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    expect(await recovery.restart(botId)).toEqual({ answers: false });
    expect(deletes()).toHaveLength(0);
  });

  it("refuses to restart a computer the provider reports in error", async () => {
    const { botId } = await botWith("error");
    await expect(recovery.restart(botId)).rejects.toThrow(/replace it instead/);
  });

  it("replace deletes through the same path, needs no hourly allowance, and the bot hears it was the person's", async () => {
    deletesAllowed = true;
    const { botId, box } = await botWith("ready");
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
    expect(recovery.status(botId)).toMatchObject({ state: "replaced", manual: true });
    expect(told).toEqual([]);
    const created = await provisioned(botId);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED_BY_PERSON);
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    expect(deletes()).toHaveLength(2);
  });

  it("replace also takes a computer the provider reports in error", async () => {
    deletesAllowed = true;
    const { botId, box } = await botWith("error");
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
  });
});

describe("a cloud computer that never wakes", () => {
  const HOUR = 60 * 60_000;
  const WHY = "the Cloud's relay says it cannot wake as it is (resume_failed)";
  const newest = () => boxes.filter((box) => box.name !== "" && !SET_ASIDE_NAME.test(box.name)).at(-1);

  it("is set aside with its files, the bot gets a new one it goes on with, and the bot and the person are told once", async () => {
    const { botId, box } = await botWith("archiving");
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    expect(setAside(box.id)).toBe(true);
    // Named as a take-back's computer is, with the time, so Settings lists it with Open and Use again.
    expect(boxes.find((candidate) => candidate.id === box.id)!.name).toMatch(/-set-aside-\d{4}-\d{2}-\d{2}-\d{6}$/);
    expect(deletes()).toHaveLength(0);
    expect(creates()).toHaveLength(1);
    // The relay was told before the new computer was made, so the old one holds no place at once.
    expect(asideAt.has(box.id)).toBe(true);
    const asideCall = requests.findIndex((request) => request.path === `/boxes/${box.id}/set-aside`), made = requests.findIndex((request) => request.method === "POST" && request.path === "/boxes");
    expect(asideCall).toBeGreaterThan(-1);
    expect(asideCall).toBeLessThan(made);
    const found = await boat.findBoat(cfg, botId);
    expect(found).toMatchObject({ state: "ready" });
    expect(found.id).not.toBe(box.id);
    expect(told).toEqual([[botId, "setAside"]]);
    expect(recovery.notice(found.id)).toMatch(/^This bot's cloud computer stopped responding, so MausBot set it aside and gave this bot a new one\. The old computer is kept, stopped and with its files, until \d{4}-\d{2}-\d{2}/);
    expect(recovery.notice(found.id)).toBeNull();
  });

  it("is never set aside while a turn of the bot runs, a person is at its desktop, for a team's computer, or with automatic replacement off", async () => {
    const cases: Array<[string, (botId: string) => void]> = [
      ["a person or a turn is using it", (botId) => { working.set(botId, ["chat"]); }],
      ["a person or a turn is using it", (botId) => { watched.add(botId); }],
      ["a team's shared computer is never set aside by itself", (botId) => { teamOwners.add(botId); }],
      ["automatic replacement is off", () => { autoOn = false; }],
    ];
    for (const [why, arrange] of cases) {
      const { botId, box } = await botWith("archived");
      arrange(botId);
      await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why });
      autoOn = true;
    }
    // A turn that asks for it is the one waiting on it: the computer is set aside for that turn, unless its bot also works
    // in another conversation.
    const asking = await botWith("archived"), turn = { threadId: "chat", generation: "g1" };
    working.set(asking.botId, ["chat", "task"]);
    await expect(recovery.neverWakes(asking.botId, asking.box.id, { why: WHY, turn })).resolves.toEqual({ kind: "kept", why: "a person or a turn is using it" });
    working.set(asking.botId, ["chat"]);
    await expect(recovery.neverWakes(asking.botId, asking.box.id, { why: WHY, turn })).resolves.toEqual({ kind: "replaced" });
    expect(stops()).toHaveLength(1);
    expect(creates()).toHaveLength(1);
  });

  it("is never replaced on a person's own provider key, nor while the relay holds replacements", async () => {
    const own = recoveryModule.createBoatRecovery({ cfg: () => ({ box: { token: "box_personal_key" } }) as AppConfig, tell: () => {}, log: () => {}, file: `${file}.own`, now, health,
      pollMs: 5, autoReplace: () => true, stalled: () => false });
    const mine = await botWith("archiving");
    await expect(own.neverWakes(mine.botId, mine.box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "a computer on the person's own provider key is never replaced by itself for not waking" });
    own.close();
    replaceHold = true;
    const held = await botWith("archiving");
    await expect(recovery.neverWakes(held.botId, held.box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "the Cloud's relay holds automatic replacements now" });
    expect(stops()).toHaveLength(0);
    expect(creates()).toHaveLength(0);
  });

  it("is left to a person or another turn that comes to it while it is looked at", async () => {
    const comes: Array<(botId: string) => void> = [(botId) => { watched.add(botId); }, (botId) => { working.set(botId, ["chat", "task"]); }];
    for (const come of comes) {
      const { botId, box } = await botWith("archived");
      meanwhile = (method, path) => { if (method === "GET" && path === `/boxes/${box.id}`) come(botId); };
      await expect(recovery.neverWakes(botId, box.id, { why: WHY, turn: { threadId: "chat", generation: "g1" } })).resolves.toEqual({ kind: "kept", why: "a person or a turn is using it" });
    }
    expect(stops()).toHaveLength(0);
    expect(creates()).toHaveLength(0);
  });

  it("is left as it is once the run that asked for it is stopped, before or while it is looked at", async () => {
    const kept = { kind: "kept", why: "the run that asked for it was stopped" };
    const before = await botWith("archived");
    await expect(recovery.neverWakes(before.botId, before.box.id, { why: WHY, signal: AbortSignal.abort() })).resolves.toEqual(kept);
    const during = await botWith("archived"), stop = new AbortController();
    meanwhile = (_method, path) => { if (path === `/boxes/${during.box.id}`) stop.abort(); };
    await expect(recovery.neverWakes(during.botId, during.box.id, { why: WHY, signal: stop.signal })).resolves.toEqual(kept);
    expect(stops()).toHaveLength(0);
    expect(creates()).toHaveLength(0);
  });

  it("is left as it is when automatic replacement is switched off while it is looked at", async () => {
    const { botId, box } = await botWith("archived");
    meanwhile = (_method, path) => { if (path === `/boxes/${box.id}`) autoOn = false; };
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "automatic replacement is off" });
    expect(stops()).toHaveLength(0);
    expect(creates()).toHaveLength(0);
  });

  it("is held for its bot while it is replaced, so nobody starts to drive it, and is left alone while someone else changes it", async () => {
    const { botId, box } = await botWith("archived");
    const atStop: { claims: string[]; underWay: Promise<void> | null } = { claims: [], underWay: null };
    meanwhile = (_method, path) => { if (path === `/boxes/${box.id}/stop`) Object.assign(atStop, { claims: [...claims], underWay: recovery.replacing(botId) }); };
    expect(recovery.replacing(botId)).toBeNull();
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    expect(atStop.claims).toEqual([`claim ${botId}`]);
    expect(atStop.underWay).toBeInstanceOf(Promise);
    await atStop.underWay;
    expect(claims).toEqual([`claim ${botId}`, `release ${botId}`]);
    expect(recovery.replacing(botId)).toBeNull();

    at += 2 * HOUR;
    const taken = await botWith("archived");
    changing.add(taken.botId);
    await expect(recovery.neverWakes(taken.botId, taken.box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "it is being changed" });
    expect(recovery.replacing(taken.botId)).toBeNull();
    expect(stops()).toHaveLength(1);
  });

  it("is left as it is when a last look cannot read it, or finds that something woke it or that it left its stop since its last wait", async () => {
    const iso = (time: number) => new Date(time).toISOString(), since = at - HOUR;
    const last: MissRecord = { at, reason: "still_stopping", retry: "later", newComputerHelps: false, state: "archiving", stateSince: since };
    const moved = { kind: "kept", why: "something woke it, or it left its stop, since its last wait" };
    const woken = await botWith("archiving", { stateSince: iso(since), resumedAt: iso(at + 1_000) });
    await expect(recovery.neverWakes(woken.botId, woken.box.id, { why: WHY, last })).resolves.toEqual(moved);
    const again = await botWith("archiving", { stateSince: iso(at + 1_000) });
    await expect(recovery.neverWakes(again.botId, again.box.id, { why: WHY, last })).resolves.toEqual(moved);
    const unread = await botWith("archiving");
    boxReadStatus.set(unread.box.id, 503);
    await expect(recovery.neverWakes(unread.botId, unread.box.id, { why: WHY, last })).resolves.toEqual({ kind: "kept", why: "its state could not be read" });
    expect(stops()).toHaveLength(0);
    expect(creates()).toHaveLength(0);
    const stuck = await botWith("archiving", { stateSince: iso(since), resumedAt: iso(at - 60_000) });
    await expect(recovery.neverWakes(stuck.botId, stuck.box.id, { why: WHY, last })).resolves.toEqual({ kind: "replaced" });
  });

  it("stays the bot's when it runs on after the provider took its stop: nothing is renamed, made or deleted, and it is not tried again for half an hour", async () => {
    stopWaitMs = 40;
    const { botId, box } = await botWith("archived");
    stopIgnored.add(box.id);
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "it was not set aside (still-running)" });
    expect(box.name).toBe(await boat.boatNameFor(botId));
    expect(requests.filter((request) => request.method === "PATCH")).toHaveLength(0);
    expect(creates()).toHaveLength(0);
    box.state = "archived";
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: expect.stringContaining("tried again after 30") });
    expect(stops()).toHaveLength(1);
  });

  it("is taken back at the relay again on the hourly pass when the relay did not answer that, and only once it did", async () => {
    const { botId, box } = await botWith("archived");
    createFailures = 2;
    takeBackUnanswered.add(box.id);
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: "it was not set aside (create-failed)" });
    expect(box.name).toBe(await boat.boatNameFor(botId));
    const takenBack = () => requests.filter((request) => request.method === "DELETE" && request.path === `/boxes/${box.id}/set-aside`).length;
    await recovery.asideAgain();
    expect([takenBack(), asideAt.has(box.id)]).toEqual([2, true]);
    // The record of it outlives a restart.
    recovery.close();
    await load();
    start();
    takeBackUnanswered.clear();
    await recovery.asideAgain();
    expect([takenBack(), asideAt.has(box.id)]).toEqual([3, false]);
    await recovery.asideAgain();
    expect(takenBack()).toBe(3);
  });

  it("is left as it is when it is awake after all, or gone", async () => {
    const awake = await botWith("idle");
    await expect(recovery.neverWakes(awake.botId, awake.box.id, { why: WHY })).resolves.toEqual({ kind: "answers" });
    const gone = await botWith("archived");
    boxes = boxes.filter((box) => box.id !== gone.box.id);
    await expect(recovery.neverWakes(gone.botId, gone.box.id, { why: WHY })).resolves.toEqual({ kind: "gone" });
    expect(stops()).toHaveLength(0);
    expect(creates()).toHaveLength(0);
  });

  it("keeps the old computer, unchanged and still the bot's, when the provider will not rename it; that uses up no limit, and is tried again half an hour later", async () => {
    const { botId, box } = await botWith("archiving");
    renameRefused.add(box.id);
    // The refusal comes five minutes on: the half hour counts from there.
    meanwhile = (method) => { if (method === "PATCH") at += 5 * 60_000; };
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: "it was not set aside (rename-failed)" });
    meanwhile = null;
    expect(boxes.find((candidate) => candidate.id === box.id)?.name).toBe(box.name);
    expect(creates()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
    expect(asideAt.has(box.id)).toBe(false);
    // Not tried again at every routine try meanwhile.
    at += 10 * 60_000;
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: expect.stringContaining("would not stop or rename it 10 minutes ago") });
    // Another bot's computer is not held back by it: nothing was replaced.
    const other = await botWith("archived");
    await expect(recovery.neverWakes(other.botId, other.box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    // Half an hour on, and the provider now takes the rename, its own one still goes, within this bot's own six hours.
    at += 2 * 60 * 60_000;
    renameRefused.clear();
    box.state = "archived";
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
  });

  it("is replaced at most once per bot in six hours, and at most three times a day in this installation", async () => {
    const first = await botWith("archived");
    await expect(recovery.neverWakes(first.botId, first.box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    at += 2 * HOUR;
    const again = newest()!;
    again.state = "archived";
    await expect(recovery.neverWakes(first.botId, again.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: expect.stringContaining("in the last 6 hours") });
    for (let more = 0; more < 2; more++) {
      const other = await botWith("archived");
      await expect(recovery.neverWakes(other.botId, other.box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
      at += 2 * HOUR;
    }
    const fourth = await botWith("archived");
    await expect(recovery.neverWakes(fourth.botId, fourth.box.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: "this installation already replaced 3 computers for not waking today" });
    expect(creates()).toHaveLength(3);
    at += 23 * HOUR;
    await expect(recovery.neverWakes(fourth.botId, fourth.box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
  });

  it("is counted each time it is replaced: taken back by the person and replaced again, it leaves room for one more that day, not two", async () => {
    const { botId, box } = await botWith("archived");
    for (let time = 0; time < 2; time++) {
      await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
      await recovery.takeBack(botId, box.id);
      expect(box.name).toBe(await boat.boatNameFor(botId));
      at += 7 * HOUR;
    }
    const third = await botWith("archived");
    await expect(recovery.neverWakes(third.botId, third.box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    at += 2 * HOUR;
    const fourth = await botWith("archived");
    await expect(recovery.neverWakes(fourth.botId, fourth.box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "this installation already replaced 3 computers for not waking today" });
  });

  it("is replaced within the limits also when two bots' computers are looked at in the same moment", async () => {
    const two = [await botWith("archived"), await botWith("archived")];
    const outcomes = await Promise.all(two.map(({ botId, box }) => recovery.neverWakes(botId, box.id, { why: WHY })));
    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(["kept", "replaced"]);
    expect(stops()).toHaveLength(1);
    expect(creates()).toHaveLength(1);
  });

  it("makes no second computer after a restart in the middle of a replacement: the limit holds, and the create already sent is the one used", async () => {
    deletesAllowed = true;
    const { botId, box } = await botWith("archived");
    // The provider makes the new computer, but its answer is lost twice: the replacement cannot finish, and the old one is
    // given back its name.
    createFailures = 2;
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: "it was not set aside (create-failed)" });
    expect(boxes.find((candidate) => candidate.id === box.id)?.name).toBe(box.name);
    // Given its name back, it was taken back at the relay too: it counts again.
    expect(requests.filter((request) => request.path === `/boxes/${box.id}/set-aside`).map((request) => request.method)).toEqual(["POST", "DELETE"]);
    expect(asideAt.has(box.id)).toBe(false);
    const keys = new Set(creates().map((request) => request.headers["idempotency-key"]));
    expect(keys.size).toBe(1);

    // A restart: the record of the replacement was written before it was tried, so the limit still holds.
    recovery.close();
    await load();
    start();
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: expect.stringContaining("in the last 6 hours") });

    // When the bot does get a new computer (here the person's Replace computer), it is the one the provider already made.
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    const made = await provisioned(botId);
    expect(new Set(creates().map((request) => request.headers["idempotency-key"]))).toEqual(keys);
    expect(boxes.filter((candidate) => candidate.id !== box.id).map((candidate) => candidate.id)).toEqual([made.boxId]);

    // The person's own replacement of that computer does not clear the count of the one that was tried by itself.
    boxes.find((candidate) => candidate.id === made.boxId)!.state = "archived";
    await expect(recovery.neverWakes(botId, made.boxId, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: expect.stringContaining("in the last 6 hours") });
  });
});

describe("a start the Admin refuses for computers at once", () => {
  it("names the set-aside computer that holds a place, and where the person deletes it", async () => {
    // A relay from before the set-aside route still counts it.
    oldRelay = true;
    const refusal = boat.boatRefusal(429, "boat create", { ok: false, code: "limit_reached", reason: "at_once", limit: 1, used: 1 }, true);
    const { botId, box } = await botWith("error");
    await boat.findBoat(cfg, botId);
    expect(recovery.claimSentence("another-bot", refusal)).toBeUndefined();
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(setAside(box.id)).toBe(true);
    expect(recovery.claimSentence("another-bot", refusal)).toMatch(/set aside, with their files, until \d{4}-\d{2}-\d{2}.*Settings → Desktops & browser → Desktops/);
    expect(recovery.claimSentence("another-bot", new Error("something else"))).toBeUndefined();
  });

  it("does not name one the relay freed: deleting it would free no place", async () => {
    const refusal = boat.boatRefusal(429, "boat create", { ok: false, code: "limit_reached", reason: "at_once", limit: 1, used: 1 }, true);
    const { botId, box } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(setAside(box.id)).toBe(true);
    expect(asideAt.has(box.id)).toBe(true);
    expect(recovery.claimSentence("another-bot", refusal)).toBeUndefined();
  });
});

describe("automatic replacement", () => {
  it("is on unless the environment or config.json turns it off, and the environment wins", () => {
    const on = recoveryModule.cloudComputerAutoReplace;
    expect(on({}, {})).toBe(true);
    expect(on({ features: { cloudComputerAutoReplace: false } }, {})).toBe(false);
    expect(on({ features: { cloudComputerAutoReplace: false } }, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: "1" })).toBe(true);
    expect(on({ features: { cloudComputerAutoReplace: true } }, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: "0" })).toBe(false);
    for (const off of ["0", "false", "off", "no", " FALSE ", "Off"]) expect(on({}, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: off })).toBe(false);
    for (const value of ["1", "true", "on", "yes"]) expect(on({ features: { cloudComputerAutoReplace: false } }, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: value })).toBe(true);
    // Anything else leaves it to config.json.
    expect(on({ features: { cloudComputerAutoReplace: false } }, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: "maybe" })).toBe(false);
    expect(on({}, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: "" })).toBe(true);
  });
});

describe("with automatic replacement switched off", () => {
  beforeEach(() => { autoOn = false; });

  it("never deletes a computer the provider reports in error: the bot and the person hear it once", async () => {
    const { botId } = await botWith("error");
    await boat.findBoat(cfg, botId);
    for (let i = 0; i < 3; i++) { await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON); at += DEAD_CONFIRM; }
    expect(deletes()).toHaveLength(0);
    expect(requests.some((request) => request.method === "POST" && request.path === "/boxes")).toBe(false);
    expect(told).toEqual([[botId, "needsPerson"]]);
    expect(recovery.status(botId)?.state).toBe("needs-person");
  });

  it("still restarts a computer that stopped answering, but never deletes it after ten minutes", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(stops().map((request) => request.path)).toEqual([`/boxes/${box.id}/stop`]);
    expect(requests.some((request) => request.path === `/boxes/${box.id}/resume`)).toBe(true);
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([[botId, "needsPerson"]]);
    expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect(recovery.refusal(box.id, "before")).toBeNull();
    await jump(6 * 60_000);
    health.answered(witness.box.id);
    health.unanswered(box.id);
    expect(recovery.status(botId)?.state).toBe("not-responding");
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([[botId, "needsPerson"]]);
  });

  it("Replace computer still deletes it and the next start makes a new one", async () => {
    deletesAllowed = true;
    const { botId, box } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
    const created = await provisioned(botId);
    expect(created.boxId).not.toBe(box.id);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED_BY_PERSON);
  });
});

describe("deletes from this installation", () => {
  it("are sent one at a time, whoever asks for them, with each one fenced on disk before it waits", async () => {
    deletesAllowed = true;
    deleteDelayMs = 300;
    const first = await botWith("ready");
    const second = await botWith("ready");
    await boat.findBoat(cfg, first.botId);
    await boat.findBoat(cfg, second.botId);
    const both = Promise.all([recovery.replace(first.botId), recovery.replace(second.botId)]);
    await until(() => deletes().length === 1);
    expect(journal.getBoatDeletion(second.box.id)).toBeTruthy();
    await both;
    expect(deleteSpans).toHaveLength(2);
    const [a, b] = deleteSpans;
    expect(b!.start).toBeGreaterThanOrEqual(a!.end);
  });
});
