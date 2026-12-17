// A computer set aside from a bot, taken back by the person (Settings → Desktops & browser → Desktops): it gets the bot's
// name again and the bot's computer until then is stopped, renamed and set aside in its place, at the relay too, so the
// plan's computers at once stay right. Every step that fails is undone; nothing is ever deleted. A loopback stand-in plays
// the Cloud's relay, with its set-aside rules (BOAT_ASIDE: a set-aside computer that is stopped holds no place, and its wake
// is checked against the plan's limit first) or, as an older relay, without the route. No network, no real computer.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
        box.name = body.name;
        return send(res, 200, { ok: true, box });
      }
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
let recovery: import("./boat-recovery.ts").BoatRecovery;
let dir: string;
let file: string;
let logs: string[];
let forgotten: string[];
let at = Date.UTC(2026, 11, 18, 12);

beforeEach(async () => {
  boxes = []; requests = []; aside = new Set(); planLimit = 1; oldRelay = false; refuseRename = new Set(); refuseAside = new Set(); slowStop = 0; stopReads = new Map();
  logs = []; forgotten = [];
  dir = mkdtempSync(join(tmpdir(), "omb-take-back-"));
  file = join(dir, "boat-replacements.json");
  vi.resetModules();
  boat = await import("./boat.ts");
  setAsideName = (await import("./boat-set-aside.ts")).setAsideBoatName;
  const { createBoatRecovery } = await import("./boat-recovery.ts");
  recovery = createBoatRecovery({ cfg: () => cfg, tell: () => {}, log: (line) => logs.push(line), file, now: () => at, forgetWakes: (boxId) => forgotten.push(boxId) });
});
afterEach(() => {
  recovery.close();
  rmSync(dir, { recursive: true, force: true });
  // Nothing here ever deletes a computer.
  expect(requests.filter((request) => request.method === "DELETE" && !request.path.endsWith("/set-aside"))).toEqual([]);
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
    const swappedName = await setAsideName(botId, at);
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
    expect(records).toEqual([expect.objectContaining({ owner: botId, boxId: current!.id, manual: true, toldBot: true, toldPerson: true, relayAside: true, setAside: { name: swappedName, until: at + 7 * DAY } })]);
    expect(forgotten.sort()).toEqual([old.id, current!.id].sort());
    expect(recovery.notice(old.id)).toBeNull();
  });

  it("is taken back the same day it was set aside, when both carry the same set-aside name for a moment", async () => {
    const { botId, name, old, current } = await setAsideFor({ daysAgo: 0 });
    expect(old.name).toBe(await setAsideName(botId, at));
    await recovery.takeBack(botId, old.id);
    expect(old.name).toBe(name);
    expect(current!.name).toBe(await setAsideName(botId, at));
    expect((await boat.findBoat(cfg, botId))?.id).toBe(old.id);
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
    expect(current!.name).toMatch(/-set-aside-2026-12-18$/);
  });

  it("undoes the swap when the relay will not free the bot's computer's place: on a full plan the one taken back could not wake", async () => {
    const { botId, old, current } = await setAsideFor();
    const before = { old: old.name, current: current!.name };
    refuseAside.add(current!.id);
    await expect(recovery.takeBack(botId, old.id)).rejects.toMatchObject({ status: 503,
      message: "The cloud desktops could not be swapped. The bot's cloud desktop was stopped and stays its own, with its files; it wakes again on its next use. Try again in a minute." });
    expect({ old: old.name, current: current!.name }).toEqual(before);
    expect([...aside]).toEqual([old.id]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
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
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
  });

  it("keeps both, set aside and listed, when neither can be given the bot's name: the next take-back only renames", async () => {
    const { botId, name, old, current } = await setAsideFor();
    refuseRename.add(old.id).add(current!.id);
    await expect(recovery.takeBack(botId, old.id)).rejects.toMatchObject({ status: 503, message: "The cloud desktops could not be swapped, and both are now set aside with their files. Try again in a minute." });
    expect([old.name, current!.name].every((each) => each.includes("-set-aside-"))).toBe(true);
    expect(aside).toEqual(new Set([old.id, current!.id]));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([expect.objectContaining({ boxId: current!.id, setAside: expect.objectContaining({ name: current!.name }) })]);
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
});
