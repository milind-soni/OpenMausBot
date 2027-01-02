// The proxy that serves a My Cloud bot opened in place, against a stand-in My Cloud: the page asks this computer's server
// in its own (`cloud:`) ids, My Cloud is asked in its own, the session never leaves this process, and the bot's live
// stream is passed on frame by frame.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { messageFileDisposition } from "../message-file.ts";
import { LONG_TEXT } from "../testing/slow-stream.ts";
import { createPlaceProxy, frameForBot, listenPlacePort, parsePlaceSession, placedPath, placedRequest, relayFrames, type PlaceProxy } from "./place-proxy.ts";

const TOKEN = "omb_sess_test-token-0123456789";
const OWNER = "o".repeat(43);

interface Seen { method: string; url: string; authorization: string | undefined; body: string; background?: string; range?: string }

const codeOf = async (response: Response) => ((await response.json()) as { code?: string }).code;
let cloud: Server, local: Server, cloudUrl: string, localUrl: string, proxy: PlaceProxy;
const seen: Seen[] = [];
/** The stand-in Cloud's answer to each request; the live stream is handled apart. */
let answerWith: (req: IncomingMessage, res: ServerResponse, body: string) => void;
let streamTo: ((res: ServerResponse, req: IncomingMessage) => void) | null = null;
/** How this computer's server says the caller signed in: the app's window, unless a test says a phone or a shared server. */
let callerAuth: Parameters<PlaceProxy["route"]>[0]["auth"] = { kind: "loopback", scopes: [] };

const scout = {
  id: "scout", name: "Scout", threadId: "t1", mainThreadId: "t1", chiefOfStaff: true,
  tasks: [{ threadId: "t1", title: "Flats" }, { threadId: "t2", title: "Trains" }],
  messages: [{ id: "m1", role: "bot", kind: "text", text: "cloud: four flats", attachments: [{ kind: "image", path: "/data/attachments/aa11-bb22.png", mime: "image/png" }] }],
};

const listen = (server: Server) => new Promise<string>((done) => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

beforeEach(async () => {
  seen.length = 0;
  streamTo = null;
  callerAuth = { kind: "loopback", scopes: [] };
  answerWith = (req, res) => {
    if (req.url?.startsWith("/api/bots/scout")) return void res.writeHead(200, { "content-type": "application/json", "set-cookie": "omb_session=secret" }).end(JSON.stringify({ bot: scout }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  };
  cloud = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, authorization: req.headers.authorization, body,
        ...(req.headers["x-omb-background"] ? { background: String(req.headers["x-omb-background"]) } : {}), ...(req.headers.range ? { range: String(req.headers.range) } : {}) });
      if (req.url?.startsWith("/api/events") && streamTo) return streamTo(res, req);
      answerWith(req, res, body);
    });
  });
  cloudUrl = await listen(cloud);
  proxy = createPlaceProxy();
  proxy.setOwnerToken(OWNER);
  proxy.setSession({ origin: cloudUrl, token: TOKEN });
  proxy.openBot("cloud", "scout");
  local = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    void proxy.route({ req, res, url, path: url.pathname, method: req.method!, auth: callerAuth, json, readBody }).then((out) => {
      if (typeof out === "symbol") res.writeHead(418).end("passed");
    });
  });
  localUrl = await listen(local);
  // The page reads the bot it opened first: its conversations are then known to be its own.
  await ask("/api/bots/cloud%3Ascout?messages=0");
  seen.length = 0;
});

afterEach(async () => {
  local.closeAllConnections();
  cloud.closeAllConnections();
  await Promise.all([new Promise((done) => local.close(done)), new Promise((done) => cloud.close(done))]);
});

const ask = (path: string, init: RequestInit = {}, owner: string | null = OWNER) =>
  fetch(`${localUrl}${path}`, { ...init, headers: { ...(owner ? { "x-openmausbot-desktop-owner": owner } : {}), ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });

describe("the conversation of a My Cloud bot, through this computer's server", () => {
  it("reads it in My Cloud's ids and hands it back in the page's, files included, with no session or cookie in it", async () => {
    const answer = await ask("/api/bots/cloud%3Ascout?messages=80");
    expect(answer.status).toBe(200);
    expect(answer.headers.get("set-cookie")).toBeNull();
    const text = await answer.text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(cloudUrl);
    const { bot } = JSON.parse(text);
    expect(bot.id).toBe("cloud:scout");
    expect(bot.threadId).toBe("cloud:t1");
    expect(bot.mainThreadId).toBe("cloud:t1");
    expect(bot.tasks.map((task: { threadId: string }) => task.threadId)).toEqual(["cloud:t1", "cloud:t2"]);
    // Words are never rewritten; a file is asked for under a name of the page's.
    expect(bot.messages[0].text).toBe("cloud: four flats");
    expect(bot.messages[0].attachments[0].path).toBe("cloud--aa11-bb22.png");
    expect(seen).toEqual([{ method: "GET", url: "/api/bots/scout?messages=80", authorization: `Bearer ${TOKEN}`, body: "" }]);
  });

  it("sends, stops and pages back in My Cloud's ids, and a file a message names goes back as My Cloud gave it", async () => {
    await (await ask("/api/bots/cloud%3Ascout?messages=80")).text();
    seen.length = 0;
    expect((await ask("/api/bots/cloud:scout/messages", { method: "POST", body: JSON.stringify({ threadId: "cloud:t1", text: "cloud: hi", attachments: [{ path: "cloud--aa11-bb22.png" }] }) })).status).toBe(200);
    expect((await ask("/api/bots/cloud:scout/interrupt", { method: "POST", body: JSON.stringify({ threadId: "cloud:t1" }) })).status).toBe(200);
    expect((await ask("/api/threads/cloud%3At2/messages?limit=40&before=m1")).status).toBe(200);
    expect((await ask("/api/threads/cloud%3At2/goals?limit=1&before=m1")).status).toBe(200);
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "POST /api/bots/scout/messages", "POST /api/bots/scout/interrupt", "GET /api/threads/t2/messages?limit=40&before=m1", "GET /api/threads/t2/goals?limit=1&before=m1",
    ]);
    expect(JSON.parse(seen[0]!.body)).toEqual({ threadId: "t1", text: "cloud: hi", attachments: [{ path: "/data/attachments/aa11-bb22.png" }] });
    expect(JSON.parse(seen[1]!.body)).toEqual({ threadId: "t1" });
  });

  it("forwards the conversation's own settings, edits, reactions and approvals, but never the bot's", async () => {
    for (const [method, path] of [["PATCH", "/api/bots/cloud:scout/tasks/cloud:t1"], ["POST", "/api/bots/cloud:scout/messages/m1/edit"], ["POST", "/api/bots/cloud:scout/active-branch"],
      ["POST", "/api/threads/cloud:t1/messages/m1/reactions"], ["POST", "/api/threads/cloud:t1/respond"], ["POST", "/api/threads/cloud:t1/undo"], ["POST", "/api/bots/cloud:scout/always-allow"]] as const) {
      expect((await ask(path, { method, body: JSON.stringify({ threadId: "cloud:t1", pinnedMessageId: "m1" }) })).status, path).toBe(200);
    }
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual(["PATCH /api/bots/scout/tasks/t1", "POST /api/bots/scout/messages/m1/edit", "POST /api/bots/scout/active-branch",
      "POST /api/threads/t1/messages/m1/reactions", "POST /api/threads/t1/respond", "POST /api/threads/t1/undo", "POST /api/bots/scout/always-allow"]);
    expect(seen.every(({ body }) => JSON.parse(body).threadId === "t1")).toBe(true);
  });

  it("serves My Cloud's file by the page's name for it", async () => {
    answerWith = (_req, res) => void res.writeHead(200, { "content-type": "image/png", "content-length": "3" }).end(Buffer.from([1, 2, 3]));
    const answer = await ask("/api/attachments/cloud--aa11-bb22.png");
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("image/png");
    expect([...new Uint8Array(await answer.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(seen[0]!.url).toBe("/api/attachments/aa11-bb22.png");
  });

  it("takes a file for the bot as this computer's own server does, streams it to My Cloud, and names what it keeps by the page's own name", async () => {
    const types: unknown[] = [];
    answerWith = (req, res) => {
      types.push(req.headers["content-type"]);
      const kind = req.url!.startsWith("/api/attachments") ? "attachments" : "files";
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ path: `/data/${kind}/${new URL(req.url!, "http://x").searchParams.get("uploadId")}.bin`, name: "brief.pdf", bytes: 5 }));
    };
    const file = await ask("/api/places/cloud/files?name=brief.pdf&uploadId=6d1f0c2e-1111-4222-8333-944455556666", { method: "POST", headers: { "content-type": "application/pdf" }, body: new Uint8Array([1, 2, 3, 4, 5]) });
    expect(file.status).toBe(201);
    // Kept where the bot reads it; the page knows it by a name of its own, as any file of My Cloud's, never by where it lies there.
    expect(await file.json()).toEqual({ path: "cloud--6d1f0c2e-1111-4222-8333-944455556666.bin", name: "brief.pdf", bytes: 5 });
    const picture = await ask("/api/places/cloud/attachments?uploadId=7c2a1b0d-2222-4333-8444-955566667777", { method: "POST", headers: { "content-type": "image/png", "x-omb-background": "1" }, body: new Uint8Array([1, 2, 3]) });
    expect(picture.status).toBe(201);
    expect(seen.map(({ method, url, body, background }) => [method, url, body, background])).toEqual([
      ["POST", "/api/files?name=brief.pdf&uploadId=6d1f0c2e-1111-4222-8333-944455556666", "\u0001\u0002\u0003\u0004\u0005", undefined],
      ["POST", "/api/attachments?uploadId=7c2a1b0d-2222-4333-8444-955566667777", "\u0001\u0002\u0003", "1"],
    ]);
    expect(types).toEqual(["application/pdf", "image/png"]);
    expect(seen.every(({ authorization }) => authorization === `Bearer ${TOKEN}`)).toBe(true);

    // The message that sends the file names the page's name for it: My Cloud gets its own path, in the tag as in a `path`.
    seen.length = 0;
    answerWith = (req, res, body) => {
      if (!req.url!.startsWith("/api/bots/scout/messages")) return void res.writeHead(200, { "content-type": "application/json" }).end("{}");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ threadId: "t1", role: "user", text: JSON.parse(body).text }));
    };
    const tag = (path: string) => `<attached-file path="${path}" name="brief.pdf" />`;
    const sent = await ask("/api/bots/cloud:scout/messages", { method: "POST", body: JSON.stringify({ threadId: "cloud:t1", text: tag("cloud--6d1f0c2e-1111-4222-8333-944455556666.bin") }) });
    expect(JSON.parse(seen[0]!.body)).toEqual({ threadId: "t1", text: tag("/data/files/6d1f0c2e-1111-4222-8333-944455556666.bin") });
    // Read back, the person's message names the file as the page does again: where it lies on My Cloud is never shown here.
    expect(await sent.json()).toEqual({ threadId: "cloud:t1", role: "user", text: tag("cloud--6d1f0c2e-1111-4222-8333-944455556666.bin") });
  });

  it("asks My Cloud for an upload only from the app's own window, and only by POST", async () => {
    const bytes = { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" };
    expect((await ask("/api/places/cloud/files?name=a.txt&uploadId=6d1f0c2e-1111-4222-8333-944455556666", bytes, null)).status).toBe(404);
    expect((await ask("/api/places/cloud/files?name=a.txt", { method: "GET" })).status).toBe(405);
    expect((await ask("/api/places/cloud/files?name=a.txt", { method: "POST", headers: { "content-type": "text/plain; boundary=x" }, body: "hello" })).status).toBe(415);
    expect((await ask("/api/places/cloud/elsewhere?name=a.txt", bytes)).status).toBe(418);
    expect(seen).toEqual([]);
    // With no session there is no place to send it to: main is asked for one, as for anything else.
    proxy.setSession(null);
    expect((await ask("/api/places/cloud/files?name=a.txt&uploadId=6d1f0c2e-1111-4222-8333-944455556666", bytes)).status).toBe(503);
    expect(seen).toEqual([]);
  });

  it("drops an upload the page took off its message before sending, by My Cloud's own answer", async () => {
    expect((await ask("/api/attachments/cloud--6d1f0c2e-1111-4222-8333-944455556666.pdf", { method: "DELETE" })).status).toBe(200);
    expect(seen.map(({ method, url }) => [method, url])).toEqual([["DELETE", "/api/attachments/6d1f0c2e-1111-4222-8333-944455556666.pdf"]]);
    answerWith = (_req, res) => void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "no such attachment" }));
    const gone = await ask("/api/attachments/cloud--gone.pdf", { method: "DELETE" });
    expect(gone.status).toBe(404);
    expect(await codeOf(gone)).toBe("place_refused");
  });

  it("answers nobody but the app's own window, and asks My Cloud nothing for anyone else", async () => {
    for (const owner of [null, "x".repeat(43)]) {
      const answer = await ask("/api/bots/cloud:scout", {}, owner);
      expect(answer.status).toBe(404);
      expect(await answer.text()).not.toContain(cloudUrl);
    }
    // A page from another site carries the header too (Chromium adds it below JavaScript): not its own page, refused.
    expect((await ask("/api/bots/cloud:scout", { headers: { "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" } })).status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("forwards the whole bot open here, its settings, deleting it and renaming it included, and nothing about any other bot", async () => {
    for (const [method, path] of [["PATCH", "/api/bots/cloud:scout"], ["DELETE", "/api/bots/cloud:scout"], ["GET", "/api/bots/cloud:scout/soul"], ["POST", "/api/bots/cloud:scout/computer/provision"]] as const) {
      const answer = await ask(path, { method, ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }) });
      expect(answer.status, path).toBe(200);
    }
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual(["PATCH /api/bots/scout", "DELETE /api/bots/scout", "GET /api/bots/scout/soul", "POST /api/bots/scout/computer/provision"]);
    seen.length = 0;
    // Another bot of My Cloud's, never opened here, is nobody's to reach through this page: not by its path, not by a
    // body or a query that names it, not by a conversation of its.
    for (const [method, path, body] of [["GET", "/api/bots/cloud:ledger", undefined], ["PATCH", "/api/bots/cloud:ledger", "{}"], ["GET", "/api/bots/cloud:ledger/soul", undefined],
      ["PATCH", "/api/bots/cloud:scout", JSON.stringify({ fallbackBotId: "cloud:ledger" })], ["PATCH", "/api/bots/cloud:scout", JSON.stringify({ fallbackBotId: "ledger" })],
      ["POST", "/api/bots/cloud:scout/messages", JSON.stringify({ threadId: "cloud:t9", text: "hi" })], ["GET", "/api/threads/cloud:t9/messages", undefined],
      ["GET", "/api/bots/cloud:scout/memory/thread/t1?threadId=cloud:t9", undefined]] as const) {
      const answer = await ask(path, { method, ...(body ? { body } : {}) });
      expect(answer.status, `${method} ${path} ${body}`).toBe(404);
      expect(await codeOf(answer)).toBe("place_unsupported");
    }
    // The one look again at the open bot, for the conversation nobody had named yet.
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual(["GET /api/bots/scout?messages=0"]);
  });

  it("forwards only the bot opened last: the one before it goes with its conversations", async () => {
    proxy.openBot("cloud", "ledger");
    expect(await codeOf(await ask("/api/bots/cloud:scout"))).toBe("place_unsupported");
    expect(await codeOf(await ask("/api/threads/cloud:t1/messages"))).toBe("place_unsupported");
    expect((await ask("/api/bots/cloud:ledger")).status).toBe(200);
    expect(proxy.openBot("cloud", "../x")).toBe(false);
    expect((await ask("/api/bots/cloud:ledger")).status).toBe(200);
  });

  it("refuses what is about the place's account or its own machine, without asking it", async () => {
    for (const [method, path] of [["GET", "/api/bots/cloud:scout/computer/join"], ["POST", "/api/bots/cloud:scout/computer/join"], ["GET", "/api/bots/cloud:scout/browser/stream"],
      ["POST", "/api/bots/cloud:scout/memory/open"], ["GET", "/api/threads/cloud:t1/events"], ["GET", "/api/bots/cloud:scout/no-such-family"],
      ["POST", "/api/bots/cloud:scout/skills/rough-cut/all-bots"], ["DELETE", "/api/bots/cloud:scout/skills/rough-cut/all-bots"],
      ["DELETE", "/api/bots/cloud:scout/skills/rough-cut?scope=all-bots"]] as const) {
      const answer = await ask(path, { method, ...(method === "GET" ? {} : { body: "{}" }) });
      expect(answer.status, path).toBe(404);
      expect(await codeOf(answer)).toBe("place_unsupported");
    }
    for (const path of ["/api/places/cloud/vault", "/api/places/cloud/config", "/api/places/cloud/billing", "/api/places/cloud/members", "/api/places/cloud/phones", "/api/places/cloud/keys"]) {
      expect((await ask(path)).status, path).toBe(418);
    }
    expect(seen).toEqual([]);
  });

  it("leaves this computer's own bots alone", async () => {
    expect((await ask("/api/bots/ledger/messages", { method: "POST", body: "{}" })).status).toBe(418);
    expect((await ask("/api/attachments/aa11-bb22.png")).status).toBe(418);
    expect(seen).toEqual([]);
  });

  it("says a sleeping My Cloud, a sign-in it refused and a route it lacks as My Cloud's, never as this server's own", async () => {
    answerWith = (_req, res) => void res.writeHead(503, { "content-type": "application/json", "x-omb-cloud-power": "asleep" }).end(JSON.stringify({ error: "asleep" }));
    let answer = await ask("/api/bots/cloud:scout/messages", { method: "POST", body: "{}" });
    expect(answer.status).toBe(503);
    expect(answer.headers.get("x-omb-cloud-power")).toBeNull();
    expect(await codeOf(answer)).toBe("place_asleep");

    answerWith = (_req, res) => void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
    answer = await ask("/api/bots/cloud:scout");
    expect(answer.status).toBe(502);
    expect(await codeOf(answer)).toBe("place_signin");

    // An older My Cloud: no such route, answered by whatever serves unknown paths there.
    answerWith = (_req, res) => void res.writeHead(404, { "content-type": "text/html" }).end("<h1>Not found</h1>");
    answer = await ask("/api/bots/cloud:scout/read", { method: "POST", body: "{}" });
    expect(answer.status).toBe(404);
    expect(await codeOf(answer)).toBe("place_unsupported");

    // My Cloud's own refusal keeps its words, never its code: this page must not read it as its own bot limit.
    answerWith = (_req, res) => void res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: "Too many bots", code: "bot_limit" }));
    answer = await ask("/api/bots/cloud:scout/messages", { method: "POST", body: "{}" });
    expect(answer.status).toBe(409);
    expect(await answer.json()).toEqual({ error: "Too many bots", code: "place_refused" });
  });

  it("says My Cloud can't be reached, and that nothing is open before main opened a session", async () => {
    proxy.setSession({ origin: "http://127.0.0.1:9", token: TOKEN });
    expect(await codeOf(await ask("/api/bots/cloud:scout"))).toBe("place_offline");
    proxy.setSession(null);
    const answer = await ask("/api/bots/cloud:scout");
    expect(answer.status).toBe(503);
    expect(await codeOf(answer)).toBe("place_closed");
  });
});

describe("the bot's live stream", () => {
  it("passes every frame on to a page slower than My Cloud, long text outside ASCII included", async () => {
    const count = 150;
    streamTo = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let id = 0; id < count; id++) res.write(`id: s:${id}\ndata: ${JSON.stringify({ kind: "message", threadId: "t1", message: { id: `m${id}`, role: "bot", kind: "text", text: LONG_TEXT } })}\n\n`);
      res.end();
    };
    const answer = await ask("/api/places/cloud/events?bot=cloud%3Ascout", { signal: AbortSignal.timeout(20_000) });
    await new Promise((done) => setTimeout(done, 1_000)); // the page is busy, and the sockets between them fill up
    const text = await answer.text();
    expect([...text.matchAll(/^id: s:(\d+)$/gm)].map((match) => Number(match[1]))).toEqual(Array.from({ length: count }, (_, id) => id));
  }, 30_000);

  it("passes each of the bot's frames on as it arrives, in the page's ids, and nothing of My Cloud's other bots", async () => {
    let more!: () => void;
    const later = new Promise<void>((done) => { more = done; });
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((done) => { upstreamClosed = done; });
    streamTo = (res, req) => {
      req.on("close", () => upstreamClosed());
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ kind: "hello", cursor: "s:4", resumed: false })}\n\n`);
      res.write(`id: s:5\ndata: ${JSON.stringify({ kind: "message", threadId: "t9", message: { id: "x", role: "bot", text: "another bot's" } })}\n\n`);
      res.write(`id: s:6\ndata: ${JSON.stringify({ kind: "routine", routine: { id: "r" } })}\n\n`);
      res.write(`id: s:7\ndata: ${JSON.stringify({ kind: "runtime", event: { type: "text.delta", threadId: "t1", text: "Fou" } })}\n\n`);
      void later.then(() => res.write(`id: s:8\ndata: ${JSON.stringify({ kind: "message", threadId: "t2", message: { id: "y", role: "bot", kind: "text", text: "Trains at 9" } })}\n\n`));
    };
    const stop = new AbortController();
    const answer = await ask("/api/places/cloud/events?bot=cloud%3Ascout&since=s%3A3", { signal: stop.signal });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const reader = answer.body!.getReader(), decoder = new TextDecoder();
    let text = "";
    const until = async (part: string) => { while (!text.includes(part)) { const { value, done } = await reader.read(); if (done) throw new Error(`ended before ${part}`); text += decoder.decode(value, { stream: true }); } };
    // The runtime frame arrives while My Cloud's stream is still open: nothing waits for more.
    await until("text.delta");
    expect(text).toContain(`"threadId":"cloud:t1"`);
    expect(text).toContain("id: s:7\n");
    expect(text).not.toContain("another bot's");
    expect(text).not.toContain("routine");
    more();
    await until("Trains at 9");
    expect(text).toContain(`"threadId":"cloud:t2"`);
    const events = seen.find((request) => request.url.startsWith("/api/events"))!;
    expect(events.authorization).toBe(`Bearer ${TOKEN}`);
    expect(new URL(events.url, "http://x").searchParams.get("since")).toBe("s:3");
    // The page closing its stream closes My Cloud's.
    stop.abort();
    await closed;
  });

  it("refuses a stream for anyone but the app's window, and says a My Cloud without the stream plainly", async () => {
    expect((await ask("/api/places/cloud/events?bot=cloud:scout", {}, null)).status).toBe(404);
    streamTo = (res) => void res.writeHead(200, { "content-type": "text/html" }).end("old");
    const answer = await ask("/api/places/cloud/events?bot=cloud:scout");
    expect(answer.status).toBe(502);
    expect(await codeOf(answer)).toBe("place_unsupported");
  });
});

describe("pieces", () => {
  it("names My Cloud's own path for a placed one, and nothing for this computer's", () => {
    expect(placedPath("/api/bots/cloud%3Ascout/tasks/cloud:t1")).toBe("/api/bots/scout/tasks/t1");
    expect(placedPath("/api/threads/cloud:t1/respond")).toBe("/api/threads/t1/respond");
    expect(placedPath("/api/attachments/cloud--a1.png")).toBe("/api/attachments/a1.png");
    expect(placedPath("/api/bots/scout/messages")).toBeNull();
    expect(placedPath("/api/bots/cloud:../x")).toBe("");
    expect(placedPath("/api/groups/cloud:g")).toBeNull();
  });

  it("takes a session only as main sends it", () => {
    expect(parsePlaceSession({ type: "openmausbot:place-session", place: "cloud", origin: "https://c.example", token: TOKEN })).toEqual({ origin: "https://c.example", token: TOKEN });
    expect(parsePlaceSession({ type: "openmausbot:place-session", place: "cloud", token: null })).toBeNull();
    expect(parsePlaceSession({ type: "openmausbot:place-session", place: "cloud", origin: "https://c.example/path", token: TOKEN })).toBeUndefined();
    expect(parsePlaceSession({ type: "openmausbot:place-session", place: "cloud", origin: "file:///x", token: TOKEN })).toBeUndefined();
    expect(parsePlaceSession({ type: "openmausbot:place-session", place: "cloud", origin: "https://c.example", token: "nope" })).toBeUndefined();
    expect(parsePlaceSession({ type: "other" })).toBeUndefined();
  });

  it("keeps the frames of the bot's conversations, learning new ones from the bot", () => {
    const threads = new Set(["t1"]);
    expect(frameForBot({ kind: "thread", threadId: "t3", activeLeafId: "a" }, "scout", threads)).toBeNull();
    expect(frameForBot({ kind: "bot", bot: { id: "scout", tasks: [{ threadId: "t3" }] } }, "scout", threads)).not.toBeNull();
    expect(frameForBot({ kind: "thread", threadId: "t3", activeLeafId: "a" }, "scout", threads)).not.toBeNull();
    expect(frameForBot({ kind: "bot", bot: { id: "atlas" } }, "scout", threads)).toBeNull();
    expect(frameForBot({ kind: "bot.queued", queues: {} }, "scout", threads)).toBeNull();
    expect(frameForBot({ kind: "power", state: "sleeping" }, "scout", threads)).not.toBeNull();
  });
});

describe("what the fix round closed", () => {
  it("never forwards a path that leaves the route: dot segments and encoded slashes are refused here, and My Cloud is not asked", async () => {
    for (const path of ["/api/attachments/cloud--..", "/api/attachments/cloud--.", "/api/attachments/cloud--..%2F..%2Fsettings", "/api/attachments/cloud--%2E%2E",
      "/api/attachments/cloud--a/b", "/api/threads/cloud:t1/messages/..%2Fx/file", "/api/threads/cloud:t1/messages/m1%2F..%2F../file", "/api/bots/cloud:scout/tasks/%2E"]) {
      const answer = await ask(path);
      expect(answer.status, path).toBe(404);
      expect(await codeOf(answer), path).toBe("place_unsupported");
    }
    expect(seen).toEqual([]);
    for (const path of ["/api/attachments/cloud--..", "/api/attachments/cloud--.", "/api/attachments/cloud--%2E%2E", "/api/threads/cloud:t1/messages/..%2Fx/file", "/api/bots/cloud:scout/%2e%2e"]) {
      expect(placedPath(path), path).toBe("");
    }
    expect(placedPath("/api/attachments/cloud--a1.b2-c.png")).toBe("/api/attachments/a1.b2-c.png");
  });

  it("forwards a message's file, and hands back its media link on the conversation's place route", async () => {
    await (await ask("/api/bots/cloud%3Ascout?messages=80")).text();
    seen.length = 0;
    // What the gallery does for a video: ask for a link (the answer says it is one), check it is this message's own
    // route, then let the <video> element fetch it in ranges.
    answerWith = (_req, res) => void res.writeHead(200, { "content-type": "application/json", "x-openmausbot-media": "1" }).end(JSON.stringify({ url: "/api/threads/t1/messages/m1/file?media=abc-123", mime: "video/mp4" }));
    const linked = await ask("/api/threads/cloud%3At1/messages/m1/file", { method: "POST", body: JSON.stringify({ path: "cloud--aa11-bb22.png", media: true }) });
    expect(linked.status).toBe(200);
    expect(linked.headers.get("x-openmausbot-media")).toBe("1");
    const link = await linked.json() as { url: string; mime: string };
    expect(link).toEqual({ url: "/api/threads/cloud%3At1/messages/m1/file?media=abc-123", mime: "video/mp4" });
    const route = `/api/threads/${encodeURIComponent("cloud:t1")}/messages/${encodeURIComponent("m1")}/file?media=`;
    expect(link.url.startsWith(route) && /^[\w-]+$/.test(link.url.slice(route.length))).toBe(true);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/api/threads/t1/messages/m1/file" });
    expect(JSON.parse(seen[0]!.body)).toEqual({ path: "/data/attachments/aa11-bb22.png", media: true });
    answerWith = (_req, res) => void res.writeHead(206, { "content-type": "video/mp4", "content-range": "bytes 0-2/10", "accept-ranges": "bytes", "content-length": "3" }).end(Buffer.from([1, 2, 3]));
    const played = await ask(link.url, { headers: { range: "bytes=0-2" } });
    expect(played.status).toBe(206);
    expect(played.headers.get("content-range")).toBe("bytes 0-2/10");
    expect(seen.at(-1)).toMatchObject({ url: "/api/threads/t1/messages/m1/file?media=abc-123", range: "bytes=0-2" });
    // A folder a message names comes back as its list, still marked as one.
    answerWith = (_req, res) => void res.writeHead(200, { "content-type": "application/json", "x-openmausbot-folder": "1" }).end(JSON.stringify({ entries: [] }));
    const folder = await ask("/api/threads/cloud%3At1/messages/m1/file", { method: "POST", body: JSON.stringify({ path: "/data/out", listFolder: true }) });
    expect(folder.headers.get("x-openmausbot-folder")).toBe("1");
  });

  it("serves My Cloud's bytes so this origin never runs or sniffs them: only raster pictures and sound are inline", async () => {
    const served = async (type: string) => {
      answerWith = (_req, res) => void res.writeHead(200, { "content-type": type, "content-disposition": "inline; filename=\"x\"" }).end("<script>parent.x=1</script>");
      const answer = await ask("/api/threads/cloud%3At1/messages/m1/file", { method: "POST", body: JSON.stringify({ path: "/data/x" }) });
      await answer.arrayBuffer();
      return answer.headers;
    };
    for (const type of ["text/html", "image/svg+xml", "application/pdf", "video/mp4", "text/plain; charset=utf-8", "application/xhtml+xml"]) {
      const headers = await served(type);
      expect(headers.get("content-disposition"), type).toMatch(/^attachment/);
      expect(headers.get("x-content-type-options"), type).toBe("nosniff");
      expect(headers.get("content-security-policy"), type).toBe("sandbox; default-src 'none'");
    }
    for (const type of ["image/png", "image/jpeg", "audio/mpeg"]) {
      const headers = await served(type);
      expect(headers.get("content-disposition"), type).toBeNull();
      expect(headers.get("x-content-type-options"), type).toBe("nosniff");
      expect(headers.get("content-security-policy"), type).toBe("sandbox; default-src 'none'");
    }
  });

  it("keeps the name of a file My Cloud serves when it is outside ASCII, and nothing else from its header", async () => {
    const disposition = async (upstream: string) => {
      answerWith = (_req, res) => void res.writeHead(200, { "content-type": "application/pdf", "content-disposition": upstream }).end("%PDF");
      const answer = await ask("/api/threads/cloud%3At1/messages/m1/file", { method: "POST", body: JSON.stringify({ path: "/data/x" }) });
      await answer.arrayBuffer();
      return answer.headers.get("content-disposition");
    };
    for (const name of ["売上報告.pdf", "Résumé (final).pdf"]) expect(await disposition(messageFileDisposition(name)), name).toBe(messageFileDisposition(name));
    for (const broken of ["a b<c>.pdf", "bad%ZZ.pdf", "bad%FF.pdf"]) expect(await disposition(`attachment; filename="x.pdf"; filename*=UTF-8''${broken}`), broken).toBe("attachment; filename=\"x.pdf\"");
    // A name that spells a header parameter is still only a name.
    const posing = "report; filename*=UTF-8''evil.exe; x.pdf";
    expect(await disposition(messageFileDisposition(posing))).toBe("attachment; filename=\"report\"; filename*=UTF-8''report%3B%20filename%2A%3DUTF-8%27%27evil.exe%3B%20x.pdf");
    expect(await disposition(`attachment; filename="${posing}"`)).not.toContain("evil.exe;");
  });

  it("answers neither a paired phone nor a shared server's loopback, and a header My Cloud's token can't match is a plain refusal", async () => {
    callerAuth = { kind: "loopback", scopes: [], companionDevice: "phone-1" };
    expect((await ask("/api/bots/cloud:scout")).status).toBe(404);
    callerAuth = { kind: "loopback", scopes: [], trust: "service" };
    expect((await ask("/api/bots/cloud:scout")).status).toBe(404);
    callerAuth = { kind: "loopback", scopes: [] };
    // Same character count as the capability, more bytes: compared as bytes, never a crash.
    const { request } = await import("node:http");
    const status = await new Promise<number>((done, fail) => {
      const sent = request(`${localUrl}/api/bots/cloud:scout`, { headers: { "x-openmausbot-desktop-owner": `é${"o".repeat(42)}` } }, (res) => { res.resume(); done(res.statusCode!); });
      sent.on("error", fail);
      sent.end();
    });
    expect(status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("reads and streams as background work, so a page left open never keeps My Cloud awake", async () => {
    streamTo = (res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(`data: ${JSON.stringify({ kind: "hello", cursor: "s:1", resumed: false })}\n\n`); };
    const stop = new AbortController();
    const answer = await ask("/api/places/cloud/events?bot=cloud:scout", { signal: stop.signal });
    const reader = answer.body!.getReader();
    await reader.read();
    expect(seen.map(({ url, background }) => [url.split("?")[0], background])).toEqual([["/api/bots/scout", "1"], ["/api/events", "1"]]);
    stop.abort();
  });

  it("ends every live stream the moment the session goes, and passes no frame after it", async () => {
    let more!: (frame: unknown) => void;
    streamTo = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ kind: "hello", cursor: "s:1", resumed: false })}\n\n`);
      more = (frame) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(frame)}\n\n`); };
    };
    const answer = await ask("/api/places/cloud/events?bot=cloud:scout");
    const reader = answer.body!.getReader(), decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    expect(text).toContain("hello");
    proxy.setSession(null);
    more({ kind: "message", threadId: "t1", message: { id: "late", role: "bot", text: "after the session went" } });
    for (;;) { const { value, done } = await reader.read(); if (done) break; text += decoder.decode(value); }
    expect(text).not.toContain("after the session went");
  });

  it("drops another bot's live turn", async () => {
    streamTo = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ kind: "runtime", event: { type: "text.delta", threadId: "t9", text: "theirs" } })}\n\n`);
      res.write(`data: ${JSON.stringify({ kind: "runtime", event: { type: "text.delta", threadId: "t2", text: "ours" } })}\n\n`);
    };
    const stop = new AbortController();
    const answer = await ask("/api/places/cloud/events?bot=cloud:scout", { signal: stop.signal });
    const reader = answer.body!.getReader(), decoder = new TextDecoder();
    let text = "";
    while (!text.includes("ours")) text += decoder.decode((await reader.read()).value);
    expect(text).not.toContain("theirs");
    stop.abort();
  });
});

describe("the delta round", () => {
  it("passes a JSON file a bot made through byte for byte, as a download this origin never runs", async () => {
    const file = JSON.stringify({ botId: "scout", threadId: "t1", path: "/data/x.json", url: "/api/threads/t1/messages/m1/file?media=a", source: "/Users/someone/x.json", nested: { fromBotId: "atlas" } }, null, 2);
    answerWith = (_req, res) => void res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-disposition": "inline; filename=\"x.json\"" }).end(file);
    for (const [path, init] of [["/api/attachments/cloud--x.json", {}], ["/api/threads/cloud%3At1/messages/m1/file", { method: "POST", body: JSON.stringify({ path: "/data/x.json" }) }]] as const) {
      const answer = await ask(path, init);
      expect(await answer.text(), path).toBe(file);
      expect(answer.headers.get("content-disposition"), path).toBe('attachment; filename="x.json"');
      expect(answer.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(answer.headers.get("content-security-policy"), path).toBe("sandbox; default-src 'none'");
    }
  });

  it("hands a range past the end, and any other refusal of a file, to the page with its own status", async () => {
    answerWith = (_req, res) => void res.writeHead(416, { "content-type": "text/plain", "content-range": "bytes */10" }).end("");
    const answer = await ask("/api/threads/cloud%3At1/messages/m1/file?media=abc", { headers: { range: "bytes=50-60" } });
    expect(answer.status).toBe(416);
    expect(answer.headers.get("content-range")).toBe("bytes */10");
    answerWith = (_req, res) => void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "no such file" }));
    const gone = await ask("/api/attachments/cloud--x.png");
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "no such file" });
  });

  it("bounds the wait for a file's answer, never the download itself while its bytes keep coming", async () => {
    local.closeAllConnections();
    await new Promise((done) => local.close(done));
    proxy = createPlaceProxy({ requestMs: 1_000, idleMs: 2_000 });
    proxy.setOwnerToken(OWNER);
    proxy.setSession({ origin: cloudUrl, token: TOKEN });
    local = createServer((req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      void proxy.route({ req, res, url, path: url.pathname, method: req.method!, auth: callerAuth, json, readBody });
    });
    localUrl = await listen(local);
    answerWith = (_req, res) => {
      res.writeHead(200, { "content-type": "application/zip" });
      let sent = 0;
      const tick = setInterval(() => { res.write(Buffer.alloc(1_000, sent)); if (++sent === 10) { clearInterval(tick); res.end(); } }, 300);
    };
    const answer = await ask("/api/attachments/cloud--big.zip");
    expect((await answer.arrayBuffer()).byteLength).toBe(10_000);
  });
});

describe("relaying the stream", () => {
  it("writes nothing once the session went, even an event already read", async () => {
    const stop = new AbortController();
    const written: string[] = [];
    async function* events() {
      yield { id: "s:1", data: JSON.stringify({ kind: "message", threadId: "t1", message: { id: "a", text: "first" } }) };
      stop.abort();
      yield { id: "s:2", data: JSON.stringify({ kind: "message", threadId: "t1", message: { id: "b", text: "after" } }) };
    }
    await relayFrames(events(), { bot: "scout", threads: new Set(["t1"]), signal: stop.signal, write: async (chunk) => { written.push(chunk); return true; } });
    expect(written.join("")).toContain("first");
    expect(written.join("")).not.toContain("after");
  });
});

describe("places by key", () => {
  const SERVER = "s0123abcd";

  it("names the place a request is for, by its key", () => {
    expect(placedRequest("/api/bots/cloud%3Ascout/tasks/cloud:t1")).toEqual({ place: "cloud", path: "/api/bots/scout/tasks/t1" });
    expect(placedRequest(`/api/threads/${SERVER}:t1/respond`)).toEqual({ place: SERVER, path: "/api/threads/t1/respond" });
    expect(placedRequest(`/api/attachments/${SERVER}--a1.png`)).toEqual({ place: SERVER, path: "/api/attachments/a1.png" });
    expect(placedRequest(`/api/bots/cloud:scout/tasks/${SERVER}:t1`)).toBe("");
    expect(placedRequest("/api/bots/s0123ABCD:scout")).toBeNull();
  });

  it("refuses a server's key main never set a session for, and leaves My Cloud's as it was", async () => {
    let listener!: (event: { data?: unknown }) => void;
    listenPlacePort({ on: (_event, next) => { listener = next; } }, proxy);
    // Nothing but main's private port sets one: a key alone, a made-up key and a bad token set nothing.
    listener({ data: { type: "openmausbot:place-session", place: "elsewhere", origin: cloudUrl, token: TOKEN } });
    listener({ data: { type: "openmausbot:place-session", place: SERVER, origin: cloudUrl, token: "not-a-token" } });
    expect(proxy.setSession({ origin: cloudUrl, token: TOKEN }, "elsewhere")).toBe(false);
    expect(proxy.hasSession(SERVER)).toBe(false);
    expect(proxy.hasSession()).toBe(true);
    for (const path of [`/api/bots/${SERVER}%3Ascout`, `/api/threads/${SERVER}:t1/messages`, `/api/attachments/${SERVER}--a1.png`, `/api/places/${SERVER}/events?bot=${SERVER}:scout`]) {
      const answer = await ask(path);
      expect(answer.status, path).toBe(404);
      expect(await codeOf(answer), path).toBe("place_unsupported");
    }
    expect(seen).toEqual([]);
    listener({ data: { type: "openmausbot:place-session", place: SERVER, token: null } });
    expect(proxy.hasSession()).toBe(true);
    expect((await ask("/api/bots/cloud%3Ascout")).status).toBe(200);
    expect(seen.map((one) => one.url)).toEqual(["/api/bots/scout"]);
  });

  it("forwards a server's bot once main set its session: to that server alone, with its own token, in its own ids", async () => {
    const SERVER_TOKEN = "omb_sess_server-token-abcdefgh", OTHER = "sfeedbeef";
    const asked: Array<{ url: string; authorization: string | undefined }> = [];
    const server = createServer((req, res) => {
      asked.push({ url: req.url!, authorization: req.headers.authorization });
      if (req.url === "/api/bots/scout/soul") return void res.writeHead(200, { "content-type": "application/json" }).end("{}");
      if (req.url === "/api/bots/gone") return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ bot: scout }));
    });
    const serverUrl = await listen(server);
    try {
      let listener!: (event: { data?: unknown }) => void;
      listenPlacePort({ on: (_event, next) => { listener = next; } }, proxy);
      listener({ data: { type: "openmausbot:place-session", place: SERVER, origin: serverUrl, token: SERVER_TOKEN, name: "Mac mini" } });
      expect(proxy.hasSession(SERVER)).toBe(true);
      // Main's word that the person opened this bot here: until then, nothing of it is forwarded.
      expect(await codeOf(await ask(`/api/bots/${SERVER}%3Ascout`))).toBe("place_unsupported");
      listener({ data: { type: "openmausbot:place-bot", place: SERVER, bot: "scout" } });
      listener({ data: { type: "openmausbot:place-bot", place: SERVER, bot: "../x" } });

      const answer = await ask(`/api/bots/${SERVER}%3Ascout?messages=80`);
      expect(answer.status).toBe(200);
      const text = await answer.text();
      expect(text).not.toContain(SERVER_TOKEN);
      expect(text).not.toContain(serverUrl);
      const { bot } = JSON.parse(text);
      expect([bot.id, bot.threadId, bot.tasks[1].threadId]).toEqual([`${SERVER}:scout`, `${SERVER}:t1`, `${SERVER}:t2`]);
      expect(bot.messages[0].attachments[0].path).toBe(`${SERVER}--aa11-bb22.png`);
      expect(asked).toEqual([{ url: "/api/bots/scout?messages=80", authorization: `Bearer ${SERVER_TOKEN}` }]);
      // My Cloud was not asked, and its bot still goes to My Cloud with My Cloud's token.
      expect(seen).toEqual([]);
      expect((await ask("/api/bots/cloud%3Ascout")).status).toBe(200);
      expect(seen.map((one) => [one.url, one.authorization])).toEqual([["/api/bots/scout", `Bearer ${TOKEN}`]]);
      expect(asked).toHaveLength(1);

      // The same routes and no more, and a refusal names the server by the person's name for it.
      expect((await ask(`/api/bots/${SERVER}:scout/soul`)).status).toBe(200);
      const elsewhere = await ask(`/api/bots/${SERVER}:scout/computer/join`, { method: "POST", body: "{}" });
      expect(elsewhere.status).toBe(404);
      expect(await elsewhere.json()).toMatchObject({ code: "place_unsupported", errorKey: "serverError.place.unsupportedAt", errorParams: { place: "Mac mini" }, error: "This works on Mac mini's own page. Open it from the bot's menu." });
      expect(asked.map((one) => one.url)).toEqual(["/api/bots/scout?messages=80", "/api/bots/scout/soul"]);
      asked.splice(1);
      // Another server's key is still no place, and nobody but the app's window gets a word, the name included.
      expect(await codeOf(await ask(`/api/bots/${OTHER}:scout`))).toBe("place_unsupported");
      const stranger = await ask(`/api/bots/${SERVER}:scout`, {}, null);
      expect(stranger.status).toBe(404);
      expect(await stranger.text()).not.toContain("Mac mini");
      callerAuth = { kind: "loopback", scopes: [], companionDevice: "phone-1" };
      expect((await ask(`/api/bots/${SERVER}:scout`)).status).toBe(404);
      callerAuth = { kind: "loopback", scopes: [] };
      expect(asked).toHaveLength(1);

      // Main takes the session away: the key is no place again, at once.
      listener({ data: { type: "openmausbot:place-session", place: SERVER, token: null } });
      expect(proxy.hasSession(SERVER)).toBe(false);
      const after = await ask(`/api/bots/${SERVER}:scout`);
      expect(after.status).toBe(404);
      // A conversation still on screen is told about that server, never about My Cloud.
      expect(await after.json()).toMatchObject({ code: "place_unsupported", error: "This works on Mac mini's own page. Open it from the bot's menu." });
      expect(await (await ask(`/api/bots/${SERVER}:scout`, {}, null)).text()).not.toContain("Mac mini");
      expect(asked).toHaveLength(1);
      expect(proxy.hasSession()).toBe(true);

      // A session the server no longer takes (the person signed out there, or removed the device) is dropped at the
      // first refusal and never sent again; My Cloud's is left as it is.
      listener({ data: { type: "openmausbot:place-session", place: SERVER, origin: serverUrl, token: SERVER_TOKEN, name: "Mac mini" } });
      // The bots open there went with the session: main says them again with the new one.
      expect(await codeOf(await ask(`/api/bots/${SERVER}:gone`))).toBe("place_unsupported");
      listener({ data: { type: "openmausbot:place-bot", place: SERVER, bot: "gone" } });
      expect(await ask(`/api/bots/${SERVER}:gone`).then((gone) => gone.json())).toMatchObject({ code: "place_signin", errorKey: "serverError.place.signInAt", errorParams: { place: "Mac mini" } });
      expect(proxy.hasSession(SERVER)).toBe(false);
      expect(await codeOf(await ask(`/api/bots/${SERVER}:scout`))).toBe("place_unsupported");
      expect(asked.map((one) => one.url)).toEqual(["/api/bots/scout?messages=80", "/api/bots/gone"]);
      expect(proxy.hasSession()).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it("lists a server's models only through that server's own session, and drops the session it refuses", async () => {
    const SERVER_TOKEN = "omb_sess_server-token-abcdefgh";
    const asked: Array<{ url: string; authorization: string | undefined }> = [];
    let status = 200;
    const server = createServer((req, res) => {
      asked.push({ url: req.url!, authorization: req.headers.authorization });
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status === 200 ? { instances: [] } : { error: "unauthorized" }));
    });
    const serverUrl = await listen(server);
    try {
      // No session for the key: no place, and nothing asked of anyone. Nobody but the app's window either.
      expect([(await ask(`/api/places/${SERVER}/models`)).status, asked.length, seen.length]).toEqual([404, 0, 0]);
      proxy.setSession({ origin: serverUrl, token: SERVER_TOKEN, name: "Mac mini" }, SERVER);
      expect((await ask(`/api/places/${SERVER}/models`, {}, null)).status).toBe(404);
      expect(asked).toEqual([]);
      await ask(`/api/places/${SERVER}/models`);
      expect(asked).toEqual([{ url: "/api/instances", authorization: `Bearer ${SERVER_TOKEN}` }]);
      expect(seen).toEqual([]);
      status = 401;
      expect(await codeOf(await ask(`/api/places/${SERVER}/models`))).toBe("place_signin");
      expect(proxy.hasSession(SERVER)).toBe(false);
      expect((await ask(`/api/places/${SERVER}/models`)).status).toBe(404);
      expect(asked).toHaveLength(2);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it("makes a new bot on a server only through its own session, from the app's window, by name at most, and hands it back in the page's ids", async () => {
    const SERVER_TOKEN = "omb_sess_server-token-abcdefgh";
    const asked: Array<{ method: string; url: string; authorization: string | undefined; body: string }> = [];
    let status = 201;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        asked.push({ method: req.method!, url: req.url!, authorization: req.headers.authorization, body });
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status === 201 ? { bot: { id: "nova", threadId: "tn", name: "Nova" } } : { error: "unauthorized" }));
      });
    });
    const serverUrl = await listen(server);
    const make = (body: unknown = {}, init: RequestInit = {}, owner: string | null = OWNER) => ask(`/api/places/${SERVER}/bots`, { method: "POST", body: JSON.stringify(body), ...init }, owner);
    try {
      // No session for the key: refused, and nothing asked of any place.
      expect(await codeOf(await make())).toBe("place_unsupported");
      proxy.setSession({ origin: serverUrl, token: SERVER_TOKEN, name: "Mac mini" }, SERVER);
      // Anyone but the app's own window: refused before anything is read.
      expect((await make({}, {}, null)).status).toBe(404);
      expect((await make({}, {}, "x".repeat(43))).status).toBe(404);
      // Another site's page in the window, which the window's session would add the capability to.
      expect((await make({}, { headers: { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" } })).status).toBe(404);
      expect((await make({}, { headers: { origin: "http://127.0.0.1:1", "sec-fetch-site": "same-site" } })).status).toBe(404);
      callerAuth = { kind: "loopback", scopes: [], companionDevice: "phone-1" };
      expect((await make()).status).toBe(404);
      callerAuth = { kind: "loopback", scopes: [], trust: "service" };
      expect((await make()).status).toBe(404);
      callerAuth = { kind: "loopback", scopes: [] };
      // My Cloud's key never makes a bot here, with or without a session.
      expect(await codeOf(await ask("/api/places/cloud/bots", { method: "POST", body: "{}" }))).toBe("place_unsupported");
      // Only POST, only this path.
      for (const method of ["GET", "PUT", "PATCH", "DELETE"]) expect((await ask(`/api/places/${SERVER}/bots`, { method, ...(method === "GET" ? {} : { body: "{}" }) })).status, method).toBe(405);
      expect((await ask(`/api/places/${SERVER}/bots/nova`, { method: "POST", body: "{}" })).status).toBe(418);
      expect(await codeOf(await ask(`/api/bots/${SERVER}:nova`, { method: "PATCH", body: JSON.stringify({ name: "x" }) }))).toBe("place_unsupported");
      expect(await codeOf(await ask(`/api/bots/${SERVER}:nova`, { method: "DELETE" }))).toBe("place_unsupported");
      // Anything but a name is refused whole, never trimmed and sent.
      for (const body of [{ modelSelection: { instanceId: "claude", model: "x" } }, { name: "Nova", soul: "mine" }, { id: "nova-0000" }, { arriving: { team: { id: "personal-a", name: "A" } } },
        { useDefaults: false }, { settings: { cwd: "/" } }, { name: 7 }, { name: "n".repeat(81) }, ["name"], "Nova"]) {
        expect(await codeOf(await make(body)), JSON.stringify(body)).toBe("place_unsupported");
      }
      expect((await ask(`/api/places/${SERVER}/bots`, { method: "POST", body: "name=x", headers: { "content-type": "application/x-www-form-urlencoded" } })).status).toBe(415);
      expect(asked).toEqual([]);

      const made = await ask(`/api/places/${SERVER}/bots?x=${SERVER}%3Anova`, { method: "POST", body: "{}" });
      expect(made.status).toBe(201);
      const text = await made.text();
      expect(text).not.toContain(SERVER_TOKEN);
      expect(text).not.toContain(serverUrl);
      expect(JSON.parse(text).bot).toMatchObject({ id: `${SERVER}:nova`, threadId: `${SERVER}:tn`, name: "Nova" });
      expect(await (await make({ name: "Nova" })).json()).toMatchObject({ bot: { id: `${SERVER}:nova` } });
      // Exactly that server's POST /api/bots, with its own token, the body as it was asked, and no query.
      expect(asked).toEqual([
        { method: "POST", url: "/api/bots", authorization: `Bearer ${SERVER_TOKEN}`, body: "{}" },
        { method: "POST", url: "/api/bots", authorization: `Bearer ${SERVER_TOKEN}`, body: JSON.stringify({ name: "Nova" }) },
      ]);
      expect(seen).toEqual([]);
      // A session the server no longer takes goes at once.
      status = 401;
      expect(await codeOf(await make())).toBe("place_signin");
      expect(proxy.hasSession(SERVER)).toBe(false);
      expect(await codeOf(await make())).toBe("place_unsupported");
      expect(asked).toHaveLength(3);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it("keeps a place's name out of My Cloud's session and to a short line", () => {
    expect(parsePlaceSession({ type: "openmausbot:place-session", place: "cloud", origin: "https://mine.example", token: TOKEN, name: "Mine" })).toEqual({ origin: "https://mine.example", token: TOKEN });
    expect(parsePlaceSession({ type: "openmausbot:place-session", place: SERVER, origin: "http://127.0.0.1:4010", token: TOKEN, name: ` ${"n".repeat(200)} ` })).toEqual({ origin: "http://127.0.0.1:4010", token: TOKEN, name: "n".repeat(80) });
    expect(parsePlaceSession({ type: "openmausbot:place-session", place: SERVER, origin: "http://127.0.0.1:4010/path", token: TOKEN })).toBeUndefined();
  });

  it("ends My Cloud's session over the port as before", () => {
    let listener!: (event: { data?: unknown }) => void;
    listenPlacePort({ on: (_event, next) => { listener = next; } }, proxy);
    listener({ data: { type: "openmausbot:place-session", place: "cloud", token: null } });
    expect(proxy.hasSession()).toBe(false);
  });
});

describe("the model of a conversation opened in place", () => {
  const engines = {
    claudeSignIn: "terminal",
    instances: [
      {
        instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription", icon: { kind: "preset", preset: "anthropic" },
        url: "https://internal.example/v1", cliPath: "/home/app/.local/bin/claude", apiKey: "sk-ant-secret", managed: { organizationId: "org_1", organizationName: "Acme" },
        authentication: { method: "paste-code", signOut: true }, install: { command: "npm i -g claude" }, aiTest: "ok", trialCredit: "active",
        snapshot: { state: "available", authenticated: true, version: "2.1.300", billing: "subscription", account: { email: "person@example.com", organization: "Acme", plan: "max" }, update: { title: "Update", message: "Run it", command: "claude update" } },
        models: { default: "opus", options: [
          { id: "opus", label: "Claude Opus", effortLevels: ["low", "high", "bogus"], local: { size: 1 }, pricing: { input: 1 } },
          { id: "sonnet", label: "Claude Sonnet", provider: "Anthropic", variants: [{ id: "fast", label: "Fast", secret: "x" }] },
          { id: "sonnet-old", label: "Claude Sonnet Old", older: true },
          { id: "blocked", label: "Blocked", orgBlocked: true },
        ] },
        capabilities: { effortLevels: ["low", "medium", "high"], computerMcp: true, images: true },
      },
      { instanceId: "codex", driverKind: "codex", displayName: "person@example.com", snapshot: { state: "available", authenticated: false, account: { email: "person@example.com" } }, models: { default: "gpt", options: [{ id: "gpt", label: "GPT" }] } },
      { instanceId: "grok", driverKind: "grok", displayName: "Grok", snapshot: { state: "unavailable", reason: "not installed" }, models: { default: "g", options: [{ id: "g", label: "G" }] } },
      { instanceId: "managed", driverKind: "codex", displayName: "Managed", policy: { organizationName: "Acme", reason: "off" }, snapshot: { state: "available", authenticated: true }, models: { default: "m", options: [{ id: "m", label: "M" }] } },
    ],
  };
  const listEngines = () => {
    answerWith = (req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.url === "/api/instances" ? engines : { ok: true }));
  };

  it("lists the place's ready engines by name only: no account, plan, key, address, CLI path, sign-in or update of the place", async () => {
    listEngines();
    const answer = await ask("/api/places/cloud/models?fresh=1&x=cloud%3Ascout");
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(JSON.parse(text)).toEqual({ instances: [{
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription", icon: { kind: "preset", preset: "anthropic" },
      snapshot: { state: "available", authenticated: true },
      models: { default: "opus", options: [
        { id: "opus", label: "Claude Opus", effortLevels: ["low", "high"] },
        { id: "sonnet", label: "Claude Sonnet", provider: "Anthropic", variants: [{ id: "fast", label: "Fast" }] },
        { id: "sonnet-old", label: "Claude Sonnet Old", older: true },
      ] },
      capabilities: { effortLevels: ["low", "medium", "high"] },
    }] });
    for (const secret of ["person@example.com", "sk-ant", "internal.example", ".local/bin", "Acme", "max", "claude update", "terminal", "paste-code", TOKEN, cloudUrl]) expect(text).not.toContain(secret);
    // The place is asked for its list as it stands: never a fresh scan, and nothing the page put in the query.
    expect(seen).toEqual([{ method: "GET", url: "/api/instances", authorization: `Bearer ${TOKEN}`, body: "" }]);
  });

  it("reads it as background work when the page says so, and only ever reads", async () => {
    listEngines();
    await ask("/api/places/cloud/models", { headers: { "x-omb-background": "1" } });
    expect(seen[0]).toMatchObject({ url: "/api/instances", background: "1" });
    seen.length = 0;
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) expect((await ask("/api/places/cloud/models", { method, body: JSON.stringify({ instanceId: "claude" }) })).status).toBe(405);
    expect(seen).toEqual([]);
  });

  it("answers the app's own window only, for a place it holds a session for", async () => {
    listEngines();
    expect((await ask("/api/places/cloud/models", {}, null)).status).toBe(404);
    expect((await ask("/api/places/cloud/models", {}, "x".repeat(43))).status).toBe(404);
    callerAuth = { kind: "loopback", scopes: [], companionDevice: "phone-1" };
    expect((await ask("/api/places/cloud/models")).status).toBe(404);
    callerAuth = { kind: "loopback", scopes: [] };
    expect(await codeOf(await ask("/api/places/s0123abcd/models"))).toBe("place_unsupported");
    expect((await ask("/api/places/elsewhere/models")).status).toBe(418);
    proxy.setSession(null);
    expect(await codeOf(await ask("/api/places/cloud/models"))).toBe("place_closed");
    expect(seen).toEqual([]);
  });

  it("says a sleeping place, one that can't be reached and one whose answer is no list, so the page keeps its plain pill", async () => {
    answerWith = (_req, res) => res.writeHead(503, { "content-type": "application/json", "x-omb-cloud-power": "asleep" }).end("{}");
    expect(await codeOf(await ask("/api/places/cloud/models"))).toBe("place_asleep");
    answerWith = (_req, res) => res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    expect(await codeOf(await ask("/api/places/cloud/models"))).toBe("place_unsupported");
    answerWith = (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ engines: [] }));
    expect(await codeOf(await ask("/api/places/cloud/models"))).toBe("place_unsupported");
    answerWith = (_req, res) => res.writeHead(401, { "content-type": "application/json" }).end("{}");
    expect(await codeOf(await ask("/api/places/cloud/models"))).toBe("place_signin");
    proxy.setSession({ origin: "http://127.0.0.1:9", token: TOKEN });
    expect(await codeOf(await ask("/api/places/cloud/models"))).toBe("place_offline");
  });

  it("sets the conversation's model by its own settings route, the engine's id as the place knows it, and no other setting of the bot", async () => {
    const picked = { modelSelection: { instanceId: "claude", model: "sonnet", effort: "high" } };
    expect((await ask("/api/bots/cloud%3Ascout/tasks/cloud%3At1", { method: "PATCH", body: JSON.stringify(picked) })).status).toBe(200);
    expect(seen).toEqual([{ method: "PATCH", url: "/api/bots/scout/tasks/t1", authorization: `Bearer ${TOKEN}`, body: JSON.stringify(picked) }]);
    seen.length = 0;
    for (const [method, path] of [
      ["PUT", "/api/bots/cloud%3Ascout"], ["PATCH", "/api/bots/cloud%3Ascout/model"],
      ["POST", "/api/bots/cloud%3Ascout/instances"], ["GET", "/api/bots/cloud%3Ascout/instances"],
    ] as const) expect(await codeOf(await ask(path, { method, ...(method === "GET" ? {} : { body: JSON.stringify(picked) }) }))).toBe("place_unsupported");
    // The place's engines themselves are this computer's own routes here: nothing of the place's is reached by them.
    for (const path of ["/api/instances", "/api/instances/claude/refresh-models", "/api/places/cloud/instances", "/api/places/cloud/models/claude"]) expect((await ask(path, { method: "POST", body: "{}" })).status).toBe(418);
    expect(seen).toEqual([]);
  });
});

describe("what the panel of a bot open in place reads of its place", () => {
  const routines = { routines: [{ id: "r1", botId: "scout", title: "Flats" }, { id: "r2", botId: "ledger", title: "Books" }], runs: [{ id: "u1", routineId: "r1" }, { id: "u2", routineId: "r2" }], runLimits: { max: 3 } };
  beforeEach(() => {
    answerWith = (req, res) => {
      const reply = (body: unknown) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.url === "/api/skills-library/rough-cut") return reply({ text: "# Rough cut", path: "/data/skills/rough-cut/SKILL.md" });
      if (req.url === "/api/connectors/connected") return reply({ configured: true, credentialStore: "ok", inventoryComplete: true, services: { gmail: { connected: true, accounts: [{ id: "ca_1", alias: "work", status: "ACTIVE", token: "secret-token" }], apiKey: "k" } } });
      if (req.url?.startsWith("/api/routines")) return reply(req.method === "GET" ? routines : { routine: { id: "r1", botId: "scout" } });
      reply({ ok: true });
    };
  });

  it("cuts a library skill and the connected apps to what the panel draws", async () => {
    expect(await (await ask("/api/places/cloud/skills-library/rough-cut")).json()).toEqual({ text: "# Rough cut" });
    expect(await codeOf(await ask("/api/places/cloud/skills-library/rough-cut", { method: "PATCH", body: JSON.stringify({ enabled: true }) }))).toBe("place_unsupported");
    const apps = await ask("/api/places/cloud/connected-apps");
    const text = await apps.text();
    expect(text).not.toContain("secret-token");
    expect(JSON.parse(text)).toEqual({ configured: true, credentialStore: "ok", inventoryComplete: true, services: { gmail: { connected: true, accounts: [{ id: "ca_1", alias: "work", status: "ACTIVE" }] } } });
    expect(seen.map(({ method, url, authorization }) => `${method} ${url} ${authorization}`)).toEqual([`GET /api/skills-library/rough-cut Bearer ${TOKEN}`, `GET /api/connectors/connected Bearer ${TOKEN}`]);
  });

  it("lists, makes, changes and runs only the routines of a bot open here", async () => {
    const listed = await (await ask("/api/places/cloud/routines?bot=cloud%3Ascout&since=5")).json();
    expect(listed).toEqual({ routines: [{ id: "r1", botId: "cloud:scout", title: "Flats" }], runs: [{ id: "u1", routineId: "r1" }], runLimits: { max: 3 } });
    expect(await codeOf(await ask("/api/places/cloud/routines?bot=cloud%3Aledger"))).toBe("place_unsupported");
    expect((await ask("/api/places/cloud/routines", { method: "POST", body: JSON.stringify({ botId: "cloud:scout", title: "Trains", groupId: null }) })).status).toBe(200);
    for (const body of [{ botId: "cloud:ledger", title: "x" }, { title: "x" }, { botId: "ledger" }, { botId: "cloud:scout", groupId: "g1" }]) {
      expect(await codeOf(await ask("/api/places/cloud/routines", { method: "POST", body: JSON.stringify(body) })), JSON.stringify(body)).toBe("place_unsupported");
    }
    expect((await ask("/api/places/cloud/routines/r1", { method: "PATCH", body: JSON.stringify({ enabled: false }) })).status).toBe(200);
    expect((await ask("/api/places/cloud/routines/r1/run", { method: "POST", body: "{}" })).status).toBe(200);
    expect((await ask("/api/places/cloud/routines/r1", { method: "DELETE" })).status).toBe(200);
    // Another bot's routine, or one that moves to another bot, is refused once the place's own list says whose it is.
    expect(await codeOf(await ask("/api/places/cloud/routines/r2", { method: "PATCH", body: JSON.stringify({ enabled: false }) }))).toBe("place_unsupported");
    expect(await codeOf(await ask("/api/places/cloud/routines/r1", { method: "PATCH", body: JSON.stringify({ botId: "cloud:ledger" }) }))).toBe("place_unsupported");
    expect(seen.filter(({ method }) => method !== "GET").map(({ method, url, body }) => `${method} ${url} ${body}`)).toEqual([
      `POST /api/routines ${JSON.stringify({ botId: "scout", title: "Trains", groupId: null })}`, `PATCH /api/routines/r1 ${JSON.stringify({ enabled: false })}`, "POST /api/routines/r1/run {}", "DELETE /api/routines/r1 ",
    ]);
  });

  it("hands a Run now's own args to the place as the page wrote them, and an empty body for one that has none", async () => {
    const args = { env: "staging", threadId: "cloud:someone-elses" };
    expect((await ask("/api/places/cloud/routines/r1/run", { method: "POST", body: JSON.stringify({ args }) })).status).toBe(200);
    expect((await ask("/api/places/cloud/routines/r1/run", { method: "POST" })).status).toBe(200);
    expect(seen.filter(({ method }) => method !== "GET").map(({ method, url, body }) => `${method} ${url} ${body}`)).toEqual([
      `POST /api/routines/r1/run ${JSON.stringify({ args })}`, "POST /api/routines/r1/run {}",
    ]);
  });

  it("answers nothing of a place with no bot open here, and nobody but the app's window", async () => {
    expect(await codeOf(await ask("/api/places/cloud/skills-library/rough-cut", {}, null))).toBe("place_unsupported");
    proxy.setSession(null);
    proxy.setSession({ origin: cloudUrl, token: TOKEN });
    for (const path of ["/api/places/cloud/skills-library/rough-cut", "/api/places/cloud/connected-apps", "/api/places/cloud/routines?bot=cloud%3Ascout"]) expect(await codeOf(await ask(path)), path).toBe("place_unsupported");
    expect(seen).toEqual([]);
  });
});
