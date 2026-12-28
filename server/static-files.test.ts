import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, request, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { serveStatic } from "./static-files.ts";

const gzipCalls = vi.hoisted(() => ({ count: 0, fail: false, held: null as null | (() => void)[] }));
vi.mock("node:zlib", async (original) => {
  const zlib = await original<typeof import("node:zlib")>();
  const gzip = (data: Buffer, done: (error: Error | null, zipped: Buffer) => void) => {
    gzipCalls.count += 1;
    if (gzipCalls.fail) done(new Error("no memory"), Buffer.alloc(0));
    else if (gzipCalls.held) gzipCalls.held.push(() => zlib.gzip(data, done));
    else zlib.gzip(data, done);
  };
  return { ...zlib, default: { ...zlib, gzip }, gzip };
});

const dir = mkdtempSync(join(tmpdir(), "omb-static-"));
writeFileSync(join(dir, "index.html"), "app");
writeFileSync(join(dir, "rail.html"), "rail");
writeFileSync(join(dir, "point.html"), "point");
mkdirSync(join(dir, "assets"));
writeFileSync(join(dir, "assets", "rail-1a2b.js"), "js");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function get(path: string, staticDir: string = dir, headers: Record<string, string> = {}) {
  const answer: { status?: number; headers: Record<string, string | number>; body?: string } = { headers: {} };
  const res = {
    writeHead(status: number, h: Record<string, string | number>) { answer.status = status; answer.headers = h; return res; },
    end(data?: Buffer) { answer.body = data === undefined ? undefined : String(data); },
    getHeader: () => undefined,
  } as unknown as ServerResponse;
  return { served: serveStatic(res, path, staticDir, { headers } as unknown as IncomingMessage), ...answer };
}

describe("serveStatic", () => {
  it("answers the window's rail with its own small page, never cached", () => {
    const rail = get("/rail");
    expect(rail.body).toBe("rail");
    expect(rail.headers).toMatchObject({ "content-type": "text/html", "cache-control": "no-cache", "x-frame-options": "DENY" });
    expect(rail.headers.etag).toMatch(/^W\/"/);
    expect(rail.headers["content-length"]).toBe(4);
  });

  it("answers the Point and ask input page, never cached or framed", () => {
    const point = get("/point");
    expect(point.body).toBe("point");
    expect(point.headers).toMatchObject({ "content-type": "text/html", "cache-control": "no-cache", "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
  });

  it("answers the app's paths with the app, and keeps hashed assets for good", () => {
    expect(get("/").body).toBe("app");
    expect(get("/settings").body).toBe("app");
    expect(get("/rail/more").body).toBe("app");
    expect(get("/assets/rail-1a2b.js").headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("returns 304 Not Modified when If-None-Match matches the current ETag, and refreshes after file updates", () => {
    const first = get("/");
    expect(first.status).toBe(200);
    const etag = String(first.headers.etag);

    const notModified = get("/", dir, { "if-none-match": etag });
    expect(notModified.served).toBe(true);
    expect(notModified.status).toBe(304);
    expect(notModified.body).toBeUndefined();
    expect(notModified.headers["cache-control"]).toBe("no-cache");

    const file = join(dir, "index.html");
    writeFileSync(file, "app-v2");
    const future = new Date(Date.now() + 5_000);
    utimesSync(file, future, future);

    const updated = get("/", dir, { "if-none-match": etag });
    expect(updated.status).toBe(200);
    expect(updated.body).toBe("app-v2");
    expect(updated.headers.etag).not.toBe(etag);
  });
});

describe("serveStatic over a network", () => {
  const site = mkdtempSync(join(tmpdir(), "omb-static-gzip-"));
  const put = (name: string, body: string | Buffer, at = new Date()) => {
    writeFileSync(join(site, name), body);
    utimesSync(join(site, name), at, at);
  };
  const text = (seed: string, lines = 400) => Array.from({ length: lines }, (_, i) => `export const ${seed}${i} = "${seed} ünïcode ${i}";`).join("\n");
  const APP = text("app");
  const PAGE = `<!doctype html><title>App</title>${text("page")}`;
  /** What a proxy on this machine, such as `tailscale serve`, adds: the browser itself is elsewhere. */
  const REMOTE = { "x-forwarded-for": "100.64.0.7", "accept-encoding": "gzip, deflate" };
  let server: Server;
  let gateway: Server;
  const gatewayPath = process.platform === "win32" ? `\\\\.\\pipe\\omb-static-${process.pid}` : join(site, "http.sock");
  let answered: ServerResponse[] = [];

  beforeAll(async () => {
    mkdirSync(join(site, "assets"));
    put("index.html", PAGE);
    put("assets/app-1a2b.js", APP);
    for (const [name, type] of [["a.css", "a"], ["a.svg", "b"], ["a.json", "c"], ["a.webmanifest", "d"], ["a.txt", "e"]]) put(name, text(type));
    for (const name of ["a.png", "a.webp", "a.woff2", "a.mp4", "a.ico"]) put(name, text("binary"));
    put("small.js", "x".repeat(1023));
    const handle = (req: IncomingMessage, res: ServerResponse) => {
      answered.push(res);
      if (req.url === "/vary.json") res.setHeader("vary", "Origin");
      serveStatic(res, req.url === "/vary.json" ? "/a.json" : req.url!, site, req);
    };
    server = createServer(handle);
    gateway = createServer(handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => gateway.listen(gatewayPath, resolve));
  });
  beforeEach(() => { gzipCalls.count = 0; gzipCalls.fail = false; gzipCalls.held = null; answered = []; });
  afterAll(async () => {
    await Promise.all([server, gateway].map((each) => new Promise((resolve) => each.close(resolve))));
    rmSync(site, { recursive: true, force: true });
  });

  const address = () => ({ host: "127.0.0.1", port: (server.address() as { port: number }).port });
  const fetchRaw = (path: string, headers: Record<string, string> = REMOTE, to: object = address()) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      request({ ...to, path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }).on("error", reject).end();
    });

  it("sends a remote browser a third of the bytes or fewer, with the same headers otherwise", async () => {
    const raw = await fetchRaw("/assets/app-1a2b.js", { "x-forwarded-for": "100.64.0.7" });
    const zipped = await fetchRaw("/assets/app-1a2b.js");
    expect(raw.headers["content-encoding"]).toBeUndefined();
    expect(raw.body.toString()).toBe(APP);
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(zipped.body).toString()).toBe(APP);
    expect(zipped.body.length * 3).toBeLessThan(raw.body.length);
    for (const reply of [raw, zipped]) {
      expect(reply.headers.vary).toBe("Accept-Encoding");
      expect(Number(reply.headers["content-length"])).toBe(reply.body.length);
      expect(reply.headers).toMatchObject({ "content-type": "text/javascript", "cache-control": "public, max-age=31536000, immutable" });
    }
  });

  it.each(["/a.css", "/a.svg", "/a.json", "/a.webmanifest", "/a.txt", "/"])("gzips %s", async (path) => {
    expect((await fetchRaw(path)).headers["content-encoding"]).toBe("gzip");
  });

  it.each(["/a.png", "/a.webp", "/a.woff2", "/a.mp4", "/a.ico", "/small.js"])("leaves %s as it is", async (path) => {
    const reply = await fetchRaw(path);
    expect(reply.headers["content-encoding"]).toBeUndefined();
    expect(reply.headers.vary).toBeUndefined();
  });

  it.each([
    ["gzip;q=0", undefined], ["*", "gzip"], ["*;q=0", undefined], ["gzip;q=0, *", undefined], ["br", undefined], ["br, gzip;q=0.1", "gzip"],
  ])("answers Accept-Encoding %s with %s", async (accept, encoding) => {
    const reply = await fetchRaw("/assets/app-1a2b.js", { ...REMOTE, "accept-encoding": accept });
    expect(reply.headers["content-encoding"]).toBe(encoding);
    expect(reply.headers.vary).toBe("Accept-Encoding");
  });

  it("spends no zlib on this machine's own window or on a gateway that compresses for itself", async () => {
    put("local.js", text("local"));
    const local = await fetchRaw("/local.js", { "accept-encoding": "gzip" });
    const viaGateway = await fetchRaw("/local.js", REMOTE, { socketPath: gatewayPath });
    for (const reply of [local, viaGateway]) {
      expect(reply.headers["content-encoding"]).toBeUndefined();
      expect(reply.body.toString()).toBe(text("local"));
    }
    expect(gzipCalls.count).toBe(0);
  });

  it("leaves a file raw for a Caddy that forwards over TCP, and not for another proxy", async () => {
    const viaCaddy = await fetchRaw("/a.css", { ...REMOTE, via: "1.1 Caddy" });
    expect(viaCaddy.headers["content-encoding"]).toBeUndefined();
    expect(viaCaddy.body.toString()).toBe(text("a"));
    expect((await fetchRaw("/a.css", { ...REMOTE, via: "1.1 other" })).headers["content-encoding"]).toBe("gzip");
  });

  it("adds to a Vary that is already set", async () => {
    expect((await fetchRaw("/vary.json")).headers.vary).toBe("Origin, Accept-Encoding");
  });

  it("keeps the page's security headers, for the app's paths too", async () => {
    for (const path of ["/", "/settings", "/assets/gone-9z.js"]) {
      const page = await fetchRaw(path);
      expect(gunzipSync(page.body).toString()).toBe(PAGE);
      expect(page.headers).toMatchObject({ "content-type": "text/html", "content-encoding": "gzip", "cache-control": "no-cache", "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
    }
  });

  it("answers 304 to a browser that kept either form, without compressing", async () => {
    put("tagged.js", text("tagged"));
    const etag = String((await fetchRaw("/tagged.js", {})).headers.etag);
    expect(etag).toMatch(/^W\//);
    const notModified = await fetchRaw("/tagged.js", { ...REMOTE, "if-none-match": etag });
    expect(gzipCalls.count).toBe(0);
    expect(notModified).toMatchObject({ status: 304, headers: { etag, vary: "Accept-Encoding" } });
    expect(notModified.headers["content-encoding"]).toBeUndefined();
    expect(notModified.body.length).toBe(0);
    const zipped = await fetchRaw("/tagged.js");
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect((await fetchRaw("/tagged.js", { "if-none-match": String(zipped.headers.etag) })).status).toBe(304);
  });

  it("ignores Range, as it does for the raw file", async () => {
    for (const headers of [{ range: "bytes=0-9" }, { ...REMOTE, range: "bytes=0-9" }]) {
      const reply = await fetchRaw("/assets/app-1a2b.js", headers);
      expect(reply.status).toBe(200);
      expect(reply.headers["content-range"]).toBeUndefined();
      expect(Number(reply.headers["content-length"])).toBe(reply.body.length);
    }
  });

  it("compresses a file once for visitors who arrive together and later", async () => {
    put("shared.js", text("shared"));
    const together = await Promise.all(Array.from({ length: 8 }, () => fetchRaw("/shared.js")));
    await fetchRaw("/shared.js");
    expect(together.every((reply) => gunzipSync(reply.body).toString() === text("shared"))).toBe(true);
    expect(gzipCalls.count).toBe(1);
  });

  it("never serves the gzipped form of a file that has changed", async () => {
    put("live.js", text("before"), new Date(1_700_000_000_000));
    const before = await fetchRaw("/live.js");
    put("live.js", text("after!"), new Date(1_700_000_001_000));
    const after = await fetchRaw("/live.js", { ...REMOTE, "if-none-match": String(before.headers.etag) });
    expect(after.status).toBe(200);
    expect(gunzipSync(after.body).toString()).toBe(text("after!"));
    expect(after.headers.etag).not.toBe(before.headers.etag);
  });

  it("keeps a bounded amount of gzipped files, dropping the ones unused longest", async () => {
    // Base64 of random bytes gzips back to about the bytes: four of five megabytes pass the sixteen that are kept.
    for (let i = 0; i < 4; i++) put(`big${i}.js`, randomBytes(5 * 1024 * 1024).toString("base64"));
    for (let i = 0; i < 4; i++) await fetchRaw(`/big${i}.js`);
    expect(gzipCalls.count).toBe(4);
    await fetchRaw("/big3.js");
    expect(gzipCalls.count).toBe(4);
    await fetchRaw("/big0.js");
    expect(gzipCalls.count).toBe(5);
  });

  const holdGzips = () => {
    const held: (() => void)[] = [];
    gzipCalls.held = held;
    const release = () => { gzipCalls.held = null; for (const run of held.splice(0)) run(); };
    onTestFinished(release);
    return { held, release };
  };

  it("sends a file raw while sixteen megabytes are being compressed, and gzipped again afterwards", async () => {
    const megabytes = (n: number) => "x".repeat(n * 1024 * 1024);
    for (const [name, size] of [["wide0.js", 8], ["wide1.js", 7], ["wide2.js", 2]] as const) put(name, megabytes(size));
    const { held, release } = holdGzips();
    const pending = ["/wide0.js", "/wide1.js"].map((path) => fetchRaw(path));
    await vi.waitFor(() => expect(held).toHaveLength(2));
    const past = await fetchRaw("/wide2.js");
    expect(past.headers["content-encoding"]).toBeUndefined();
    expect(past.headers.vary).toBe("Accept-Encoding");
    expect(past.body.toString()).toBe(megabytes(2));
    expect(gzipCalls.count).toBe(2);
    release();
    for (const reply of await Promise.all(pending)) expect(reply.headers["content-encoding"]).toBe("gzip");
    expect((await fetchRaw("/wide2.js")).headers["content-encoding"]).toBe("gzip");
  });

  it("sends a file raw while 256 others are being compressed", async () => {
    for (let i = 0; i < 257; i++) put(`many${i}.js`, text("many", 40));
    const { held, release } = holdGzips();
    const pending: ReturnType<typeof fetchRaw>[] = [];
    // Windows refuses connections past a listener's backlog, about 200 at once.
    while (pending.length < 256) {
      for (let i = 0; i < 32; i++) pending.push(fetchRaw(`/many${pending.length}.js`));
      await vi.waitFor(() => expect(held).toHaveLength(pending.length), { timeout: 5_000 });
    }
    expect((await fetchRaw("/many256.js")).headers["content-encoding"]).toBeUndefined();
    release();
    await Promise.all(pending);
    expect((await fetchRaw("/many256.js")).headers["content-encoding"]).toBe("gzip");
  });

  it("keeps the newer version when the older one finishes compressing last", async () => {
    put("raced.js", text("before"), new Date(1_700_000_000_000));
    const { held, release } = holdGzips();
    const older = fetchRaw("/raced.js");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    gzipCalls.held = null;
    put("raced.js", text("after!"), new Date(1_700_000_001_000));
    const newer = await fetchRaw("/raced.js");
    release();
    const late = await older;
    expect(late.headers["content-encoding"]).toBeUndefined();
    expect(late.headers).toMatchObject({ etag: newer.headers.etag, vary: "Accept-Encoding" });
    expect(late.body.toString()).toBe(text("after!"));
    expect(gunzipSync((await fetchRaw("/raced.js")).body).toString()).toBe(text("after!"));
    expect(gzipCalls.count).toBe(2);
  });

  it("closes the connection when the file is gone before it is compressed", async () => {
    put("gone.js", text("gone"));
    const { held, release } = holdGzips();
    const reply = fetchRaw("/gone.js");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    rmSync(join(site, "gone.js"));
    release();
    await expect(reply).rejects.toThrow();
    expect(answered[0].destroyed).toBe(true);
  });

  it("compresses a file once however its name is capitalised", async ({ skip }) => {
    put("cased.js", text("cased"));
    if (!existsSync(join(site, "CASED.js"))) skip("this disk tells upper from lower case");
    for (const path of ["/cased.js", "/CASED.js", "/Cased.js"]) expect((await fetchRaw(path)).headers["content-encoding"]).toBe("gzip");
    expect(gzipCalls.count).toBe(1);
  });

  it("outlives a browser that leaves while its file is compressed, and answers the next one", async () => {
    put("left.js", text("left", 20_000));
    await new Promise<void>((resolve) => {
      const leaving = request({ ...address(), path: "/left.js", headers: REMOTE, agent: false });
      leaving.on("error", () => {}).on("close", resolve).end();
      server.once("request", () => leaving.destroy());
    });
    expect(gunzipSync((await fetchRaw("/left.js")).body).toString()).toBe(text("left", 20_000));
    expect(gzipCalls.count).toBe(1);
  });

  it("sends the file raw when compressing fails, and tries again next time", async () => {
    put("fails.js", text("fails"));
    gzipCalls.fail = true;
    for (const reply of await Promise.all([fetchRaw("/fails.js"), fetchRaw("/fails.js")])) {
      expect(reply.headers["content-encoding"]).toBeUndefined();
      expect(reply.body.toString()).toBe(text("fails"));
    }
    gzipCalls.fail = false;
    expect((await fetchRaw("/fails.js")).headers["content-encoding"]).toBe("gzip");
  });
});
