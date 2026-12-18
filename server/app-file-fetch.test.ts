import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { fetchStagedFile, publicOnlyLookup } from "./app-file-fetch.ts";

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "app-file-fetch-"));
  dirs.push(dir);
  return dir;
}

async function serve(handler: RequestListener): Promise<{ origin: string; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => { hits.push(req.url ?? ""); handler(req, res); });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits };
}

const resolver = (addresses: string[]) => (_host: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, found: Array<{ address: string; family: number }>) => void) =>
  callback(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));

function lookupOnce(addresses: string[], all: boolean): Promise<{ error: (Error & { code?: string }) | null; address: unknown }> {
  return new Promise((resolve) => {
    (publicOnlyLookup(resolver(addresses)) as unknown as (host: string, options: { all: boolean }, callback: (error: Error | null, address: unknown) => void) => void)(
      "temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", { all }, (error, address) => resolve({ error: error as never, address }));
  });
}

describe("publicOnlyLookup", () => {
  it.each([["127.0.0.1"], ["10.0.0.5"], ["192.168.1.2"], ["169.254.169.254"], ["::1"], ["fd00::1"], ["100.64.0.1"]])("refuses a name that resolves to %s", async (address) => {
    for (const all of [true, false]) {
      const { error } = await lookupOnce([address], all);
      expect(error?.code).toBe("ENOTPUBLIC");
    }
  });

  it("refuses the whole name when any address it gives is not public (one rebinding answer among public ones)", async () => {
    expect((await lookupOnce(["93.184.216.34", "127.0.0.1"], true)).error?.code).toBe("ENOTPUBLIC");
  });

  it("answers public addresses in the form the connector asked for", async () => {
    expect(await lookupOnce(["93.184.216.34"], true)).toEqual({ error: null, address: [{ address: "93.184.216.34", family: 4 }] });
    expect(await lookupOnce(["93.184.216.34"], false)).toEqual({ error: null, address: "93.184.216.34" });
  });
});

describe("fetchStagedFile", () => {
  const options = (origin: string | null, more: Partial<Parameters<typeof fetchStagedFile>[2]> = {}) => ({ maxBytes: 1_000, timeoutMs: 20_000, loopbackOrigin: origin, ...more });

  it("never connects to a storage name that resolves to this machine, and leaves no file", async () => {
    const target = join(folder(), "f.part");
    const url = new URL("https://temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/f.pdf?X-Amz-Signature=canary");
    const result = await fetchStagedFile(url, target, options(null, { resolve: resolver(["127.0.0.1"]) }));
    expect(result).toEqual({ ok: false, why: "not-public" });
    expect(existsSync(target)).toBe(false);
  });

  it("refuses plain http, another port and a sign-in in the link before any request", async () => {
    const { origin, hits } = await serve((_req, res) => res.end("x"));
    const target = join(folder(), "f.part");
    for (const link of [`${origin}/f`, "https://storage.composio.dev:8443/f", "https://user:pass@storage.composio.dev/f", "http://storage.composio.dev/f"]) {
      expect(await fetchStagedFile(new URL(link), target, options(null))).toEqual({ ok: false, why: "not-allowed" });
    }
    expect(hits).toEqual([]);
    expect(existsSync(target)).toBe(false);
  });

  it("saves a whole file from the loopback service's own origin (development and tests)", async () => {
    const { origin } = await serve((_req, res) => { res.setHeader("content-type", "application/pdf"); res.end("%PDF-1.7 fixture"); });
    const target = join(folder(), "f.part");
    expect(await fetchStagedFile(new URL(`${origin}/f.pdf`), target, options(origin))).toEqual({ ok: true, bytes: 16, contentType: "application/pdf",
      sha256: createHash("sha256").update("%PDF-1.7 fixture").digest("hex") });
    expect(readFileSync(target, "utf8")).toBe("%PDF-1.7 fixture");
  });

  it("stops a file larger than the limit, whatever length it declares, and leaves nothing", async () => {
    const { origin } = await serve((req, res) => {
      if (req.url === "/declared") { res.setHeader("content-length", "5000"); res.end("x".repeat(5000)); return; }
      // Declares nothing (chunked) and sends more than the limit.
      res.write("y".repeat(800));
      res.end("y".repeat(800));
    });
    const dir = folder();
    for (const path of ["/declared", "/chunked"]) {
      const target = join(dir, `${path.slice(1)}.part`);
      expect(await fetchStagedFile(new URL(`${origin}${path}`), target, options(origin))).toEqual({ ok: false, why: "too-large" });
      expect(existsSync(target)).toBe(false);
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never follows a redirect, and says the storage refused an error answer", async () => {
    const { origin, hits } = await serve((req, res) => {
      if (req.url === "/moved") { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }); res.end(); return; }
      res.writeHead(403); res.end("AccessDenied");
    });
    const target = join(folder(), "f.part");
    expect(await fetchStagedFile(new URL(`${origin}/moved`), target, options(origin))).toEqual({ ok: false, why: "redirected" });
    expect(await fetchStagedFile(new URL(`${origin}/denied`), target, options(origin))).toEqual({ ok: false, why: "refused" });
    expect(hits).toEqual(["/moved", "/denied"]);
    expect(existsSync(target)).toBe(false);
  });

  it("gives up on a download past its time and on the caller's stop, removing what was written", async () => {
    const { origin } = await serve((_req, res) => { res.write("partial"); /* never ends */ });
    const dir = folder();
    const slow = join(dir, "slow.part");
    expect(await fetchStagedFile(new URL(`${origin}/slow`), slow, options(origin, { timeoutMs: 1_000 }))).toEqual({ ok: false, why: "too-slow" });
    const stop = new AbortController();
    const stopped = join(dir, "stopped.part");
    const pending = fetchStagedFile(new URL(`${origin}/stopped`), stopped, options(origin, { signal: stop.signal }));
    setTimeout(() => stop.abort(), 1_000);
    expect(await pending).toEqual({ ok: false, why: "aborted" });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never writes over a file already at the target", async () => {
    const { origin } = await serve((_req, res) => res.end("new"));
    const target = join(folder(), "f.part");
    writeFileSync(target, "kept");
    expect(await fetchStagedFile(new URL(`${origin}/f`), target, options(origin))).toMatchObject({ ok: false });
    expect(readFileSync(target, "utf8")).toBe("kept");
  });
});
