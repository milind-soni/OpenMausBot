import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { awayNotice, deviceWord, lentComputersLine, LentComputers } from "./lent-computers.ts";
import { SharedComputers, sharedComputerRegistration } from "./shared-computers.ts";

const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const file = () => { const dir = mkdtempSync(join(tmpdir(), "omb-lent-")); dirs.push(dir); return join(dir, "lent-computers.json"); };
const secret = "a".repeat(64);
const lend = (extra: Record<string, unknown> = {}) => ({ id: randomUUID(), name: "ASH-PC", environmentId: randomUUID(),
  folders: [{ id: randomUUID(), name: "Plans", write: false }], terminal: false, computer: true, ...extra });

describe("what a server remembers about computers lent to it", () => {
  it("knows a computer by name across new grants, keeps when it was last online and used, and survives a restart", () => {
    let now = Date.UTC(2026, 9, 7, 14, 2);
    const path = file();
    const lent = new LentComputers(path, () => now);
    const first = randomUUID();
    lent.connected("cloud-home", { id: first, name: "ASH-PC", platform: "win32", folders: 1, terminal: false, screen: true });
    now += 30_000;
    lent.seen("cloud-home", first);
    // Within a minute: kept in memory, not yet written.
    expect(JSON.parse(readFileSync(path, "utf8")).computers[0].lastSeenAt).toBe(Date.UTC(2026, 9, 7, 14, 2));
    now += 60_000;
    lent.used("cloud-home", first);
    const again = randomUUID();
    now += 60_000;
    lent.connected("cloud-home", { id: again, name: "ASH-PC", folders: 0, terminal: false, screen: true });
    const reread = new LentComputers(path, () => now);
    expect(reread.list("cloud-home")).toEqual([{ id: again, person: "cloud-home", name: "ASH-PC", platform: "win32", folders: 0, terminal: false, screen: true, internet: false, chrome: false,
      lastSeenAt: now, lastUsedAt: Date.UTC(2026, 9, 7, 14, 2) + 90_000, stoppedAt: null }]);
    expect(reread.list("someone-else")).toEqual([]);
    expect(reread.list(null)).toEqual([]);
    reread.stopped("cloud-home", again);
    expect(new LentComputers(path).list("cloud-home")[0]!.stoppedAt).toBe(now);
    expect(readFileSync(path, "utf8")).not.toMatch(/Plans|secret/u);
  });

  it("lists every computer's status for this turn's prompt, by name, and only when it knows them", () => {
    const at = Date.UTC(2026, 9, 7, 14, 2);
    expect(lentComputersLine([])).toBe("");
    expect(lentComputersLine([{ name: "ASH-PC", platform: "win32" }])).toBe("");
    expect(lentComputersLine([
      { name: "ASH-MBP", platform: "darwin", online: true, lent: true, lastSeenAt: at },
      { name: "evil\u202eNAME\nnext", platform: "win32", online: false, lent: true, lastSeenAt: at },
      { name: "OLD-BOX", platform: null, online: false, lent: false, lastSeenAt: at },
    ])).toBe(" Their computers right now: ASH-MBP (Mac): online; evil NAME next (PC): offline since 2026-10-07 14:02 UTC; OLD-BOX (computer): no longer lent.");
  });

  it("says PC on Windows, Mac only on a Mac, and computer otherwise", () => {
    expect([deviceWord("win32"), deviceWord("darwin"), deviceWord("linux"), deviceWord(null)]).toEqual(["PC", "Mac", "computer", "computer"]);
    const at = Date.UTC(2026, 9, 7, 14, 2);
    const record = { id: randomUUID(), person: "cloud-home", name: "ASH-PC", platform: "win32" as const, folders: 1, terminal: false, screen: true, lastSeenAt: at, lastUsedAt: null, stoppedAt: null };
    expect(awayNotice([record], new Set())).toEqual({
      offline: [{ name: "ASH-PC", device: "PC", lastOnline: "2026-10-07 14:02 UTC", lent: true }],
      say: "Their PC ASH-PC is shared with the Cloud but offline (last online 2026-10-07 14:02 UTC): OpenMausBot on it is closed, or the PC is asleep or off. Ask them to open OpenMausBot on that PC; it reconnects by itself.",
    });
    expect(awayNotice([{ ...record, stoppedAt: at }], new Set()).say).toBe("Their PC ASH-PC no longer shares itself with the Cloud: OpenMausBot on it is paused, or signed out of MausBot Cloud. Ask them to choose Resume from OpenMausBot's icon in the taskbar on that PC, or sign in there again.");
    expect(awayNotice([{ ...record, platform: "darwin", stoppedAt: at }], new Set()).say).toContain("choose Resume from OpenMausBot's icon in the menu bar on that Mac");
    expect(awayNotice([{ ...record, platform: "darwin" }], new Set()).say).toMatch(/^Their Mac ASH-PC is shared with the Cloud/u);
    expect(awayNotice([record], new Set([record.id]))).toEqual({});
    // One of two away: the bot is told about it, without the sentence meant for a person with nothing online.
    const other = { ...record, id: randomUUID(), name: "ASH-MBP", platform: "darwin" as const };
    expect(awayNotice([record, other], new Set([other.id]))).toEqual({ offline: [{ name: "ASH-PC", device: "PC", lastOnline: "2026-10-07 14:02 UTC", lent: true }] });
    for (const sentence of [awayNotice([record], new Set()).say!, awayNotice([{ ...record, stoppedAt: at }], new Set()).say!]) expect(sentence).not.toMatch(/this Mac|OMB Cloud|OpenMausBot Cloud/u);
  });

  it("stops only the records the ended session lent, and forgets a removed computer, across a restart", () => {
    let now = Date.UTC(2026, 11, 14, 8, 45);
    const path = file();
    const lent = new LentComputers(path, () => now);
    const [laptop, desk, older] = [randomUUID(), randomUUID(), randomUUID()];
    lent.connected("p_ada", { id: laptop, name: "ADA-LAPTOP", platform: "linux", folders: 1, terminal: false, screen: true, session: "s-laptop" });
    lent.connected("p_ada", { id: desk, name: "ADA-DESK", platform: "win32", folders: 0, terminal: true, screen: false, session: "s-desk" });
    // Written by a server from before sessions were recorded: no session ending can stop it.
    lent.connected("p_ada", { id: older, name: "ADA-OLD", platform: "darwin", folders: 0, terminal: false, screen: true });
    now += 60_000;
    expect(lent.stopEnded((session) => session === "s-laptop")).toBe(true);
    expect(lent.stopEnded((session) => session === "s-laptop")).toBe(false);
    expect(lent.stopEnded((session) => session === "s-unknown")).toBe(false);
    const reread = new LentComputers(path, () => now);
    expect(Object.fromEntries(reread.list("p_ada").map((record) => [record.name, record.stoppedAt]))).toEqual({ "ADA-LAPTOP": now, "ADA-DESK": null, "ADA-OLD": null });
    // The same desktop lending again with a new session lends again.
    reread.connected("p_ada", { id: laptop, name: "ADA-LAPTOP", platform: "linux", folders: 1, terminal: false, screen: true, session: "s-again" });
    expect(reread.list("p_ada").find((record) => record.id === laptop)).toMatchObject({ stoppedAt: null, session: "s-again" });
    // Another live session still serving it keeps it lent, under that session.
    expect(reread.stopEnded((session) => session === "s-again", (person, id) => (person === "p_ada" && id === laptop ? "s-window" : undefined))).toBe(true);
    expect(reread.list("p_ada").find((record) => record.id === laptop)).toMatchObject({ stoppedAt: null, session: "s-window" });
    expect(reread.forget("p_bob", desk)).toBe("unknown");
    expect(reread.forget("p_ada", desk)).toBe("forgotten");
    expect(reread.forget("p_ada", desk)).toBe("unknown");
    expect(new LentComputers(path).list("p_ada").map((record) => record.name).sort()).toEqual(["ADA-LAPTOP", "ADA-OLD"]);
  });

  it("keeps a removed computer when its removal can't be saved, so the person can try again", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-lent-unsaved-")); dirs.push(dir);
    const lent = new LentComputers(join(dir, "missing", "lent-computers.json"));
    const id = randomUUID();
    lent.connected("p_ada", { id, name: "ADA-LAPTOP", folders: 0, terminal: false, screen: true, session: "s1" });
    expect(lent.forget("p_ada", id)).toBe("failed");
    expect(lent.list("p_ada").map((record) => record.id)).toEqual([id]);
  });
});

describe("a Cloud that just woke waits for the computers lent to it", () => {
  const owner = { session: "s1", person: "cloud-home" };
  const woken = (lent = new LentComputers(file())) => {
    const broker = new SharedComputers(() => true, lent);
    return { broker, lent };
  };

  it("a computer it hasn't heard from since it slept: the call waits for it, past the 60 s that used to fail it", async () => {
    vi.useFakeTimers();
    const { broker } = woken();
    const computer = lend();
    broker.register(computer, owner, secret);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const woke = Date.now() - 5_000;
    broker.wokeAt = () => woke;
    const waiting = broker.request({ computer_id: computer.id, action: "computer_tools" }, owner.person, () => true);
    await vi.advanceTimersByTimeAsync(40_000);
    broker.register(computer, owner, secret);
    await vi.advanceTimersByTimeAsync(250);
    const job = await broker.poll(computer.id, owner.session, secret);
    broker.complete(computer.id, owner.session, secret, job!.id, "back");
    await expect(waiting).resolves.toBe("back");
    broker.close();
  });

  it("a computer known only from before a real boot is waited for too, and named once the wait ends", async () => {
    vi.useFakeTimers();
    const lent = new LentComputers(file());
    const computer = lend({ name: "HOME-PC", platform: "win32" });
    lent.connected("cloud-home", { id: computer.id, name: "HOME-PC", platform: "win32", folders: 1, terminal: false, screen: true });
    const broker = new SharedComputers(() => true, lent);
    const woke = Date.now();
    broker.wokeAt = () => woke;
    let settled = false;
    const waiting = broker.request({ computer_id: computer.id, action: "computer_tools" }, "cloud-home", () => true).catch(error => { settled = true; throw error; });
    await vi.advanceTimersByTimeAsync(80_000);
    expect(settled).toBe(false);
    const named = expect(waiting).rejects.toThrow(/HOME-PC is offline/);
    await vi.advanceTimersByTimeAsync(11_000);
    await named;
    broker.close();
  });

  it("not after the wait, not for one that stopped lending, and not for a stopped turn", async () => {
    vi.useFakeTimers();
    const lent = new LentComputers(file());
    const computer = lend();
    lent.connected("cloud-home", { id: computer.id, name: "ASH-PC", folders: 1, terminal: false, screen: true });
    const broker = new SharedComputers(() => true, lent);
    const longAgo = Date.now() - 91_000;
    broker.wokeAt = () => longAgo;
    await expect(broker.request({ computer_id: computer.id, action: "computer_tools" }, "cloud-home", () => true)).rejects.toThrow(/offline/);
    const justNow = Date.now();
    broker.wokeAt = () => justNow;
    lent.stopped("cloud-home", computer.id);
    await expect(broker.request({ computer_id: computer.id, action: "computer_tools" }, "cloud-home", () => true)).rejects.toThrow(/no longer lent/);
    broker.close();
    const other = new LentComputers(file());
    other.connected("cloud-home", { id: computer.id, name: "ASH-PC", folders: 1, terminal: false, screen: true });
    const away = new SharedComputers(() => true, other);
    away.wokeAt = () => justNow;
    let live = true;
    const stopped = expect(away.request({ computer_id: computer.id, action: "computer_tools" }, "cloud-home", () => live)).rejects.toThrow(/offline/);
    live = false;
    await vi.advanceTimersByTimeAsync(500);
    await stopped;
    away.close();
  });

  it("a bot's look at its computers holds until one of them is back, or the wait ends; nothing lent means no wait", async () => {
    vi.useFakeTimers();
    const lent = new LentComputers(file());
    const computer = lend();
    lent.connected("cloud-home", { id: computer.id, name: "ASH-PC", folders: 1, terminal: false, screen: true });
    const broker = new SharedComputers(() => true, lent);
    const woke = Date.now();
    broker.wokeAt = () => woke;
    let done = false;
    const settled = broker.settledAfterWake("cloud-home", () => true).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(done).toBe(false);
    broker.register(computer, owner, secret);
    await vi.advanceTimersByTimeAsync(500);
    await settled;
    expect(broker.list("cloud-home")).toHaveLength(1);
    broker.close();

    const none = new SharedComputers(() => true, new LentComputers(file()));
    none.wokeAt = () => woke;
    await none.settledAfterWake("cloud-home", () => true);
    none.close();
    const off = new SharedComputers(() => true, new LentComputers(file()));
    await off.settledAfterWake("cloud-home", () => true);
    off.close();
  });
});

describe("the shared-computer registry with that memory", () => {
  it("takes a platform from a new desktop, still takes an old desktop's registration, and gives bots the device word", () => {
    const pc = lend({ platform: "win32" });
    expect(sharedComputerRegistration.safeParse(pc).success).toBe(true);
    expect(sharedComputerRegistration.safeParse(lend()).success).toBe(true);
    expect(sharedComputerRegistration.safeParse(lend({ platform: "freebsd" })).success).toBe(false);
    const broker = new SharedComputers(() => true, new LentComputers(file()));
    broker.register(pc, { session: "s1", person: "cloud-home" }, secret);
    expect(broker.list("cloud-home")).toEqual([{ ...pc, platform: undefined, device: "PC" }].map(({ platform: _p, ...rest }) => rest));
    broker.close();
  });

  it("tells a bot a lent PC is offline by name and since when, and that a stopped one is no longer lent", async () => {
    // A request first waits up to 15 s for a computer seen this recently to reconnect: run that wait on fake time.
    vi.useFakeTimers();
    let live = true;
    const path = file();
    const broker = new SharedComputers(() => live, new LentComputers(path));
    const pc = lend({ platform: "win32" });
    broker.register(pc, { session: "s1", person: "cloud-home" }, secret);
    expect(broker.away("cloud-home")).toEqual({});
    expect(broker.known("cloud-home")).toEqual([expect.objectContaining({ id: pc.id, name: "ASH-PC", platform: "win32", online: true, lent: true, scopes: { folders: 1, terminal: false, screen: true, internet: false, chrome: false } })]);
    live = false;
    expect(broker.away("cloud-home").say).toMatch(/^Their PC ASH-PC is shared with the Cloud but offline \(last online \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/u);
    const offline = expect(broker.request({ computer_id: pc.id, action: "computer_tools" }, "cloud-home", () => true))
      .rejects.toThrow("ASH-PC is offline: OpenMausBot on that PC is closed, or the PC is asleep or off. Ask them to open it; it reconnects by itself.");
    await vi.advanceTimersByTimeAsync(15_250);
    await offline;
    // A restarted server has no registrations, and still knows.
    const restarted = new SharedComputers(() => false, new LentComputers(path));
    expect(restarted.known("cloud-home")).toEqual([expect.objectContaining({ name: "ASH-PC", online: false, lent: true })]);
    expect(restarted.away("cloud-home").offline).toEqual([expect.objectContaining({ name: "ASH-PC", device: "PC", lent: true })]);
    live = true;
    broker.disconnect(pc.id, "s1", secret);
    expect(broker.known("cloud-home")).toEqual([expect.objectContaining({ lent: false, online: false })]);
    expect(broker.away("cloud-home").say).toMatch(/^Their PC ASH-PC no longer shares itself with the Cloud/u);
    expect(broker.away(null)).toEqual({});
    broker.close();
  });

  it("remembers a computer that lends its internet connection, even an old record without it, and says when the bots browse from My Cloud's own connection", () => {
    const path = file();
    const at = Date.UTC(2026, 9, 7, 14, 2);
    // A record from before the internet connection could be lent.
    writeFileSync(path, JSON.stringify({ version: 1, computers: [{ id: randomUUID(), person: "cloud-home", name: "OLD-PC", platform: "win32", folders: 1, terminal: false, screen: false, lastSeenAt: at, lastUsedAt: null, stoppedAt: null }] }));
    expect(new LentComputers(path).list("cloud-home")).toHaveLength(1);
    let live = true;
    const broker = new SharedComputers(() => live, new LentComputers(path));
    expect(broker.internetAway("cloud-home"), "no computer lends its connection: nothing to say").toBeNull();
    const mac = lend({ name: "Ash's MacBook", platform: "darwin", internet: true });
    expect(sharedComputerRegistration.safeParse(mac).success).toBe(true);
    broker.register(mac, { session: "s1", person: "cloud-home" }, secret);
    expect(broker.known("cloud-home")[0]).toEqual(expect.objectContaining({ name: "Ash's MacBook", online: true, scopes: { folders: 1, terminal: false, screen: true, internet: true, chrome: false } }));
    expect(broker.status("cloud-home")[0]!.scopes.internet).toBe(true);
    expect(broker.internetAway("cloud-home"), "online: the browsing goes through it").toBeNull();
    live = false;
    expect(broker.internetAway("cloud-home")).toEqual({ away: "Mac" });
    expect(new LentComputers(path).list("cloud-home")[0]).toEqual(expect.objectContaining({ name: "Ash's MacBook", internet: true }));
    live = true;
    broker.disconnect(mac.id, "s1", secret);
    expect(broker.internetAway("cloud-home"), "turned off there: no longer lent, so nothing to say").toBeNull();
    broker.close();
  });

  it("remembers whether a computer lends its Chrome", () => {
    const path = file();
    const lent = new LentComputers(path);
    lent.connected("cloud-home", { id: randomUUID(), name: "ASH-PC", platform: "win32", folders: 0, terminal: false, screen: false, chrome: true });
    expect(new LentComputers(path).list("cloud-home")[0]!.chrome).toBe(true);
  });

  it("keeps a paused computer lent: it reads as offline, never as turned off, and an older desktop's disconnect still stops it", () => {
    const broker = new SharedComputers(() => true, new LentComputers(file()));
    const pc = lend({ platform: "win32" });
    broker.register(pc, { session: "s1", person: "cloud-home" }, secret);
    broker.disconnect(pc.id, "s1", secret, true);
    expect(broker.known("cloud-home")).toEqual([expect.objectContaining({ lent: true, online: false })]);
    expect(broker.away("cloud-home").say).toMatch(/^Their PC ASH-PC is shared with the Cloud but offline/u);
    broker.register(pc, { session: "s1", person: "cloud-home" }, secret);
    broker.disconnect(pc.id, "s1", secret);
    expect(broker.known("cloud-home")).toEqual([expect.objectContaining({ lent: false })]);
    broker.close();
  });
});

describe("environment-aware identity across multiple computers", () => {
  it("keeps two distinct computers with the same name separate when their environment IDs differ, and preserves history when a computer is renamed", () => {
    let now = Date.UTC(2026, 9, 7, 14, 2);
    const path = file();
    const lent = new LentComputers(path, () => now);
    const envA = randomUUID();
    const envB = randomUUID();
    const idA = randomUUID();
    const idB = randomUUID();
    lent.connected("cloud-home", { id: idA, name: "MacBook Pro", platform: "darwin", folders: 1, terminal: true, screen: true, environments: [envA] });
    now += 10_000;
    lent.used("cloud-home", idA);
    now += 10_000;
    lent.connected("cloud-home", { id: idB, name: "MacBook Pro", platform: "darwin", folders: 0, terminal: false, screen: false, environments: [envB] });
    expect(lent.list("cloud-home").map((c) => [c.id, c.name, c.environments])).toEqual([
      [idB, "MacBook Pro", [envB]],
      [idA, "MacBook Pro", [envA]],
    ]);
    // Renaming machine A with a new grant ID still matches via envA and keeps lastUsedAt.
    const idA2 = randomUUID();
    now += 10_000;
    lent.connected("cloud-home", { id: idA2, name: "Work MacBook", platform: "darwin", folders: 2, terminal: true, screen: true, environments: [envA] });
    const list = lent.list("cloud-home");
    expect(list).toHaveLength(2);
    const renamed = list.find((c) => c.id === idA2);
    expect(renamed?.name).toBe("Work MacBook");
    expect(renamed?.lastUsedAt).toBe(Date.UTC(2026, 9, 7, 14, 2) + 10_000);
  });
});
