// A computer set aside from a bot, taken back by the person (Settings → Desktops & browser → Desktops): it gets the bot's
// name again and the bot's computer until then is stopped, renamed and set aside in its place, at the relay too, so the
// plan's computers at once stay right. Every step that fails is undone; nothing is ever deleted. A loopback stand-in plays
// the Cloud's relay, with its set-aside rules (BOAT_ASIDE: a set-aside computer that is stopped holds no place, and its wake
// is checked against the plan's limit first) or, as an older relay, without the route. No network, no real computer.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "./config.ts";

type Box = { id: string; name: string; state: string };

const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
let made = 0;
const newId = () => `bx_${String(made++).padStart(8, "0").split("").map((digit) => ALPHABET[Number(digit)]).join("")}`;

let server: Server;
let boxes: Box[] = [];
let requests: Array<{ method: string; path: string; name?: string }> = [];
/** The relay's set-aside computers (`asideAt`). */
let aside = new Set<string>();
/** The plan's computers at once. */
let planLimit = 1;
/** A relay from before the set-aside route: it answers 403 `not_available`, as it did for any action it did not know. */
let oldRelay = false;
/** Renames of these computers to the name of their bot are refused. */
let refuseRename = new Set<string>();
/** The relay refuses to set these aside. */
let refuseAside = new Set<string>();
/** A rename of these computers is done but answered 502, as a reply lost on the way. */
let answerRenameFailed = new Set<string>();
/** A rename of these computers to a set-aside name gets no answer until the test ends: the server is gone before it hears. */
let holdRename = new Set<string>();
let heldRenames: Array<import("node:http").ServerResponse> = [];
/** The provider refuses to stop these. */
let refuseStop = new Set<string>();
/** A stop reads `ready`, then `archiving`, for this many reads before `archived`. */
let slowStop = 0;
let stopReads = new Map<string, number>();

const send = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
/** Held against the plan as the relay counts them: every computer, except one set aside while it is stopped. */
const held = (except: string) => boxes.filter((box) => box.id !== except && !(aside.has(box.id) && box.state === "archived")).length;

const realSetTimeout = globalThis.setTimeout;
beforeAll(async () => {
  // The provider's ready poll (2.5 s) and the set-aside's stop wait (2.5 s) look again at once here.
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    realSetTimeout(fn, ms === 2500 ? 5 : ms, ...args)) as typeof setTimeout;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://relay.test");
      const path = url.pathname.replace(/^\/relay\/api\/box\/v1/, "");
      const body = raw ? JSON.parse(raw) : {};
      const method = req.method ?? "GET";
      requests.push({ method, path, ...(typeof body.name === "string" ? { name: body.name } : {}) });
      if (path === "/boxes" && method === "GET") return send(res, 200, { ok: true, boxes, pageInfo: { nextCursor: null } });
      const operation = /^\/deletion-operations\/([^/]+)$/.exec(path);
      if (operation && method === "GET") return send(res, 200, { ok: true, operation: { id: operation[1], kind: "box", targetId: "", status: "completed" } });
      const match = /^\/boxes\/([^/]+)(?:\/(stop|resume|desktop|set-aside|commands))?$/.exec(path);
      if (match?.[2] === "set-aside" && oldRelay) return send(res, 403, { ok: false, code: "not_available", message: "This cloud computer action is not included." });
      const box = match ? boxes.find((candidate) => candidate.id === match[1]) : undefined;
      if (!match || !box) return send(res, 404, { ok: false, code: "not_found", message: "That cloud computer does not exist." });
      const action = match[2];
      if (!action && method === "GET") {
        const left = stopReads.get(box.id);
        if (left !== undefined) {
          box.state = left > 1 ? "ready" : left === 1 ? "archiving" : "archived";
          if (left === 0) stopReads.delete(box.id); else stopReads.set(box.id, left - 1);
        }
        return send(res, 200, { ok: true, box });
      }
      if (!action && method === "PATCH") {
        if (refuseRename.has(box.id) && !String(body.name).includes("-set-aside-")) return send(res, 409, { ok: false, code: "conflict", message: "Not now." });
        if (holdRename.has(box.id) && String(body.name).includes("-set-aside-")) { heldRenames.push(res); return; }
        box.name = body.name;
        if (answerRenameFailed.has(box.id)) { answerRenameFailed.delete(box.id); return send(res, 502, { ok: false, code: "upstream_unavailable" }); }
        return send(res, 200, { ok: true, box });
      }
      if (!action && method === "DELETE") {
        if (failDelete) return send(res, 503, { ok: false, code: "upstream_unavailable", message: "Try later." });
        boxes = boxes.filter((candidate) => candidate.id !== box.id);
        return send(res, 202, { ok: true, operation: { id: `bdop_${Buffer.from(box.id.padEnd(16, "x")).toString("hex").slice(0, 32)}`, kind: "box", targetId: box.id, status: "completed" } });
      }
      if (action === "stop" && refuseStop.has(box.id)) return send(res, 503, { ok: false, code: "upstream_unavailable", message: "Try later." });
      if (action === "stop") {
        if (slowStop) stopReads.set(box.id, slowStop); else box.state = "archived";
        return send(res, 200, { ok: true, box });
      }
      if (action === "commands") return send(res, 200, { exitCode: 0, stdout: "", stderr: "" });
      if (action === "resume") {
        // A set-aside computer's wake counts it again, checked against the plan first.
        if (aside.has(box.id) && held(box.id) + 1 > planLimit) {
          const fields = { reason: "at_once", plan: "Personal", limit: planLimit, used: held(box.id) };
          return send(res, 429, { ok: false, code: "limit_reached", message: "Your Personal plan includes 1 cloud computer at once. Delete one to start another.", ...fields, error: { code: "limit_reached", ...fields } });
        }
        aside.delete(box.id);
        box.state = "ready";
        return send(res, 200, { ok: true, box });
      }
      if (action === "desktop") return send(res, 200, { desktopUrl: `https://desktop.test/${box.id}` });
      if (action === "set-aside" && method === "DELETE") { aside.delete(box.id); return send(res, 200, { ok: true, aside: false }); }
      if (action === "set-aside" && method === "POST") {
        if (refuseAside.has(box.id)) return send(res, 409, { ok: false, code: "aside_full", message: "This Cloud already has 3 computers set aside." });
        if (box.state !== "archived" && box.state !== "archiving") return send(res, 409, { ok: false, code: "not_stopped", message: "Stop this cloud computer before setting it aside." });
        aside.add(box.id);
        return send(res, 200, { ok: true, aside: true });
      }
      return send(res, 404, { ok: false });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  vi.stubEnv("OMB_CLOUD_BOAT_URL", `http://127.0.0.1:${port}/relay/api/box/v1`);
  vi.stubEnv("OMB_CLOUD_BOAT_TOKEN", "box_omb_synthetic");
});
afterAll(async () => {
  globalThis.setTimeout = realSetTimeout;
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const cfg = {} as AppConfig;
const DAY = 24 * 60 * 60_000;
let boat: typeof import("./boat.ts");
let setAsideName: typeof import("./boat-set-aside.ts").setAsideBoatName;
let words: typeof import("../shared/cloud-computer-recovery.ts");
let recovery: import("./boat-recovery.ts").BoatRecovery;
let dir: string;
let file: string;
let logs: string[];
let forgotten: string[];
let at = Date.UTC(2026, 11, 18, 12);

beforeEach(async () => {
  boxes = []; requests = []; aside = new Set(); planLimit = 1; oldRelay = false; refuseRename = new Set(); refuseAside = new Set(); slowStop = 0; stopReads = new Map(); answerRenameFailed = new Set();
  logs = []; forgotten = []; sweepDeletes = false; failDelete = false; holdRename = new Set(); heldRenames = []; refuseStop = new Set(); provisionGate = Promise.resolve(); toldLines = [];
  dir = mkdtempSync(join(tmpdir(), "omb-take-back-"));
  file = join(dir, "boat-replacements.json");
  vi.resetModules();
  boat = await import("./boat.ts");
  setAsideName = (await import("./boat-set-aside.ts")).setAsideBoatName;
  words = await import("../shared/cloud-computer-recovery.ts");
  const { createBoatRecovery } = await import("./boat-recovery.ts");
  makeRecovery = () => createBoatRecovery({ cfg: () => cfg, tell: (owner, line, vars) => { toldLines.push([owner, line, vars]); }, log: (line) => logs.push(line), file, now: () => at, forgetWakes: (boxId) => forgotten.push(boxId),
    // A replacement's new computer (the stand-in relay makes none): ready, under the bot's name, half a minute on.
    provision: async (_cfg, owner) => {
      await provisionGate;
      const box = { id: newId(), name: await boat.boatNameFor(owner), state: "ready" };
      boxes.push(box);
      at += 30_000;
      return { boxId: box.id };
    } });
  recovery = makeRecovery();
});
let makeRecovery: () => import("./boat-recovery.ts").BoatRecovery;
/** The recovery started again on records written as given: a restart. */
function restartWith(records: unknown[]) {
  recovery.close();
  writeFileSync(file, JSON.stringify(records));
  recovery = makeRecovery();
}
/** A replacement's new computer is made once this resolves. */
let provisionGate: Promise<unknown> = Promise.resolve();
/** What the person was told. */
let toldLines: unknown[][] = [];
/** The 7-day sweep may delete in this test; nothing else ever may. */
let sweepDeletes = false;
/** The provider turns a deletion away. */
let failDelete = false;
const realTimeout = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));
const waitFor = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await realTimeout(5); };
const deletes = () => requests.filter((request) => request.method === "DELETE" && !request.path.endsWith("/set-aside"));
afterEach(() => {
  recovery.close();
  rmSync(dir, { recursive: true, force: true });
  // Nothing here deletes a computer, but the sweep of one whose time is up.
  if (!sweepDeletes) expect(deletes()).toEqual([]);
  for (const res of heldRenames) send(res, 503, { ok: false, code: "upstream_unavailable" });
});

let bots = 0;
/** A bot whose computer was set aside `daysAgo` (stopped, renamed, freed at the relay), and that has `current` now. */
async function setAsideFor(options: { daysAgo?: number; current?: "ready" | "archived" | "error" | null } = {}) {
  const botId = `bot-back-${bots++}`, name = await boat.boatNameFor(botId);
  const setAt = at - (options.daysAgo ?? 1) * DAY;
  const old = { id: newId(), name: await setAsideName(botId, setAt), state: "archived" };
  boxes.push(old);
  aside.add(old.id);
  const current = options.current === null ? null : { id: newId(), name, state: options.current ?? "ready" };
  if (current) boxes.push(current);
  return { botId, name, old, current, owners: [{ botId, name: "Scout", inUse: false }] };
}

/** Settings' Open and Use again on `old`, a computer set aside from `bot`, through their real routes. */
async function asideRoutes(bot: { id: string; name: string; defaultBot?: { person: string } }, old: Box, boatRecovery: Pick<import("./boat-recovery.ts").BoatRecovery, "takeBack" | "opened" | "openedAwake">, claims = { held: 0 }) {
  const { createCloudComputerAsideRoutes } = await import("./routes/cloud-computer-aside.ts");
  const route = createCloudComputerAsideRoutes({
    store: { bot: (id: string) => (id === bot.id ? bot : undefined) } as never, cfg, managedBoatOwners: () => [{ botId: bot.id, name: bot.name, inUse: false }],
    boatRecovery, computerProviderConfigTransitions: new Set(), providerTransitionMessage: () => "", botHasActiveTurn: () => false, cloudComputerOwner: (owner) => owner.id,
    claimBotComputerLifecycle: () => () => {}, claimBoatInventoryRequest: () => () => {}, claimManagedBoatMutation: () => { claims.held++; return () => { claims.held--; }; }, cloudComputerUsed: () => {},
  });
  return async (action: "open" | "take-back", email?: string) => {
    let answer: { status: number; body: any } | null = null;
    await route({ req: { headers: { "content-type": "application/json" } } as never, res: {} as never, url: new URL("http://x"), method: "POST",
      path: `/api/computers/boxes/${old.id}/${action}`, auth: email ? { kind: "session", session: { email } as never, via: "cookie", scopes: ["admin"] } : { kind: "loopback", scopes: ["admin"] },
      json: ((_res: unknown, status: number, body: unknown) => { answer = { status, body }; }) as never, readBody: (async () => ({ confirmName: old.name })) as never });
    return answer!;
  };
}

describe("a computer set aside from a bot", () => {
  it("is listed as its bot's, set aside, while the bot exists; one whose bot is gone stays left behind", async () => {
    const { botId, old, current, owners } = await setAsideFor();
    const gone = { id: newId(), name: await setAsideName("bot-deleted", at), state: "archived" };
    boxes.push(gone);
    const inventory = await boat.listManagedBoats(cfg, owners);
    const found = (boxId: string) => inventory.instances.find((instance) => instance.boxId === boxId);
    expect(found(old.id)).toMatchObject({ ownerBotId: null, orphaned: true, asideFor: { botId, name: "Scout" } });
    expect(found(current!.id)).toMatchObject({ ownerBotId: botId, orphaned: false });
    expect(found(current!.id)).not.toHaveProperty("asideFor");
    expect(found(gone.id)).toMatchObject({ ownerBotId: null, orphaned: true });
    expect(found(gone.id)).not.toHaveProperty("asideFor");
  });

  it("is taken back: it has the bot's name again, and the bot's computer until then is stopped and set aside in its place, at the relay too", async () => {
    const { botId, name, old, current } = await setAsideFor({ daysAgo: 2 });
    await expect(recovery.takeBack(botId, old.id)).resolves.toEqual({ ok: true, previous: current!.id });
    // With the time: never the name of a computer set aside the same day.
    const swappedName = await setAsideName(botId, at, { time: true });
    expect(swappedName).toMatch(/-set-aside-2026-12-18-120000$/);
    expect(old).toMatchObject({ name });
    expect(current).toMatchObject({ name: swappedName, state: "archived" });
    expect([...aside]).toEqual([current!.id]);
    // In this order: the relay never counts more set aside than before, and no two computers have the bot's name at once. The
    // bot's computer's browser is closed before its stop, as a sleep does.
    expect(requests.filter((request) => request.method !== "GET").map((request) => `${request.method} ${request.path}${request.name ? ` ${request.name}` : ""}`)).toEqual([
      `DELETE /boxes/${old.id}/set-aside`,
      `POST /boxes/${current!.id}/commands`,
      `POST /boxes/${current!.id}/stop`,
      `PATCH /boxes/${current!.id} ${swappedName}`,
      `POST /boxes/${current!.id}/set-aside`,
      `PATCH /boxes/${old.id} ${name}`,
    ]);
    expect((await boat.findBoat(cfg, botId))?.id).toBe(old.id);
    // The swapped-out one is kept seven days like any other, as the person's own (counted against no limit, told to no one).
    const records = JSON.parse(readFileSync(file, "utf8"));
    expect(records).toEqual([expect.objectContaining({ owner: botId, boxId: current!.id, manual: true, toldPerson: true, relayAside: true, swapped: true, setAside: { name: swappedName, until: at + 7 * DAY } })]);
    expect(records[0]).not.toHaveProperty("toldBot");
    expect(forgotten.sort()).toEqual([old.id, current!.id].sort());
    // The bot hears it once, on its first computer call on the one taken back, with the date the other one is kept until.
    expect(recovery.notice(old.id)).toBe(words.cloudComputerSwappedNotice("2026-12-25"));
    expect(recovery.notice(old.id)).toBeNull();
    // The listing shows each one's date to be deleted, and the one taken back has none.
    expect(recovery.asideUntil(current!.id, current!.name)).toBe(at + 7 * DAY);
    expect(recovery.asideUntil(old.id, old.name)).toBeNull();
    const listed = await boat.listManagedBoats(cfg, [{ botId, name: "Scout", inUse: false }]);
    expect(listed.instances.find((instance) => instance.boxId === current!.id)).toMatchObject({ asideFor: { botId, name: "Scout" } });
  });

  it("is taken back the same day it was set aside without two computers ever sharing a name", async () => {
    const { botId, name, old, current } = await setAsideFor({ daysAgo: 0 });
    expect(old.name).toBe(await setAsideName(botId, at));
    await recovery.takeBack(botId, old.id);
    expect(old.name).toBe(name);
    expect(current!.name).toBe(await setAsideName(botId, at, { time: true }));
    expect(requests.filter((request) => request.method === "PATCH").map((request) => request.name)).not.toContain(await setAsideName(botId, at));
    expect((await boat.findBoat(cfg, botId))?.id).toBe(old.id);
  });

  it("reads back a rename that got no answer: done, it counts as done, and no stray name is left", async () => {
    const { botId, name, old, current } = await setAsideFor();
    answerRenameFailed.add(old.id);
    await expect(recovery.takeBack(botId, old.id)).resolves.toEqual({ ok: true, previous: current!.id });
    expect(old.name).toBe(name);
    expect(current!.name).toMatch(/-set-aside-/);
  });

  it("is taken back by a bot that has no computer now: only renamed, and counted at the relay again", async () => {
    const { botId, name, old } = await setAsideFor({ current: null });
    await expect(recovery.takeBack(botId, old.id)).resolves.toEqual({ ok: true, previous: null });
    expect(old.name).toBe(name);
    expect(aside.size).toBe(0);
  });

  it("is taken back through a relay from before the set-aside route, which counts every computer as before", async () => {
    oldRelay = true;
    const { botId, name, old, current } = await setAsideFor();
    await recovery.takeBack(botId, old.id);
    expect(old.name).toBe(name);
    expect(current!.name).toMatch(/-set-aside-2026-12-18-120000$/);
  });

  it("undoes the swap when the relay will not free the bot's computer's place: on a full plan the one taken back could not wake", async () => {
    const { botId, old, current } = await setAsideFor();
    const before = { old: old.name, current: current!.name };
    refuseAside.add(current!.id);
    await expect(recovery.takeBack(botId, old.id)).rejects.toMatchObject({ status: 503,
      message: "The cloud desktops could not be swapped. The bot's cloud desktop was stopped and stays its own, with its files; it wakes again on its next use. Try again in a minute." });
    expect({ old: old.name, current: current!.name }).toEqual(before);
    expect([...aside]).toEqual([old.id]);
    // Only the one asked for is recorded, kept seven days from now: a take-back that failed never leaves it to the next sweep.
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([expect.objectContaining({ boxId: old.id, setAside: { name: old.name, until: at + 7 * DAY } })]);
    expect((await boat.findBoat(cfg, botId))?.id).toBe(current!.id);
  });

  it("changes nothing when the set-aside computer cannot be renamed, giving the bot's computer its name back", async () => {
    const { botId, name, old, current } = await setAsideFor();
    refuseRename.add(old.id);
    current!.state = "archived";
    await expect(recovery.takeBack(botId, old.id)).rejects.toMatchObject({ status: 503, message: "The cloud desktops could not be swapped, so nothing was changed. Try again in a minute." });
    expect(current!.name).toBe(name);
    expect(old.name).toMatch(/-set-aside-/);
    expect([...aside]).toEqual([old.id]);
    // Only the one asked for is recorded, kept seven days from now: a take-back that failed never leaves it to the next sweep.
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([expect.objectContaining({ boxId: old.id, setAside: { name: old.name, until: at + 7 * DAY } })]);
  });

  it("keeps both, set aside and listed, when neither can be given the bot's name: the next take-back only renames", async () => {
    const { botId, name, old, current } = await setAsideFor();
    refuseRename.add(old.id).add(current!.id);
    await expect(recovery.takeBack(botId, old.id)).rejects.toMatchObject({ status: 503, message: "The cloud desktops could not be swapped: both are now set aside with their files, each kept until the date shown beside it, and this bot gets a new cloud desktop on its next use. Use again makes either one its desktop." });
    // Each keeps a date, shown beside it; the bot is told nothing of a swap that did not happen.
    expect(recovery.asideUntil(current!.id, current!.name)).toBe(at + 7 * DAY);
    expect(recovery.asideUntil(old.id, old.name)).toBe(at + 7 * DAY);
    expect(recovery.notice(boxes.find((box) => box.id !== old.id && box.id !== current!.id)?.id ?? "none")).toBeNull();
    expect([old.name, current!.name].every((each) => each.includes("-set-aside-"))).toBe(true);
    expect(aside).toEqual(new Set([old.id, current!.id]));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([expect.objectContaining({ boxId: old.id, setAside: { name: old.name, until: at + 7 * DAY } }),
      expect.objectContaining({ boxId: current!.id, setAside: expect.objectContaining({ name: current!.name }) })]);
    refuseRename.clear();
    await expect(recovery.takeBack(botId, old.id)).resolves.toEqual({ ok: true, previous: null });
    expect(old.name).toBe(name);
  });

  it("waits for the bot's computer to read stopped before it is set aside at the relay", async () => {
    const { botId, name, old, current } = await setAsideFor();
    slowStop = 3;
    await recovery.takeBack(botId, old.id);
    expect(old.name).toBe(name);
    expect([...aside]).toEqual([current!.id]);
  });

  it("renames a broken computer of the bot without stopping it or setting it aside at the relay", async () => {
    const { botId, name, old, current } = await setAsideFor({ current: "error" });
    await expect(boat.findBoat(cfg, botId)).resolves.toBeNull();
    await expect(recovery.takeBack(botId, old.id)).resolves.toEqual({ ok: true, previous: current!.id });
    expect(old.name).toBe(name);
    expect(current!.name).toMatch(/-set-aside-/);
    expect(requests.some((request) => request.path.startsWith(`/boxes/${current!.id}/`))).toBe(false);
  });

  it("refuses a computer that is not set aside from this bot", async () => {
    const { old } = await setAsideFor();
    const other = await setAsideFor();
    await expect(recovery.takeBack(other.botId, old.id)).rejects.toMatchObject({ status: 409 });
    await expect(recovery.takeBack(other.botId, other.current!.id)).rejects.toMatchObject({ status: 409 });
    expect(requests.filter((request) => request.method !== "GET")).toEqual([]);
  });

  it("opens only within the plan's computers at once, in the relay's words, and is set aside again once it sleeps", async () => {
    const { botId, old } = await setAsideFor();
    const refused = await boat.openBoatDesktop(cfg, old.id).catch((error: unknown) => error as Error & { boatStatus?: number; boatCode?: string });
    expect(refused).toMatchObject({ boatStatus: 429, boatCode: "limit_reached", message: "Your Personal plan includes 1 cloud computer at once. Delete one to start another." });
    planLimit = 2;
    await expect(boat.openBoatDesktop(cfg, old.id)).resolves.toEqual({ joinUrl: `https://desktop.test/${old.id}`, state: "ready" });
    expect(aside.has(old.id)).toBe(false);
    // Recorded as set aside here (the take-back of another computer wrote it), it is freed at the relay again once stopped.
    await recovery.takeBack(botId, old.id);
    const swapped = boxes.find((box) => box.name.includes("-set-aside-"))!;
    planLimit = 3;
    await boat.openBoatDesktop(cfg, swapped.id);
    expect(aside.has(swapped.id)).toBe(false);
    await recovery.asideAgain(swapped.id);
    expect(aside.has(swapped.id)).toBe(false);
    swapped.state = "archived";
    await recovery.asideAgain(swapped.id);
    expect(aside.has(swapped.id)).toBe(true);
  });

  it("is kept at least seven days from when the person opens it, and never deleted within a day of that or while it is awake", async () => {
    sweepDeletes = true;
    const { botId, old } = await setAsideFor();
    const record = (extra: Record<string, unknown>) => ({ owner: botId, boxId: old.id, at: at - 7 * DAY, toldBot: true, toldPerson: true, setAside: { name: old.name, until: at - 60_000 }, ...extra });
    // Open moves its date to seven days from now.
    restartWith([record({ setAside: { name: old.name, until: at + DAY } })]);
    expect(recovery.opened(botId, old.id)).toBe(at + 7 * DAY);
    expect(recovery.asideUntil(old.id, old.name)).toBe(at + 7 * DAY);
    // Past its date, but opened two hours ago: kept.
    restartWith([record({ openedAt: at - 2 * 60 * 60_000 })]);
    await recovery.sweep();
    expect(deletes()).toEqual([]);
    // Past its date and awake (the person is on it): kept.
    old.state = "ready";
    restartWith([record({})]);
    await recovery.sweep();
    expect(deletes()).toEqual([]);
    // Past its date, stopped, opened over a day ago: deleted, as before.
    old.state = "archived";
    restartWith([record({ openedAt: at - 25 * 60 * 60_000 })]);
    await recovery.sweep();
    expect(deletes().map((request) => request.path)).toEqual([`/boxes/${old.id}`]);
  });

  it("is put back to sleep an hour after the person opened it, after a restart too, and set aside at the relay again", async () => {
    const { botId, old } = await setAsideFor();
    planLimit = 2;
    // A take-back's computer: set aside at the relay too.
    restartWith([{ owner: botId, boxId: old.id, at, manual: true, toldBot: true, toldPerson: true, relayAside: true, setAside: { name: old.name, until: at + 7 * DAY } }]);
    await boat.openBoatDesktop(cfg, old.id);
    recovery.opened(botId, old.id);
    expect(old.state).toBe("ready");
    at += 59 * 60_000;
    await recovery.sleepOpened();
    expect(old.state).toBe("ready");
    // The server restarts within the hour: the open is read back from the records.
    recovery.close();
    recovery = makeRecovery();
    at += 2 * 60_000;
    await recovery.sleepOpened();
    expect(old.state).toBe("archived");
    expect(requests.filter((request) => request.method === "POST" && request.path === `/boxes/${old.id}/stop`)).toHaveLength(1);
    expect(aside.has(old.id)).toBe(true);
    // Taken back meanwhile, one is left alone.
    const other = await setAsideFor();
    await boat.openBoatDesktop(cfg, other.old.id).catch(() => undefined);
    planLimit = 3;
    await boat.openBoatDesktop(cfg, other.old.id);
    recovery.opened(other.botId, other.old.id);
    await recovery.takeBack(other.botId, other.old.id);
    at += 61 * 60_000;
    await recovery.sleepOpened();
    expect(other.old.state).toBe("ready");
  });

  it("is opened or taken back only by the member whose own MausBot it is, on a Team Cloud", async () => {
    const { botId, old } = await setAsideFor();
    const call = await asideRoutes({ id: botId, name: "Scout", defaultBot: { person: "Mira@Acme.test" } }, old, { takeBack: async () => ({ ok: true, previous: null }), opened: () => null, openedAwake: () => {} });
    expect(await call("open", "admin@acme.test")).toEqual({ status: 403, body: { error: "Only the member whose own MausBot this is can open or take back its set-aside desktop." } });
    expect(await call("take-back", "admin@acme.test")).toMatchObject({ status: 403 });
    // The member: past the check (the plan's limit answers the open, the take-back goes through).
    expect(await call("open", "mira@acme.test")).toMatchObject({ status: 429 });
    expect(await call("take-back", "mira@acme.test")).toEqual({ status: 200, body: { ok: true, previous: null } });
  });

  it("is never deleted by the sweep during its own take-back, or after a take-back that failed, even past its date", async () => {
    sweepDeletes = true;
    const { botId, name, old, current } = await setAsideFor({ daysAgo: 7 });
    const pastDate = [{ owner: botId, boxId: old.id, at: at - 7 * DAY, toldBot: true, toldPerson: true, setAside: { name: old.name, until: at - 60_000 } }];
    // The sweep fires while the take-back waits for the bot's computer to stop.
    restartWith(pastDate);
    slowStop = 6;
    const swap = recovery.takeBack(botId, old.id);
    await waitFor(() => requests.some((request) => request.method === "POST" && request.path === `/boxes/${current!.id}/stop`));
    await recovery.sweep();
    await expect(swap).resolves.toEqual({ ok: true, previous: current!.id });
    expect(old.name).toBe(name);
    expect(deletes()).toEqual([]);
    // A take-back that fails on a row past its date leaves it a week: the next sweep keeps it.
    const other = await setAsideFor({ daysAgo: 7 });
    restartWith([{ ...pastDate[0], owner: other.botId, boxId: other.old.id, setAside: { name: other.old.name, until: at - 60_000 } }]);
    refuseAside.add(other.current!.id);
    await expect(recovery.takeBack(other.botId, other.old.id)).rejects.toMatchObject({ status: 503 });
    expect(recovery.asideUntil(other.old.id, other.old.name)).toBe(at + 7 * DAY);
    await recovery.sweep();
    expect(deletes()).toEqual([]);
  });

  it("is not opened or taken back while a deletion of it waits to be confirmed", async () => {
    sweepDeletes = true;
    const { botId, old, current } = await setAsideFor({ daysAgo: 7 });
    restartWith([{ owner: botId, boxId: old.id, at: at - 7 * DAY, toldBot: true, toldPerson: true, setAside: { name: old.name, until: at - 60_000 } }]);
    failDelete = true;
    await recovery.sweep();
    failDelete = false;
    const before = requests.length;
    await expect(recovery.takeBack(botId, old.id)).rejects.toMatchObject({ status: 409, message: "this cloud computer is being deleted — wait for it to finish, or retry Delete if it needs attention" });
    expect(requests.slice(before).filter((request) => request.method !== "GET")).toEqual([]);
    expect(current!.name).toBe(await boat.boatNameFor(botId));
    (await import("./boat-delete-journal.ts")).retireBoatDeletion(old.id);
  });

  it("refuses to take back a computer the provider reports broken, changing nothing", async () => {
    const { botId, old, current } = await setAsideFor();
    old.state = "error";
    const before = requests.length;
    await expect(recovery.takeBack(botId, old.id)).rejects.toMatchObject({ status: 409, message: "The provider reports this cloud desktop broken, so it can't be used again." });
    expect(requests.slice(before).filter((request) => request.method !== "GET")).toEqual([]);
    expect((await boat.findBoat(cfg, botId))?.id).toBe(current!.id);
    // Nothing was written: no record was made or moved.
    expect(existsSync(file)).toBe(false);
  });

  it("is put back to sleep after a restart across the hour, and tried again on the next pass after a stop that failed", async () => {
    const { botId, old } = await setAsideFor();
    planLimit = 2;
    restartWith([{ owner: botId, boxId: old.id, at, manual: true, toldBot: true, toldPerson: true, relayAside: true, setAside: { name: old.name, until: at + 7 * DAY } }]);
    await boat.openBoatDesktop(cfg, old.id);
    recovery.opened(botId, old.id);
    // Down across the hour mark: back at 61 minutes, it is still put back to sleep.
    recovery.close();
    at += 61 * 60_000;
    recovery = makeRecovery();
    const spy = vi.spyOn(boat, "stopBoat").mockRejectedValueOnce(Object.assign(new Error("upstream 502"), { status: 502 }));
    await recovery.sleepOpened();
    expect(old.state).toBe("ready");
    at += 5 * 60_000;
    await recovery.sleepOpened();
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    expect(old.state).toBe("archived");
    expect(aside.has(old.id)).toBe(true);
  });

  it("shows no date on, and never sets aside at the relay, the bot's own computer after a take-back cut short before its rename", async () => {
    const { botId, current } = await setAsideFor();
    const asideName = await setAsideName(botId, at, { time: true });
    restartWith([{ owner: botId, boxId: current!.id, at, manual: true, toldBot: true, toldPerson: true, relayAside: true, setAside: { name: asideName, until: at + 7 * DAY } }]);
    expect(recovery.asideUntil(current!.id, current!.name)).toBeNull();
    current!.state = "archived";
    await recovery.asideAgain();
    expect(aside.has(current!.id)).toBe(false);
  });

  it("lets go of the computer after an Open whose record could not be written, and records it awake only once it was asked to wake", async () => {
    const { botId, old } = await setAsideFor();
    planLimit = 3;
    const claims = { held: 0 }, full = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    let awake = 0;
    const open = async (over: Partial<Parameters<typeof asideRoutes>[2]>) => (await asideRoutes({ id: botId, name: "Scout" }, old,
      { takeBack: async () => ({ ok: true, previous: null }), opened: () => null, openedAwake: () => { awake++; }, ...over }, claims))("open");
    await expect(open({ opened: () => { throw full; } })).rejects.toBe(full);
    expect(requests.filter((request) => request.path.endsWith("/resume"))).toEqual([]);
    expect({ awake, held: claims.held }).toEqual({ awake: 0, held: 0 });
    await expect(open({ openedAwake: () => { throw full; } })).rejects.toBe(full);
    expect(old.state).toBe("ready");
    expect(claims.held).toBe(0);
  });

  it("records an open before the wake, and refuses Open and Use again while a deletion of it waits to be confirmed", async () => {
    sweepDeletes = true;
    const { botId, old } = await setAsideFor({ daysAgo: 7 });
    planLimit = 3;
    const order: string[] = [], resumes = () => requests.filter((request) => request.path.endsWith("/resume")).length;
    const call = await asideRoutes({ id: botId, name: "Scout" }, old, { takeBack: async () => ({ ok: true, previous: null }),
      opened: () => { order.push(`opened, resumes so far ${resumes()}`); return null; }, openedAwake: () => { order.push(`awake, resumes so far ${resumes()}`); } });
    expect(await call("open")).toMatchObject({ status: 200, body: { joinUrl: `https://desktop.test/${old.id}` } });
    expect(order).toEqual(["opened, resumes so far 0", "awake, resumes so far 1"]);
    old.state = "archived";
    restartWith([{ owner: botId, boxId: old.id, at: at - 7 * DAY, toldBot: true, toldPerson: true, setAside: { name: old.name, until: at - 60_000 } }]);
    failDelete = true;
    await recovery.sweep();
    failDelete = false;
    for (const action of ["open", "take-back"] as const) await expect(call(action)).rejects.toMatchObject({ status: 409, message: "this cloud computer is being deleted — wait for it to finish, or retry Delete if it needs attention" });
    (await import("./boat-delete-journal.ts")).retireBoatDeletion(old.id);
  });
});

// The automatic replacement of a bot's computer that never wakes (boat-recovery.ts neverWakes) and the person's take-back use
// one record, one naming and the bot's one lane: neither ever deletes the other's computer, and a restart in the middle of
// a replacement leaves both computers, the old one listed with its date and taken back like any other.
describe("a computer replaced for not waking, beside the person's take-back", () => {
  const WHY = "the Cloud's relay says it cannot wake as it is (resume_failed)";
  const HOUR = 60 * 60_000;
  const records = () => JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, any>>;
  /** The day a computer set aside at `from` is kept until, as the bot and the person read it. */
  const keptUntil = (from: number) => new Date(from + 7 * DAY).toISOString().slice(0, 10);

  it("set aside after a take-back that came first: it finds the computer no longer the bot's and changes nothing", async () => {
    const { botId, name, old, current } = await setAsideFor({ daysAgo: 2, current: "archived" });
    const swap = recovery.takeBack(botId, old.id);
    const replace = recovery.neverWakes(botId, current!.id, { why: WHY });
    await expect(swap).resolves.toEqual({ ok: true, previous: current!.id });
    await expect(replace).resolves.toEqual({ kind: "gone" });
    expect(old.name).toBe(name);
    expect(current!.name).toBe(await setAsideName(botId, at, { time: true }));
    // Nothing made, nothing renamed again.
    expect(boxes).toHaveLength(2);
    expect(requests.filter((request) => request.method === "PATCH")).toHaveLength(2);
    expect((await boat.findBoat(cfg, botId))?.id).toBe(old.id);
  });

  it("set aside before a take-back: the take-back then swaps with the new computer, both old ones are kept, and the person's choice is not replaced again within six hours", async () => {
    const { botId, name, old, current } = await setAsideFor({ daysAgo: 2, current: "archived" });
    const started = at;
    const replace = recovery.neverWakes(botId, current!.id, { why: WHY });
    const swap = recovery.takeBack(botId, old.id);
    await expect(replace).resolves.toEqual({ kind: "replaced" });
    const fresh = boxes.at(-1)!;
    await expect(swap).resolves.toEqual({ ok: true, previous: fresh.id });
    expect(old.name).toBe(name);
    // Named as a take-back's computer is, with the time; the take-back's own is half a minute later.
    expect(current!.name).toBe(await setAsideName(botId, started, { time: true }));
    expect(fresh.name).toBe(await setAsideName(botId, started + 30_000, { time: true }));
    expect([...aside].sort()).toEqual([current!.id, fresh.id].sort());
    expect(records()).toEqual(expect.arrayContaining([
      expect.objectContaining({ boxId: current!.id, wake: true, relayAside: true, setAside: expect.objectContaining({ name: current!.name, until: started + 7 * DAY }) }),
      expect.objectContaining({ boxId: fresh.id, manual: true, swapped: true, relayAside: true, setAside: expect.objectContaining({ name: fresh.name }) }),
    ]));
    expect(recovery.asideUntil(current!.id, current!.name)).toBe(started + 7 * DAY);
    // The one the person chose is asleep and does not wake either: it is left the bot's.
    await expect(recovery.neverWakes(botId, old.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "this bot's computer was already replaced for not waking in the last 6 hours" });
    expect(old.name).toBe(name);
  });

  it("taken back itself, keeps the replacement's count: it is not replaced again for not waking within six hours, and is no longer to be deleted", async () => {
    const { botId, name, current } = await setAsideFor({ current: "archived" });
    await expect(recovery.neverWakes(botId, current!.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    const fresh = boxes.at(-1)!;
    at += HOUR;
    await expect(recovery.takeBack(botId, current!.id)).resolves.toEqual({ ok: true, previous: fresh.id });
    expect(current!.name).toBe(name);
    const kept = records().find((entry) => entry.boxId === current!.id);
    expect(kept).toMatchObject({ wake: true, past: true, toldBot: true, toldPerson: true });
    expect(kept).not.toHaveProperty("setAside");
    expect(recovery.asideUntil(current!.id, current!.name)).toBeNull();
    await expect(recovery.neverWakes(botId, current!.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "this bot's computer was already replaced for not waking in the last 6 hours" });
    // The bot is told of the swap, not of a replacement it already heard of.
    expect((await boat.findBoat(cfg, botId))?.id).toBe(current!.id);
    expect(recovery.notice(current!.id)).toBe(words.cloudComputerSwappedNotice(keptUntil(at)));
  });

  it("is never deleted when the provider will not stop it, and is not tried again for half an hour", async () => {
    const { botId, name, current } = await setAsideFor({ current: "archived" });
    refuseStop.add(current!.id);
    await expect(recovery.neverWakes(botId, current!.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "it was not set aside (stop-refused)" });
    await expect(recovery.neverWakes(botId, current!.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: expect.stringMatching(/^the provider would not stop or rename it 0 minutes ago/) });
    expect(current!.name).toBe(name);
    expect(boxes).toHaveLength(2);
  });

  it("is named to the bot as holding a plan place only while it does: not once the relay freed it, nor after an Open the plan refused, but from an Open that woke it until it is asleep and freed again", async () => {
    const { botId, current } = await setAsideFor({ current: "archived" });
    await recovery.neverWakes(botId, current!.id, { why: WHY });
    const refusal = boat.boatRefusal(429, "boat create", { ok: false, code: "limit_reached", reason: "at_once", limit: 1, used: 1 }, true);
    const named = () => recovery.claimSentence("another-bot", refusal);
    expect(named()).toBeUndefined();
    const call = await asideRoutes({ id: botId, name: "Scout" }, current!, recovery);
    expect(await call("open")).toMatchObject({ status: 429 });
    expect(named()).toBeUndefined();
    planLimit = 2;
    expect(await call("open")).toMatchObject({ status: 200 });
    expect(named()).toMatch(/one of them by an old computer MausBot set aside, with their files, until \d{4}-\d{2}-\d{2}/);
    // Known after a restart too.
    recovery.close();
    recovery = makeRecovery();
    expect(named()).toBeDefined();
    at += 61 * 60_000;
    await recovery.sleepOpened();
    expect(aside.has(current!.id)).toBe(true);
    expect(named()).toBeUndefined();
  });

  it("is named to the bot as holding a plan place while the relay will not free it, until the hourly pass gets it freed", async () => {
    const { botId, current } = await setAsideFor({ current: "archived" });
    refuseAside.add(current!.id);
    await expect(recovery.neverWakes(botId, current!.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    const refusal = boat.boatRefusal(429, "boat create", { ok: false, code: "limit_reached", reason: "at_once", limit: 1, used: 1 }, true);
    expect(recovery.claimSentence("another-bot", refusal)).toBeDefined();
    refuseAside.clear();
    await recovery.asideAgain();
    expect(aside.has(current!.id)).toBe(true);
    expect(recovery.claimSentence("another-bot", refusal)).toBeUndefined();
  });

  it("waits in the bot's lane for the sweep, which then deletes only the set-aside computer whose time is up, never the one being set aside", async () => {
    sweepDeletes = true;
    const { botId, old, current } = await setAsideFor({ daysAgo: 8, current: "archived" });
    restartWith([{ owner: botId, boxId: old.id, at: at - 8 * DAY, toldBot: true, toldPerson: true, setAside: { name: old.name, until: at - DAY } }]);
    const started = at;
    let release!: (value?: unknown) => void;
    provisionGate = new Promise((resolve) => { release = resolve; });
    const replace = recovery.neverWakes(botId, current!.id, { why: WHY });
    await waitFor(() => requests.some((request) => request.method === "POST" && request.path === `/boxes/${current!.id}/set-aside`));
    const sweeping = recovery.sweep();
    // Asked for after the sweep: a sweep that did not wait has read the one whose time is up before this answers.
    await boat.inspectBoatIdentity(cfg, current!.id);
    expect(requests.filter((request) => request.path.startsWith(`/boxes/${old.id}`))).toEqual([]);
    release();
    await expect(replace).resolves.toEqual({ kind: "replaced" });
    await sweeping;
    expect(deletes().map((request) => request.path)).toEqual([`/boxes/${old.id}`]);
    expect(boxes.some((box) => box.id === current!.id)).toBe(true);
    expect(recovery.asideUntil(current!.id, current!.name)).toBe(started + 7 * DAY);
    // Past its seven days, one the person opened within the day is still kept, as any set-aside computer is.
    at = started + 7 * DAY + HOUR;
    recovery.opened(botId, current!.id);
    await recovery.sweep();
    expect(deletes()).toHaveLength(1);
  });

  it("after a restart between its rename and the new computer: listed with its date, caught up at the relay, never swept early, and taken back", async () => {
    const { botId, name, current, owners } = await setAsideFor({ current: "archived" });
    // The server is gone before the new computer is made.
    provisionGate = new Promise(() => {});
    void recovery.neverWakes(botId, current!.id, { why: WHY }).catch(() => undefined);
    await waitFor(() => requests.some((request) => request.method === "POST" && request.path === `/boxes/${current!.id}/set-aside`));
    restartWith(records());
    const setAt = at;
    expect(current!.name).toBe(await setAsideName(botId, at, { time: true }));
    expect(recovery.asideUntil(current!.id, current!.name)).toBe(at + 7 * DAY);
    const listed = await boat.listManagedBoats(cfg, owners);
    expect(listed.instances.find((instance) => instance.boxId === current!.id)).toMatchObject({ ownerBotId: null, asideFor: { botId } });
    // A relay that did not hear it hears it on the hourly pass.
    aside.delete(current!.id);
    await recovery.asideAgain();
    expect(aside.has(current!.id)).toBe(true);
    await recovery.sweep();
    expect(deletes()).toEqual([]);
    // The bot's next computer is made on its next use; on its first call there, the person hears the old one is kept, with
    // its date, never that its files are gone, and the bot hears the same.
    expect(toldLines).toEqual([]);
    const next = { id: newId(), name, state: "ready" };
    boxes.push(next);
    expect((await boat.findBoat(cfg, botId))?.id).toBe(next.id);
    expect(recovery.notice(next.id)).toBe(words.cloudComputerSetAsideNotice(keptUntil(setAt)));
    expect(toldLines).toEqual([[botId, "setAside", { date: keptUntil(setAt) }]]);
    await expect(recovery.takeBack(botId, current!.id)).resolves.toEqual({ ok: true, previous: next.id });
    expect(current!.name).toBe(name);
  });

  it("after a restart once its record is written but before its rename: still the bot's, with no date, never set aside at the relay or deleted", async () => {
    sweepDeletes = true;
    const { botId, name, current } = await setAsideFor({ current: "archived" });
    holdRename.add(current!.id);
    void recovery.neverWakes(botId, current!.id, { why: WHY }).catch(() => undefined);
    await waitFor(() => heldRenames.length > 0);
    const written = records();
    expect(written).toEqual([expect.objectContaining({ boxId: current!.id, wake: true, relayAside: true, setAside: expect.objectContaining({ until: at + 7 * DAY }) })]);
    restartWith(written);
    expect(current!.name).toBe(name);
    expect(recovery.asideUntil(current!.id, current!.name)).toBeNull();
    await recovery.asideAgain();
    expect(aside.has(current!.id)).toBe(false);
    at += 8 * DAY;
    await recovery.sweep();
    expect(deletes()).toEqual([]);
    expect((await boat.findBoat(cfg, botId))?.id).toBe(current!.id);
  });
});
