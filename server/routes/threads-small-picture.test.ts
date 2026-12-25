import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { ATTACHMENTS_DIR, deleteAttachment, saveImage } from "../attachments.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import { deleteThread } from "../message-db.ts";
import { smallPictures } from "../pictures/small-pictures.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { noise, testPng } from "../testing/test-pictures.ts";
import { dispatchRoutes } from "./table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const PICTURE = testPng(900, 700, (x, y) => [noise(x, y) + 100, noise(y, x), 60]);
const servers: Server[] = [];
let allowed = true, signedIn = true, routineOnly = false;

beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); mkdirSync(ATTACHMENTS_DIR, { recursive: true }); allowed = true; signedIn = true; routineOnly = false; });
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  await smallPictures.close();
});

async function serve() {
  const store = new Store(() => sonnet);
  const deps = { store, viewerFor: () => ({}), visibleTo: () => ({ bot: () => true, group: () => true, thread: () => allowed, attachment: () => allowed, filtersThreads: routineOnly, attachmentShownWithoutThreads: () => allowed && !routineOnly }), workspaceAccess: () => null, desktopMutationToken: () => undefined, companionMutationToken: () => undefined, cliOwnerToken: () => undefined, userName: () => "Ada", sessions: { isLive: () => signedIn }, messageFileRootsForThread: () => [DATA_DIR] } as unknown as ThreadRouteDeps;
  const routes = [createThreadRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "session", scopes: ["client"], session: { id: "ada" } } as unknown as RequestAuth;
    try {
      if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string, init?: RequestInit) => {
    const res = await fetch(base + path, init);
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, type: res.headers.get("content-type"), cache: res.headers.get("cache-control"), sniff: res.headers.get("x-content-type-options"), whole: bytes.equals(PICTURE), bytes };
  };
  return { store, get };
}

it("a stored picture goes out small only when asked for in a known size, and is never kept by the browser", async () => {
  const { get } = await serve();
  const url = `/api/attachments/${saveImage(PICTURE, "image/png").path.split(/[\\/]/).at(-1)}`;
  const small = await get(`${url}?side=288`);
  expect(small).toMatchObject({ status: 200, type: "image/jpeg", cache: "private, no-store", sniff: "nosniff", whole: false });
  expect(small.bytes.length).toBeLessThan(PICTURE.length / 10);
  for (const query of ["", "?side=300", "?side=", "?side=288x"]) {
    expect(await get(url + query), query).toMatchObject({ status: 200, type: "image/png", cache: "private, no-store", whole: true });
  }
});

it("a deleted picture's small copy is gone with it, although the server made one before", async () => {
  const { get } = await serve();
  const { path } = saveImage(PICTURE, "image/png");
  const url = `/api/attachments/${path.split(/[\\/]/).at(-1)}?side=288`;
  expect((await get(url)).status).toBe(200);
  deleteAttachment(path);
  expect((await get(url)).status).toBe(404);
});

it("on a Team Cloud, a picture no conversation or bot shows goes out whole without waiting for a copy", async () => {
  const { get } = await serve();
  const url = `/api/attachments/${saveImage(PICTURE, "image/png").path.split(/[\\/]/).at(-1)}?side=288`;
  routineOnly = true;
  expect(await get(url)).toMatchObject({ status: 200, type: "image/png", whole: true });
});

it.each([
  ["deleted", (path: string) => deleteAttachment(path), 404],
  ["hidden from this person", () => { allowed = false; }, 404],
  ["asked for by someone who then signs out", () => { signedIn = false; }, 401],
] as const)("a picture %s while its copy is drawn is not sent", async (when, change, status) => {
  const { store, get } = await serve();
  const bot = store.createBot({ name: "Rex" });
  const { path } = saveImage(PICTURE, "image/png");
  const screen = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: PICTURE.toString("base64"), mime: "image/png" });
  const of = smallPictures.of.bind(smallPictures);
  const asks = [`/api/attachments/${path.split(/[\\/]/).at(-1)}?side=288`, ...(when === "deleted" ? [] : [`/api/threads/${bot.threadId}/messages/${screen.id}/image?side=288`])];
  try {
    for (const ask of asks) {
      allowed = signedIn = true;
      smallPictures.of = async (...args) => { const small = await of(...args); change(path); return small; };
      expect((await get(ask)).status, ask).toBe(status);
    }
  } finally {
    smallPictures.of = of;
  }
});

it("a screen that newer ones replace, or a picture in a chat that is deleted, while its copy is drawn is not sent", async () => {
  const { store, get } = await serve();
  const bot = store.createBot({ name: "Rex" });
  const file = join(DATA_DIR, "chart.png");
  writeFileSync(file, PICTURE);
  const addScreen = () => store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: PICTURE.toString("base64"), mime: "image/png" });
  const screen = addScreen();
  const text = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `![chart](${file})` });
  const of = smallPictures.of.bind(smallPictures);
  const cases: [string, () => void][] = [
    [`${screen.id}/image?side=288`, () => { for (let newer = 0; newer < 4; newer += 1) addScreen(); }],
    [`${text.id}/file?preview=1&ref=0&side=288`, () => deleteThread(bot.threadId)],
  ];
  try {
    for (const [ask, change] of cases) {
      smallPictures.of = async (...args) => { const small = await of(...args); change(); return small; };
      expect((await get(`/api/threads/${bot.threadId}/messages/${ask}`)).status, ask).toBe(404);
    }
  } finally {
    smallPictures.of = of;
  }
});

it("a bot's screen and a picture a message links to come small too, until the conversation is no longer theirs", async () => {
  const { store, get } = await serve();
  const bot = store.createBot({ name: "Rex" });
  const file = join(DATA_DIR, "chart.png");
  writeFileSync(file, PICTURE);
  const screen = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: PICTURE.toString("base64"), mime: "image/png" });
  const text = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `![chart](${file})` });
  const of = (id: string) => `/api/threads/${bot.threadId}/messages/${id}`;
  const post = (body: object) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const asks: [string, RequestInit?][] = [
    [`${of(screen.id)}/image?side=288`],
    [`${of(text.id)}/file?preview=1&ref=0&side=288`],
    [`${of(text.id)}/file`, post({ path: file, side: 288 })],
  ];
  for (const [path, init] of asks) {
    const small = await get(path, init);
    expect(small, path).toMatchObject({ status: 200, type: "image/jpeg", cache: "private, no-store", whole: false });
    expect(small.bytes.length).toBeLessThan(PICTURE.length / 10);
    expect(await get(path.replace(/[?&]side=288/, ""), init && post({ path: file })), path).toMatchObject({ status: 200, type: "image/png", whole: true });
  }
  expect(await get(`${of(text.id)}/file`, post({ path: file, side: { toString: 1 } }))).toMatchObject({ status: 200, whole: true });
  allowed = false;
  for (const [path, init] of asks) expect((await get(path, init)).status, path).toBe(404);
});
