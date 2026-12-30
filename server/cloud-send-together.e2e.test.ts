// A move whose uploads go several at a time, between two real servers, with some of them getting no answer.
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fx: CloudSendFixture;
beforeAll(async () => { fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-together-${randomBytes(8).toString("hex")}`, env: { OMB_ENVIRONMENT_LABEL: "Desk" } }); }, hostTimeout(90_000));
afterAll(async () => { await fx?.close(); });

const folder = (side: "desktop" | "cloud", ...parts: string[]) => join(fx.root, side, ".openmausbot", ...parts);
const idle = async () => (await fx.local("GET", "/api/bots")).body.bots.every((entry: { activity?: string; busy?: boolean }) => entry.activity !== "working" && !entry.busy);

const under = (side: "desktop" | "cloud", ...parts: string[]) => readdirSync(folder(side, ...parts), { recursive: true }).map((name) => String(name).replaceAll("\\", "/"));

/** Starts a move and kills the app once `count` file uploads `cut` names are each half sent: their connections end there,
 * nothing asked after that reaches My Cloud, and the app comes back with the state file as it was at that moment. */
async function killedHalfWay(count: number, cut: (path: string, offset: number) => boolean) {
  const state = join(fx.root, "cloud-send.json"), atKill = join(fx.root, "cloud-send.at-kill.json");
  const asked: string[] = [], halfSent: Array<() => void> = [];
  let killed = false;
  const kill = () => {
    killed = true;
    copyFileSync(state, atKill);
    for (const end of halfSent) end();
  };
  const half = (bytes: Uint8Array) => {
    let begun = false;
    return new ReadableStream<Uint8Array>({ pull(stream) {
      if (!begun) { begun = true; stream.enqueue(bytes.slice(0, Math.ceil(bytes.length / 2))); return; }
      return new Promise<void>((resolve) => {
        halfSent.push(() => { stream.error(new Error("the app was killed")); resolve(); });
        if (halfSent.length === count) kill();
      });
    } });
  };
  fx.intercept = (url, init) => {
    const { pathname, searchParams } = new URL(url), path = searchParams.get("path");
    if (killed) throw new TypeError("fetch failed");
    if (init.method !== "POST" || pathname !== "/api/cloud-send/files" || !path) return null;
    asked.push(path);
    if (cut(path, Number(searchParams.get("offset")))) Object.assign(init, { body: half(init.body as Uint8Array), duplex: "half" });
    return null;
  };
  const ended = await fx.move().then((outcome) => JSON.stringify(outcome.result.failed), String);
  fx.intercept = null;
  expect(killed, `the move ended first: ${ended}`).toBe(true);
  copyFileSync(atKill, state);
  await fx.relaunch();
  return asked;
}

it("files, same and empty ones among them, and pictures arrive byte for byte; after lost requests the next pass sends only what is missing", async () => {
  const bot = (await fx.local("POST", "/api/bots", { name: "Ivy", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as { id: string; threadId: string };
  const pictures: string[] = [];
  for (let i = 0; i < 8; i++) pictures.push((await fx.picture(randomBytes(2048))).split("/").pop()!);
  const text = pictures.map((name) => `<attached-image path="${folder("desktop", "attachments", name)}" name="${name}" />`).join("\n");
  expect((await fx.local("POST", `/api/bots/${bot.id}/messages`, { text: `Eight pictures.\n\n${text}`, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(idle, { timeout: 60_000, interval: 100 }).toBe(true);

  const files = new Map<string, Buffer>();
  const same = randomBytes(300_000);
  for (let i = 0; i < 40; i++) files.set(`d${i % 5}/f${i}.bin`, i < 10 ? Buffer.alloc(0) : i < 20 ? same : randomBytes(1_000 + i));
  for (const [path, bytes] of files) {
    mkdirSync(folder("desktop", "workspaces", bot.id, path, ".."), { recursive: true });
    writeFileSync(folder("desktop", "workspaces", bot.id, path), bytes);
  }

  const asked: string[] = [];
  let lose = new Set([`workspaces/${bot.id}/d2/f27.bin`, `workspaces/${bot.id}/d3/f33.bin`, pictures[5]]);
  fx.intercept = (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (init.method !== "POST" || !/^\/api\/cloud-send\/(?:files$|chats\/attachment\/)/u.test(pathname)) return null;
    const what = searchParams.get("path") ?? pathname.split("/").pop()!;
    asked.push(what);
    if (lose.has(what)) throw new TypeError("fetch failed");
    return null;
  };
  try {
    const first = await fx.move();
    expect(first.result.failed.map((entry) => entry.key).sort()).toEqual(["chats", `file:workspaces/${bot.id}/d2/f27.bin`, `file:workspaces/${bot.id}/d3/f33.bin`]);
    expect(first.result.files).toEqual({ sent: 38, kept: 0 });
    const lostFiles = [...lose].filter((what) => what.includes("/"));
    const arrived = new Set(readdirSync(folder("cloud", "attachments")));
    const picturesLeft = pictures.filter((name) => !arrived.has(name));
    expect(picturesLeft).toContain(pictures[5]);

    asked.length = 0;
    lose = new Set();
    const second = await fx.move({ final: true });
    expect(second.result.failed).toEqual([]);
    expect([...asked].sort()).toEqual([...lostFiles, ...picturesLeft].sort());
  } finally { fx.intercept = null; }

  for (const [path, bytes] of files) expect(readFileSync(folder("cloud", "workspaces", bot.id, path)).equals(bytes), path).toBe(true);
  for (const name of pictures) expect(readFileSync(folder("cloud", "attachments", name)).equals(readFileSync(folder("desktop", "attachments", name))), name).toBe(true);
  expect(under("cloud").filter((name) => name.endsWith(".partial"))).toEqual([]);
  expect((await fx.check()).ok).toBe(true);
}, hostTimeout(180_000));

it("the app killed with four files half sent, and again with a big one's last part half sent, goes on where My Cloud is: nothing stored goes twice", async () => {
  const bot = (await fx.local("POST", "/api/bots", { name: "Oak" })).body.bot as { id: string };
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { soul: "You are Oak." })).status).toBe(200);
  const files = new Map([["big.bin", randomBytes(9 * 1024 * 1024)], ...Array.from({ length: 40 }, (_, i): [string, Buffer] => [`small-${i}.bin`, randomBytes(500 + i)])]);
  mkdirSync(folder("desktop", "workspaces", bot.id), { recursive: true });
  for (const [path, bytes] of files) writeFileSync(folder("desktop", "workspaces", bot.id, path), bytes);
  const stored = () => under("cloud", "workspaces", bot.id).filter((name) => files.has(name)).map((name) => `workspaces/${bot.id}/${name}`);

  let small = 0;
  const first = await killedHalfWay(4, (path) => path.includes("/small-") && ++small > 16);
  const afterFirst = stored();
  expect(small).toBe(20);
  expect(afterFirst.filter((path) => path.includes("/small-")).length).toBe(16);
  expect(first).toEqual(expect.arrayContaining(afterFirst));

  writeFileSync(folder("desktop", "workspaces", bot.id, "big-2.bin"), files.set("big-2.bin", randomBytes(9 * 1024 * 1024)).get("big-2.bin")!);
  const second = await killedHalfWay(1, (path, offset) => path.endsWith("/big-2.bin") && offset > 0);
  expect(second.filter((path) => afterFirst.includes(path))).toEqual([]);
  const parts = under("cloud").filter((name) => name.endsWith(".partial"));
  expect(parts.length, "a part waits on My Cloud").toBe(1);
  const held = statSync(folder("cloud", parts[0])).size;
  expect(held).toBeGreaterThan(0);
  const afterSecond = stored();

  const last: string[] = [], bigFrom: number[] = [];
  fx.intercept = (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (init.method !== "POST" || pathname !== "/api/cloud-send/files") return null;
    last.push(searchParams.get("path")!);
    if (last.at(-1)!.endsWith("/big-2.bin")) bigFrom.push(Number(searchParams.get("offset")));
    return null;
  };
  try { expect((await fx.move({ final: true })).result.failed).toEqual([]); } finally { fx.intercept = null; }
  expect(last.filter((path) => afterSecond.includes(path))).toEqual([]);
  expect(bigFrom, "asked where My Cloud is, then on from there").toEqual([0, held]);
  for (const [path, bytes] of files) expect(readFileSync(folder("cloud", "workspaces", bot.id, path)).equals(bytes), path).toBe(true);
  expect(under("cloud").filter((name) => name.endsWith(".partial"))).toEqual([]);
  expect(under("cloud", "workspaces", bot.id).filter((name) => name.includes("(")), "nothing is kept beside itself").toEqual([]);
  expect((await fx.check()).ok).toBe(true);
}, hostTimeout(180_000));

it("a file kept beside My Cloud's version, and another here that has that name as its own and keeps it, both arrive in one pass", async () => {
  const bot = (await fx.local("POST", "/api/bots", { name: "Elm" })).body.bot as { id: string };
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { soul: "You are Elm." })).status).toBe(200);
  const write = (side: "desktop" | "cloud", name: string, text: string) => {
    mkdirSync(folder(side, "workspaces", bot.id), { recursive: true });
    writeFileSync(folder(side, "workspaces", bot.id, name), text);
  };
  for (const [name, beside] of [["plan", "plan (Desk)"], ["notes.md", "notes (Desk).md"]]) {
    write("cloud", name, `My Cloud's ${name}`);
    write("desktop", name, `this computer's ${name}`);
    write("desktop", beside, `its own ${beside}`);
  }
  expect((await fx.move({ final: true })).result.failed).toEqual([]);
  const there = Object.fromEntries(under("cloud", "workspaces", bot.id).filter((name) => /^(?:plan|notes)/u.test(name)).map((name) => [name, readFileSync(folder("cloud", "workspaces", bot.id, name), "utf8")]));
  expect(there).toEqual({
    plan: "My Cloud's plan", "plan (Desk)": "its own plan (Desk)", "plan (Desk 2)": "this computer's plan",
    "notes.md": "My Cloud's notes.md", "notes (Desk).md": "its own notes (Desk).md", "notes (Desk 2).md": "this computer's notes.md",
  });
}, hostTimeout(120_000));
