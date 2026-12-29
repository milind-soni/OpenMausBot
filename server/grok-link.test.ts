import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GROK_EXPORT_FORMAT } from "../shared/grok-import.ts";
import { GROK_LINK_PATH_PREFIX, GROK_LINK_SECRET_HEADER, linkKey, type LinkSecret } from "../shared/grok-link.ts";
import { cleanupGrokInboxDir, createGrokMove, GROK_CONNECTOR_ENDED_FILE, GROK_CONNECTOR_INBOX_DIR, grokLinkBrokerUrl, type GrokMoveHost, type LinkSocketEvents } from "./grok-link.ts";
import { moveManifest } from "./grok-move-mcp.ts";

const BASE = "https://broker.test";
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** setImmediate stays real: the address key is hashed off the timer queue, and a test waits for it with `dialled`. */
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

interface Dialled { url: string; headers: Record<string, string>; events: LinkSocketEvents; sent: string[]; closed: boolean }

/** The service's end of the socket, driven by hand: each dial is recorded and opens when the test says so. */
function harness(options: { host?: GrokMoveHost; keyFile?: string | null; base?: string; hold?: (start: () => void, stop: () => void) => void; cleanupInbox?: (dir: string) => Promise<void> } = {}) {
  const keyFile = options.keyFile === null ? undefined : options.keyFile ?? join(dirs[dirs.push(mkdtempSync(join(tmpdir(), "omb-grok-link-"))) - 1]!, "grok-connector-key");
  const dials: Dialled[] = [];
  const deleted: Array<{ url: string; secret: string | null }> = [];
  const make = (overrides: { cleanupInbox?: (dir: string) => Promise<void> } = {}) => createGrokMove({
    ...(keyFile ? { keyFile } : {}),
    host: options.host,
    ...(options.hold ? { hold: options.hold } : {}),
    ...((overrides.cleanupInbox ?? options.cleanupInbox) ? { cleanupInbox: overrides.cleanupInbox ?? options.cleanupInbox } : {}),
    now: () => 7,
    brokerUrl: () => options.base ?? BASE,
    dial: (url, headers, events) => {
      const dialled: Dialled = { url, headers, events, sent: [], closed: false };
      dials.push(dialled);
      return { send: (text) => { dialled.sent.push(text); }, close: () => { dialled.closed = true; } };
    },
    fetch: (async (url: string, init: RequestInit) => {
      deleted.push({ url, secret: new Headers(init.headers).get(GROK_LINK_SECRET_HEADER) });
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });
  const move = make();
  /** Turns the connector on with the service answering the first dial. */
  const dialled = async (count: number) => { while (dials.length < count) await new Promise((soon) => setImmediate(soon)); };
  const on = async () => {
    const connecting = move.connect();
    await dialled(1);
    dials[0]!.events.open();
    return connecting;
  };
  const frames = (dialled: Dialled) => dialled.sent.filter((text) => text.startsWith("{")).map((text) => JSON.parse(text) as { t: string; id?: string; status?: number; body?: { id: number; result: { content: Array<{ text: string }>; isError?: true } } });
  const call = (dialled: Dialled, id: string, name: string, args: unknown = {}) =>
    dialled.events.text(JSON.stringify({ t: "call", id, message: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } }));
  const answered = (dialled: Dialled, id: string) => frames(dialled).find((frame) => frame.t === "answer" && frame.id === id);
  return { move, make, keyFile, dials, dialled, deleted, on, frames, call, answered };
}

const SECRET = "s".repeat(43) as LinkSecret;

describe("the MCP link on My Cloud", () => {
  it("takes over a moved computer's link at the same address, and keeps it", async () => {
    const { move, keyFile, dials, dialled } = harness();
    const adopting = move.adopt(SECRET);
    await dialled(1);
    dials[0]!.events.open();
    const { outcome, connector } = await adopting;
    expect(outcome).toBe("adopted");
    expect(dials[0]!.headers[GROK_LINK_SECRET_HEADER]).toBe(SECRET);
    expect(connector.link).toEqual({ url: `${BASE}${GROK_LINK_PATH_PREFIX}${await linkKey(SECRET)}`, reach: "connected" });
    expect(readFileSync(keyFile!, "utf8").trim()).toBe(SECRET);
    expect((await move.adopt(SECRET)).outcome, "handed over again: the same link, still adopted").toBe("adopted");
    expect(dials).toHaveLength(1);
  });

  it("keeps a link made here when another is handed over, and says so", async () => {
    const { move, keyFile, dials, on } = harness();
    const own = (await on()).link!.url;
    const after = await move.adopt(SECRET);
    expect(after.outcome).toBe("kept");
    expect(after.connector.link!.url).toBe(own);
    expect(dials).toHaveLength(1);
    expect(readFileSync(keyFile!, "utf8").trim()).not.toBe(SECRET);
  });

  it("never takes back a link turned off here, handed over again or kept by a restored copy", async () => {
    const { move, keyFile, dials, dialled, deleted, make } = harness();
    const adopting = move.adopt(SECRET);
    await dialled(1);
    dials[0]!.events.open();
    const url = (await adopting).connector.link!.url;
    await move.end();
    expect(deleted).toEqual([{ url: `${BASE}/v1/grok-link`, secret: SECRET }]);
    expect(readFileSync(join(keyFile!, "..", GROK_CONNECTOR_ENDED_FILE), "utf8")).not.toContain(SECRET);
    expect((await move.adopt(SECRET)).outcome).toBe("ended");
    expect(await move.release(url), "the computer it came from hears it was turned off").toBe("ended");
    expect(dials).toHaveLength(1);
    const making = move.connect();
    await dialled(2);
    dials[1]!.events.open();
    await making;
    expect((await move.adopt(SECRET)).outcome, "a new link made here since: still ended, so the computer forgets the old one").toBe("ended");
    expect(readFileSync(keyFile!, "utf8").trim(), "the new link's own secret").not.toBe(SECRET);
    await move.end();
    writeFileSync(keyFile!, `${SECRET}\n`);
    // Asked after the start's own turn with the kept secret, so it answers once that is over.
    expect(await make().release(`${BASE}${GROK_LINK_PATH_PREFIX}other`)).toBe("none");
    expect(existsSync(keyFile!)).toBe(false);
    expect(dials, "a kept secret of an ended link never attaches").toHaveLength(2);
  });

  it("lets go of a handed-over link for the computer its bots went home to, without ending its address", async () => {
    const { move, keyFile, dials, dialled, deleted, make } = harness();
    const adopting = move.adopt(SECRET);
    await dialled(1);
    dials[0]!.events.open();
    const url = (await adopting).connector.link!.url;
    expect(await move.release(`${BASE}${GROK_LINK_PATH_PREFIX}other`)).toBe("none");
    expect(await move.release(`https://moved.test${GROK_LINK_PATH_PREFIX}${await linkKey(SECRET)}`), "named by its own part, whatever the base").toBe("released");
    const back = move.adopt(SECRET);
    await dialled(2);
    dials[1]!.events.open();
    await back;
    expect(await move.release(url)).toBe("released");
    expect(dials[1]!.closed).toBe(true);
    expect(move.look(0).link).toBeUndefined();
    expect(deleted).toEqual([]);
    expect(existsSync(keyFile!), "forgotten here, so a restart never takes it back").toBe(false);
    expect(await move.release(url)).toBe("none");
    writeFileSync(keyFile!, `${SECRET}\n`);
    expect(await move.release(url), "a secret kept here but not running is let go of too").toBe("released");
    expect(existsSync(keyFile!)).toBe(false);
    make();
    await new Promise((soon) => setImmediate(soon));
    expect(dials).toHaveLength(2);
    const later = move.adopt(SECRET);
    await dialled(3);
    dials[2]!.events.open();
    expect((await later).outcome, "a later move hands it over again").toBe("adopted");
  });

  it("answers unavailable where there is no service to hold the link", async () => {
    const { move, dials } = harness({ base: "" });
    expect((await move.adopt(SECRET)).outcome).toBe("unavailable");
    expect(dials).toHaveLength(0);
  });

  it("a frozen copy lets the link go quiet without ending it, and picks it up again when thawed", async () => {
    const lifecycle: { start?: () => void; stop?: () => void } = {};
    const dir = mkdtempSync(join(tmpdir(), "omb-grok-link-"));
    dirs.push(dir);
    const keyFile = join(dir, "grok-connector-key");
    writeFileSync(keyFile, `${SECRET}\n`);
    const { move, dials, dialled, deleted } = harness({ keyFile, hold: (start, stop) => { lifecycle.start = start; lifecycle.stop = stop; } });
    expect(dials).toHaveLength(0);
    lifecycle.start!();
    await dialled(1);
    lifecycle.stop!();
    await new Promise((soon) => setImmediate(soon));
    expect(dials[0]!.closed).toBe(true);
    expect(move.look(0).link).toBeUndefined();
    expect(deleted).toEqual([]);
    expect(readFileSync(keyFile, "utf8").trim()).toBe(SECRET);
    lifecycle.start!();
    await dialled(2);
    expect(dials[1]!.headers[GROK_LINK_SECRET_HEADER]).toBe(SECRET);
  });
});

describe("the Grok Bot link", () => {
  it("is off until asked for, then keeps a secret, shows the address made from it and tells the service what to say", async () => {
    const { move, keyFile, dials, on, frames } = harness();
    expect(move.look(0)).toEqual({ available: true, arrived: [], assets: [], handoffs: [] });
    expect(dials).toEqual([]);
    const made = await on();
    const secret = readFileSync(keyFile!, "utf8").trim() as LinkSecret;
    expect(secret).toMatch(/^[\w-]{43}$/);
    if (process.platform !== "win32") expect(statSync(keyFile!).mode & 0o777).toBe(0o600);
    expect(made).toEqual({ available: true, link: { url: `${BASE}/mcp/move/${await linkKey(secret)}`, reach: "connected" }, arrived: [], assets: [], handoffs: [] });
    expect(made.link!.url).not.toContain(secret);
    expect(dials[0]).toMatchObject({ url: "wss://broker.test/v1/grok-link", headers: { [GROK_LINK_SECRET_HEADER]: secret } });
    expect(frames(dials[0]!)).toEqual([{ t: "hello", manifest: JSON.parse(JSON.stringify(moveManifest())) }]);
    expect(await move.connect(), "asking again gives the link that is on").toEqual(made);
    expect(dials).toHaveLength(1);
  });

  it("comes back on by itself at the same address when the app starts again", async () => {
    const first = harness();
    const made = await first.on();
    const again = harness({ keyFile: first.keyFile });
    await again.dialled(1);
    expect(again.move.look(0).link).toEqual({ url: made.link!.url, reach: "connecting" });
    again.dials[0]!.events.open();
    expect(again.move.look(0).link).toEqual(made.link);
    expect(again.dials[0]!.headers).toEqual(first.dials[0]!.headers);
  });

  it("keeps what arrived when the app starts again, until it is imported, and numbers what comes after it", async () => {
    const first = harness();
    await first.on();
    first.call(first.dials[0]!, "c1", "send_export", { document: { format: GROK_EXPORT_FORMAT, version: 1, bots: [{ name: "Tango", memories: ["likes cheese"] }] } });
    first.call(first.dials[0]!, "c2", "send_page", { bot: "Tango", title: "Sales", page: "export default function Page() { return <p>12 sold</p>; }" });
    first.call(first.dials[0]!, "c3", "send_file", { bot: "Tango", path: "logo.png", base64: Buffer.from([0, 1, 2, 255]).toString("base64") });
    first.call(first.dials[0]!, "c4", "send_file", { bot: "Tango", path: "gone.txt", text: "dropped" });
    await vi.waitFor(() => expect(first.answered(first.dials[0]!, "c4")).toBeDefined());
    first.move.dropAssets([4]);

    const again = harness({ keyFile: first.keyFile });
    await again.dialled(1);
    const kept = again.move.look(0);
    expect(kept.arrived.map(({ seq, text }) => ({ seq, bots: JSON.parse(text).bots.map((bot: { name: string }) => bot.name) }))).toEqual([{ seq: 1, bots: ["Tango"] }]);
    expect(kept.assets.map(({ seq, kind, name }) => ({ seq, kind, name }))).toEqual([{ seq: 2, kind: "page", name: "Sales" }, { seq: 3, kind: "file", name: "logo.png" }]);
    expect(again.move.assetsFor("Tango").find((asset) => asset.kind === "file")).toMatchObject({ data: Buffer.from([0, 1, 2, 255]) });
    if (process.platform !== "win32") expect(statSync(join(first.keyFile!, "..", GROK_CONNECTOR_INBOX_DIR, "1.json")).mode & 0o777).toBe(0o600);

    again.dials[0]!.events.open();
    again.call(again.dials[0]!, "c5", "send_file", { bot: "Tango", path: "later.txt", text: "after the restart" });
    await vi.waitFor(() => expect(again.answered(again.dials[0]!, "c5")).toBeDefined());
    expect(again.move.look(0).assets.map((asset) => asset.seq), "numbered after what was kept").toEqual([2, 3, 4]);
    again.move.taken(1);
    again.move.dropAssets([2, 3, 4]);
    const third = harness({ keyFile: first.keyFile });
    await third.dialled(1);
    expect(third.move.look(0), "what was imported stays imported").toMatchObject({ arrived: [], assets: [] });
  });

  it("forgets what arrived when the link is turned off", async () => {
    const { move, keyFile, dials, on, call, answered, make } = harness();
    await on();
    call(dials[0]!, "c1", "send_file", { bot: "Tango", path: "a.txt", text: "words" });
    await vi.waitFor(() => expect(answered(dials[0]!, "c1")).toBeDefined());
    await move.end();
    expect(existsSync(join(keyFile!, "..", GROK_CONNECTOR_INBOX_DIR))).toBe(false);
    expect(make().look(0).assets).toEqual([]);
  });

  it("shows the app who a page or file is for and how large it is, never what is in it, and lets go of the ones imported", async () => {
    const { move, dials, on, call, answered } = harness();
    await on();
    call(dials[0]!, "c1", "send_export", { document: { format: GROK_EXPORT_FORMAT, version: 1, bots: [{ name: "Tango" }] } });
    await vi.waitFor(() => expect(answered(dials[0]!, "c1")).toBeDefined());
    call(dials[0]!, "c2", "send_page", { bot: "Tango", title: "Sales", page: "export default function Page() { return <p>12 sold</p>; }", source: "# 12 sold" });
    call(dials[0]!, "c3", "send_file", { bot: "tango", path: "notes/a.txt", text: "private words" });
    await vi.waitFor(() => expect(answered(dials[0]!, "c3")).toBeDefined());
    const held = move.look(Number.MAX_SAFE_INTEGER);
    expect(held.assets).toEqual([{ seq: 2, kind: "page", bot: "Tango", name: "Sales", bytes: 57 }, { seq: 3, kind: "file", bot: "tango", name: "notes/a.txt", bytes: 13 }]);
    expect(JSON.stringify(held)).not.toMatch(/12 sold|private words/);
    expect(move.assetsFor("TANGO").map((asset) => asset.seq)).toEqual([2, 3]);
    expect(move.assetsFor("Maus")).toEqual([]);
    move.dropAssets([2]);
    expect(move.taken(3).assets.map((asset) => asset.seq)).toEqual([3]);
  });

  it("answers each call with a receipt at once and then the tool's own answer", async () => {
    const { move, dials, on, frames, call, answered } = harness();
    await on();
    call(dials[0]!, "c1", "send_export", { document: { format: GROK_EXPORT_FORMAT, version: 1, bots: [{ name: "Tango", memories: ["likes cheese"] }] } });
    expect(frames(dials[0]!)[1]).toEqual({ t: "got", id: "c1" });
    await vi.waitFor(() => expect(answered(dials[0]!, "c1")).toBeDefined());
    expect(answered(dials[0]!, "c1")).toMatchObject({ status: 200, body: { id: 1, result: { content: [{ text: expect.stringContaining("Arrived in MausBot. Tango") }] } } });
    const looked = move.look(0);
    expect(JSON.parse(looked.arrived[0]!.text)).toMatchObject({ bots: [{ name: "Tango" }] });
    expect(move.taken(looked.arrived[0]!.seq).arrived).toEqual([]);
    dials[0]!.events.text(JSON.stringify({ t: "call", id: "n1", message: { jsonrpc: "2.0", method: "notifications/initialized" } }));
    await vi.waitFor(() => expect(answered(dials[0]!, "n1")).toEqual({ t: "answer", id: "n1", status: 202 }));
    dials[0]!.events.text("not a frame");
    dials[0]!.events.text(JSON.stringify({ t: "hello" }));
    expect(frames(dials[0]!).filter((frame) => frame.t === "got")).toHaveLength(2);
  });

  it("holds a task_status without keeping other calls waiting, and turns away a ninth call at once", async () => {
    const held: Array<() => void> = [];
    const host: GrokMoveHost = {
      bots: () => [{ name: "MausBot" }],
      recent: () => [],
      handOff: async () => ({ taskId: "task_1", bot: "MausBot", title: "From an outside agent: wait" }),
      status: (_taskId, waitMs) => (waitMs ? new Promise((done) => held.push(() => done({ title: "From an outside agent: wait", state: "done", on: ["MausBot"], result: "Finished." }))) : Promise.resolve(null)),
    };
    const { dials, on, call, answered } = harness({ host });
    await on();
    const [socket] = dials;
    call(socket!, "h", "hand_off_task", { task: "wait" });
    await vi.waitFor(() => expect(answered(socket!, "h")).toBeDefined());
    for (let index = 0; index < 8; index += 1) call(socket!, `s${index}`, "task_status", { task_id: "task_1", wait_seconds: 25 });
    await vi.waitFor(() => expect(held).toHaveLength(8));
    call(socket!, "ninth", "move_status");
    await vi.waitFor(() => expect(answered(socket!, "ninth")).toBeDefined());
    expect(answered(socket!, "ninth")!.body!.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("still working on earlier calls") }] });
    held.shift()!();
    await vi.waitFor(() => expect(answered(socket!, "s0")).toBeDefined());
    expect(answered(socket!, "s0")!.body!.result.content[0]!.text).toContain("Finished.");
    expect(answered(socket!, "s1"), "the others still wait").toBeUndefined();
    call(socket!, "quick", "move_status");
    await vi.waitFor(() => expect(answered(socket!, "quick")).toBeDefined());
    expect(answered(socket!, "quick")!.body!.result.content[0]!.text).toContain("Connected to MausBot.");
    for (const done of held.splice(0)) done();
  });

  it("keeps its address and reaches the service again when the socket drops, sooner at first and at most a minute apart", async () => {
    const { move, dials, on } = harness();
    const made = await on();
    fakeTimers();
    dials[0]!.events.closed(1006);
    expect(move.look(0).link).toEqual({ url: made.link!.url, reach: "connecting" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dials).toHaveLength(2);
    for (let failed = 2; failed < 10; failed += 1) {
      dials.at(-1)!.events.closed(1006);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(dials).toHaveLength(failed + 1);
    }
    dials.at(-1)!.events.open();
    expect(move.look(0).link).toEqual(made.link);
    dials[0]!.events.closed(1006);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(dials, "a socket already let go asks for nothing").toHaveLength(10);
  });

  it("takes a socket that gives no pong for dead and dials again", async () => {
    fakeTimers();
    const { move, dials, dialled } = harness();
    const connecting = move.connect();
    await dialled(1);
    dials[0]!.events.open();
    await connecting;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(dials[0]!.sent.at(-1)).toBe("ping");
    dials[0]!.events.text("pong");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(dials[0]!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(dials[0]!.closed).toBe(true);
    expect(move.look(0).link!.reach).toBe("connecting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dials).toHaveLength(2);
  });

  it("stays away once another copy of the app took the link, until asked for again", async () => {
    const { move, dials, on } = harness();
    const made = await on();
    fakeTimers();
    dials[0]!.events.closed(4001);
    expect(move.look(0).link).toEqual({ url: made.link!.url, reach: "elsewhere" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(dials).toHaveLength(1);
    const back = move.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(dials).toHaveLength(2);
    dials[1]!.events.open();
    expect(await back).toMatchObject({ link: made.link });
  });

  it("answers after ten seconds when the service cannot be reached, with the address and still trying", async () => {
    fakeTimers();
    const { move, dials, dialled } = harness();
    const connecting = move.connect();
    await dialled(1);
    dials[0]!.events.closed(1006);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await connecting).toMatchObject({ link: { url: expect.stringContaining("/mcp/move/"), reach: "connecting" } });
  });

  it("turns off for good: tells the service, forgets the secret, and makes a new address when turned on again", async () => {
    const { move, make, keyFile, dials, dialled, deleted, on } = harness();
    const made = await on();
    const secret = readFileSync(keyFile!, "utf8").trim();
    expect(await move.end()).toEqual({ available: true, arrived: [], assets: [], handoffs: [] });
    expect(deleted).toEqual([{ url: `${BASE}/v1/grok-link`, secret }]);
    expect(existsSync(keyFile!)).toBe(false);
    expect(dials[0]!.closed).toBe(true);
    dials[0]!.events.closed(1006);
    expect(move.look(0).link).toBeUndefined();
    expect(make().look(0).link, "nothing comes back on").toBeUndefined();
    const connecting = move.connect();
    await dialled(2);
    dials[1]!.events.open();
    expect((await connecting).link!.url).not.toBe(made.link!.url);
    await move.end();
    expect(deleted).toHaveLength(2);
  });

  it("is unavailable without a connected-apps service, and reads only a whole secret from the file", async () => {
    const none = harness({ base: "" });
    expect(await none.move.connect()).toEqual({ available: false, arrived: [], assets: [], handoffs: [] });
    expect(existsSync(none.keyFile!)).toBe(false);
    const junk = harness();
    writeFileSync(junk.keyFile!, "not-a-secret\n");
    expect(junk.make().look(0).link).toBeUndefined();
    await new Promise((later) => setTimeout(later, 20));
    expect(junk.dials).toEqual([]);

    expect(grokLinkBrokerUrl({})).toBe("");
    expect(grokLinkBrokerUrl({ OMB_COMPOSIO_BROKER_URL: "https://broker.example/" })).toBe("https://broker.example");
    expect(grokLinkBrokerUrl({ OMB_COMPOSIO_BROKER_URL: "http://127.0.0.1:8787" })).toBe("http://127.0.0.1:8787");
    expect(grokLinkBrokerUrl({ OMB_COMPOSIO_BROKER_URL: "http://broker.example" })).toBe("");
    expect(grokLinkBrokerUrl({ OMB_COMPOSIO_BROKER_URL: "https://broker.example", OMB_COMPOSIO_BROKER: "off" })).toBe("");
  });

  it("removes inbox temp dirs with async retries and propagates removal failures after logging", async () => {
    const calls: Array<{ dir: string; options: unknown }> = [];
    await cleanupGrokInboxDir("/tmp/omb-grok-inbox-1", (async (path, options) => {
      calls.push({ dir: String(path), options });
    }) as typeof import("node:fs/promises").rm);
    expect(calls).toEqual([{
      dir: "/tmp/omb-grok-inbox-1",
      options: { recursive: true, force: true, maxRetries: 5, retryDelay: 100 },
    }]);

    const warnings: Array<{ message: string; error: unknown }> = [];
    await expect(cleanupGrokInboxDir(
      "/tmp/omb-grok-inbox-2",
      (async () => { throw new Error("EPERM"); }) as typeof import("node:fs/promises").rm,
      (message, error) => warnings.push({ message, error }),
    )).rejects.toThrow("EPERM");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain("/tmp/omb-grok-inbox-2");
    expect((warnings[0]!.error as Error).message).toBe("EPERM");
  });

  it("records the ended key, drops the link before awaiting cleanup, sends DELETE, and blocks stale inbox reuse when inbox cleanup fails", async () => {
    let releaseCleanup!: () => void;
    let failCleanup = true;
    const cleanupCalls: string[] = [];
    const { move, keyFile, dials, dialled, deleted, call, answered, make } = harness({
      cleanupInbox: async (dir) => {
        cleanupCalls.push(dir);
        if (cleanupCalls.length === 1) {
          await new Promise<void>((resolve) => { releaseCleanup = resolve; });
        }
        if (failCleanup) throw new Error("EPERM");
        await cleanupGrokInboxDir(dir);
      },
    });
    const adopting = move.adopt(SECRET);
    await dialled(1);
    dials[0]!.events.open();
    await adopting;
    call(dials[0]!, "c1", "send_file", { bot: "Tango", path: "a.txt", text: "secret-words" });
    await vi.waitFor(() => expect(answered(dials[0]!, "c1")).toBeDefined());

    const ending = move.end();
    await vi.waitFor(() => expect(cleanupCalls).toHaveLength(1));
    expect(dials[0]!.closed, "drops the active link before awaiting inbox cleanup").toBe(true);
    expect(move.look(0).link).toBeUndefined();
    expect(existsSync(keyFile!)).toBe(false);
    expect(JSON.parse(readFileSync(join(keyFile!, "..", GROK_CONNECTOR_ENDED_FILE), "utf8")).dirtyInbox, "persists dirtyInbox before awaiting cleanup").toBe(true);

    releaseCleanup();
    await expect(ending).rejects.toThrow("EPERM");
    expect(deleted).toEqual([{ url: `${BASE}/v1/grok-link`, secret: SECRET }]);
    expect((await move.adopt(SECRET)).outcome, "ended key is recorded despite cleanup failure").toBe("ended");

    // While cleanup still fails, starting a new link refuses rather than exposing stale inbox files.
    await expect(move.connect()).rejects.toThrow("EPERM");
    expect(move.look(0).assets).toEqual([]);

    // Across a restart, dirtyInbox state is preserved until cleanup succeeds.
    const restartedFail = make();
    await expect(restartedFail.adopt("b".repeat(43) as LinkSecret)).rejects.toThrow("EPERM");

    // Once cleanup succeeds (via retry end() or new connect()), stale inbox files are purged before turning on.
    failCleanup = false;
    await move.end();
    expect(existsSync(join(keyFile!, "..", GROK_CONNECTOR_INBOX_DIR))).toBe(false);
    const connecting = restartedFail.connect();
    await dialled(2);
    dials[1]!.events.open();
    const reconnected = await connecting;
    expect(reconnected.assets).toEqual([]);
    expect(reconnected.arrived).toEqual([]);
  });
});
