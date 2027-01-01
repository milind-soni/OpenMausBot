import { EventEmitter } from "node:events";
import { createPointConsent } from "./room-speech-consent.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http, { createServer } from "node:http";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  DESKTOP_COMPANION_FIELD,
  pointTransport,
  MANAGED_COMPANION_HOST_SUFFIXES,
  NEXT_MANAGED_COMPANION_HOST_SUFFIX,
  desktopCompanionAccess,
  desktopCompanionRendererArguments,
  desktopCompanionProxyTarget,
  normalizeTailscaleCompanionEndpoint,
  normalizeDesktopCompanionEndpoint,
  pairDesktopCompanion,
  pairedDesktopSession,
  proxyDesktopCompanionApi,
  proxyDesktopCompanionUpgrade,
  startDesktopCompanionRelay,
  withDesktopCompanionAccess,
  withoutDesktopCompanionAccess,
} from "./desktop-companion-client.mjs";

const token = `omb_${"a".repeat(43)}`;
// The one opaque label the control plane puts in front of a managed domain.
const LABEL = "c-0123456789abcdef0123456789abcdef";
const deviceId = "123e4567-e89b-12d3-a456-426614174000";
const access = {
  endpoint: "http://host.example-tailnet.ts.net:8810",
  token,
  deviceId,
  serverName: "Office computer",
};

const servers = [];
const sockets = [];
const tempDirs = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("desktop companion endpoint", () => {
  it("preserves the local-origin boundary while marking companion client mode", () => {
    expect(desktopCompanionRendererArguments("http://127.0.0.1:8799", null)).toEqual([
      "--omb-local-origin=http://127.0.0.1:8799",
    ]);
    expect(desktopCompanionRendererArguments("http://127.0.0.1:8798", access)).toEqual([
      "--omb-local-origin=http://127.0.0.1:8798",
      "--openmausbot-remote-client",
    ]);
  });

  it("accepts managed HTTPS and cleartext only for Tailscale MagicDNS", () => {
    expect(normalizeTailscaleCompanionEndpoint("host.example-tailnet.ts.net")).toBe(
      "http://host.example-tailnet.ts.net:8810",
    );
    expect(normalizeTailscaleCompanionEndpoint("http://HOST.example-tailnet.ts.net:9910/")).toBe(
      "http://host.example-tailnet.ts.net:9910",
    );
    expect(normalizeDesktopCompanionEndpoint(`https://${LABEL}.openmausbot.com`)).toBe(
      `https://${LABEL}.openmausbot.com`,
    );
    expect(normalizeDesktopCompanionEndpoint(`${LABEL}.openmausbot.com`)).toBe(
      `https://${LABEL}.openmausbot.com`,
    );
    // The control plane's second Cloudflare account gives addresses here.
    expect(normalizeDesktopCompanionEndpoint(`https://${LABEL}.mausbot.si`)).toBe(
      `https://${LABEL}.mausbot.si`,
    );
    expect(normalizeDesktopCompanionEndpoint(` ${LABEL.toUpperCase()}.Mausbot.SI/ `)).toBe(
      `https://${LABEL}.mausbot.si`,
    );
    for (const endpoint of [
      "https://unrelated.example.com",
      `http://${LABEL}.openmausbot.com`,
      "http://10.0.0.4:8810",
      "http://host.local:8810",
      "https://10.0.0.4",
      "http://host.example-tailnet.ts.net/path",
      `https://${LABEL}.openmausbot.com/path`,
      "http://user@host.example-tailnet.ts.net",
      "http://host.example-tailnet.ts.net.evil.test",
      `https://${LABEL}.openmausbot.com.evil.test`,
      `http://${LABEL}.mausbot.si`,
      `https://${LABEL}.mausbot.si/path`,
      `https://${LABEL}.mausbot.si.evil.test`,
      "https://mausbot.si",
      "mausbot.si",
      "https://evilmausbot.si",
      `https://${LABEL}.evilmausbot.si`,
      "https://www.mausbot.si",
      "https://app.mausbot.si",
      "https://accounts.openmausbot.com",
      "https://c-opaque.openmausbot.com",
      "https://c-opaque.mausbot.si",
      `https://${LABEL.slice(0, -1)}.mausbot.si`,
      `https://${LABEL}0.mausbot.si`,
      `https://${LABEL.replace("c-", "d-")}.mausbot.si`,
      `https://${LABEL}.extra.mausbot.si`,
      `https://www.${LABEL}.mausbot.si`,
    ]) {
      expect(normalizeDesktopCompanionEndpoint(endpoint), endpoint).toBe("");
    }
  });

  it("accepts one c-<32 hex> label under each listed domain, and only those", () => {
    // The third domain is a one-line change; until the owner names it, nothing new is accepted.
    expect(NEXT_MANAGED_COMPANION_HOST_SUFFIX).toBe("");
    expect(MANAGED_COMPANION_HOST_SUFFIXES).toEqual(["openmausbot.com", "mausbot.si"]);
    expect(Object.isFrozen(MANAGED_COMPANION_HOST_SUFFIXES)).toBe(true);
    for (const suffix of MANAGED_COMPANION_HOST_SUFFIXES) {
      expect(suffix).toMatch(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
      expect(normalizeDesktopCompanionEndpoint(`https://${LABEL}.${suffix}`)).toBe(`https://${LABEL}.${suffix}`);
      expect(normalizeDesktopCompanionEndpoint(`${LABEL.toUpperCase().replace("C-", "c-")}.${suffix}`))
        .toBe(`https://${LABEL}.${suffix}`);
      for (const near of [
        `https://${LABEL}.${suffix}.`,
        `https://${LABEL}.x${suffix}`,
        `https://${LABEL}.sub.${suffix}`,
        `https://${LABEL.slice(0, -1)}g.${suffix}`,
        `https://${LABEL}.${suffix}.example.net`,
        `https://c-.${suffix}`,
      ]) {
        expect(normalizeDesktopCompanionEndpoint(near), near).toBe("");
      }
    }
    for (const unlisted of ["example.net", "openmausbot.net", "mausbot.com", "si", "com", ""]) {
      expect(normalizeDesktopCompanionEndpoint(`https://${LABEL}.${unlisted}`), unlisted).toBe("");
    }
  });

  it("validates, adds, and removes the encrypted credential document field", () => {
    const hostedAccess = { ...access, endpoint: `https://${LABEL}.openmausbot.com` };
    expect(desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: hostedAccess })).toEqual(
      hostedAccess,
    );
    const secondDomain = { ...access, endpoint: `https://${LABEL}.mausbot.si` };
    expect(desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: secondDomain })).toEqual(
      secondDomain,
    );
    expect(
      desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: { ...access, endpoint: "https://app.mausbot.si" } }),
    ).toBeNull();

    expect(desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: access })).toEqual(access);
    expect(desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: { ...access, token: "bad" } })).toBeNull();
    expect(withDesktopCompanionAccess({ existing: true }, access)).toEqual({
      existing: true,
      [DESKTOP_COMPANION_FIELD]: access,
    });
    expect(withoutDesktopCompanionAccess({ existing: true, [DESKTOP_COMPANION_FIELD]: access })).toEqual({
      existing: true,
    });
  });
});

describe("desktop companion pairing", () => {
  it("sends the six-digit pairing request and accepts a valid device credential", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ token, device: { id: deviceId }, serverName: "Office computer" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      pairDesktopCompanion({
        endpoint: "host.example-tailnet.ts.net",
        code: "123456",
        deviceName: "Laptop",
        requestId: "request-00000001",
        fetchImpl,
      }),
    ).resolves.toEqual(access);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://host.example-tailnet.ts.net:8810/api/pair");
    expect(options.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(options.body)).toEqual({
      code: "123456",
      deviceName: "Laptop",
      pairRequestId: "request-00000001",
      platform: process.platform,
    });
  });

  it("keeps the transport descriptor only for direct Mac pairing", async () => {
    const e2e = { v: 1, k: "fixture" };
    const pair = (endpoint, directMac) => pairDesktopCompanion({
      endpoint, directMac, code: "123456",
      fetchImpl: async () => Response.json({ token, device: { id: deviceId }, e2e }),
    });
    const direct = await pair(access.endpoint, true);
    expect(direct.e2e).toEqual(e2e);
    expect(desktopCompanionAccess(withDesktopCompanionAccess({}, direct))).toEqual(direct);
    expect(await pair(access.endpoint, false)).not.toHaveProperty("e2e");
    expect(await pair(`https://${LABEL}.${MANAGED_COMPANION_HOST_SUFFIXES[0]}`, true)).not.toHaveProperty("e2e");
    await expect(startDesktopCompanionRelay({ access: direct, ports: [0] })).rejects.toThrow();
  });

  it("pairs through a managed HTTPS companion address", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ token, device: { id: deviceId }, serverName: "Office computer" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const paired = await pairDesktopCompanion({
      endpoint: `https://${LABEL}.openmausbot.com`,
      code: "654321",
      deviceName: "Desktop client",
      requestId: "request-https-01",
      fetchImpl,
    });
    expect(paired).toEqual({ ...access, endpoint: `https://${LABEL}.openmausbot.com` });
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://${LABEL}.openmausbot.com/api/pair`,
      expect.objectContaining({ method: "POST" }),
    );

    const secondDomain = await pairDesktopCompanion({
      endpoint: `${LABEL}.mausbot.si`,
      code: "654321",
      deviceName: "Desktop client",
      requestId: "request-https-02",
      fetchImpl,
    });
    expect(secondDomain).toEqual({ ...access, endpoint: `https://${LABEL}.mausbot.si` });
    expect(fetchImpl).toHaveBeenLastCalledWith(
      `https://${LABEL}.mausbot.si/api/pair`,
      expect.objectContaining({ method: "POST" }),
    );

    await expect(
      pairDesktopCompanion({
        endpoint: "https://app.mausbot.si",
        code: "654321",
        deviceName: "Desktop client",
        requestId: "request-https-03",
        fetchImpl,
      }),
    ).rejects.toThrow("OpenMausBot HTTPS companion address");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects bad codes and surfaces a sidecar error without returning secrets", async () => {
    await expect(
      pairDesktopCompanion({ endpoint: access.endpoint, code: "123", deviceName: "Laptop" }),
    ).rejects.toThrow("six-digit");
    await expect(
      pairDesktopCompanion({
        endpoint: access.endpoint,
        code: "123456",
        deviceName: "Laptop",
        fetchImpl: async () => new Response(JSON.stringify({ error: "Pairing window closed" }), { status: 403 }),
      }),
    ).rejects.toThrow("Pairing window closed");
  });
});

describe("desktop companion loopback relay", () => {
  it("pins absolute-form and network-path requests to the paired origin", () => {
    expect(desktopCompanionProxyTarget(access.endpoint, "http://evil.test/api/bots?x=1").href).toBe(
      `${access.endpoint}/api/bots?x=1`,
    );
    expect(desktopCompanionProxyTarget(access.endpoint, "//evil.test/api/events").href).toBe(
      `${access.endpoint}/api/events`,
    );
  });

  it("serves the UI only on loopback and never includes the bearer in the page", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omb-desktop-client-"));
    tempDirs.push(directory);
    fs.writeFileSync(path.join(directory, "index.html"), "<h1>Remote client</h1>");
    const relay = await startDesktopCompanionRelay({ access, staticDir: directory, ports: [0] });
    servers.push(relay.server);
    const address = relay.server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Remote client");
    expect(html).not.toContain(token);
    const relayOrigin = `http://127.0.0.1:${address.port}`;
    const sameOrigin = await fetch(`${relayOrigin}/`, { headers: { origin: relayOrigin } });
    expect(sameOrigin.status).toBe(200);
    const foreignLoopbackOrigin = await fetch(`${relayOrigin}/`, {
      headers: { origin: "http://127.0.0.1:65534" },
    });
    expect(foreignLoopbackOrigin.status).toBe(403);
  });

  it.each(["call", "session"])("cancels a pending speech dial on %s abort and discards the late stream", async source => {
    const call = new AbortController();
    const connection = new AbortController();
    const dial = Promise.withResolvers();
    const started = Promise.withResolvers();
    const session = {
      signal: connection.signal,
      openStream() { started.resolve(); return dial.promise; },
      shutdown: vi.fn(),
    };
    const relay = await startDesktopCompanionRelay({ access, session, ports: [0] });
    try {
      const result = relay.speech.fetch(relay.speech.origin + "/api/groups/room/speech", {
        method: "POST", body: "{}", signal: call.signal,
      }).catch(error => error.name);
      await started.promise;
      (source === "call" ? call : connection).abort();
      const outcome = await Promise.race([result, new Promise(resolve => setImmediate(resolve, "pending"))]);
      const destroy = vi.fn();
      dial.resolve({ destroy });
      await new Promise(resolve => setImmediate(resolve));
      expect(destroy).toHaveBeenCalledOnce();
      expect(outcome).toBe("AbortError");
    } finally {
      relay.close();
    }
  });

  it("uses a separate email session on the paired channel and keeps the sign-in secret out of the web page", async () => {
    const host = "desktop:" + "ab".repeat(16);
    const cookie = "omb_sess_" + "Z".repeat(43);
    const received = [];
    const computer = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain the request */ }
      received.push([req.url, req.headers.authorization]);
      if (req.url === "/api/auth/session") res.statusCode = 401;
      if (req.url === "/api/auth/email/verify") res.setHeader("set-cookie", "omb_session_1234_fixture=" + cookie + "; HttpOnly");
      res.end("{}");
    });
    servers.push(computer);
    await new Promise(resolve => computer.listen(0, "127.0.0.1", resolve));
    const session = {
      signal: new AbortController().signal, speechHost: host, shutdown: vi.fn(),
      openStream: async () => createConnection({ host: "127.0.0.1", port: computer.address().port }),
    };
    const prompt = vi.fn(async ({ step }) => step === "email" ? "person@example.invalid" : "12345678");
    const enroll = async (origin, call, request) => {
      const response = await request(origin + "/api/auth/session", { signal: call.signal });
      if (!response.ok) throw new Error("Session revoked");
    };
    const relay = await startDesktopCompanionRelay({ access, session, voice: { prompt, enroll }, ports: [0] });
    try {
      const url = relay.speech.origin + "/api/groups/room/speech";
      expect((await fetch(url)).status).toBe(403);
      const init = { method: "POST", signal: session.signal, body: "{}" };
      await relay.speech.fetch(url, init);
      expect(prompt.mock.calls.map(([detail]) => detail.server)).toEqual([host, host]);
      expect(received).toEqual([
        ["/api/auth/email/start", undefined], ["/api/auth/email/verify", undefined],
        ["/api/groups/room/speech", "Bearer " + cookie],
      ]);
      await expect(relay.speech.approveSpeech(init)).rejects.toThrow("Session revoked");
      await relay.speech.fetch(url, init);
      expect(prompt).toHaveBeenCalledTimes(4);
    } finally { relay.close(); }
  });

  it("only sends speech through main and blocks loopback access to the paired route", async () => {
    const received = [];
    const companion = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      received.push({ url: req.url, body, paired: req.headers.authorization === `Bearer ${token}` });
      if (req.url.startsWith("/api/attachments?")) {
        expect(req.headers["content-type"]).toBe("image/jpeg");
        const id = new URL(req.url, "http://localhost").searchParams.get("uploadId");
        const path = body === "wrong" ? "/uploads/other.jpg" : "/uploads/" + id + ".jpg";
        res.writeHead(201).end(JSON.stringify({ path, mime: "image/jpeg", bytes: body.length }));
        return;
      }
      res.writeHead(202).end('{"ok":true}');
    });
    servers.push(companion);
    await new Promise(resolve => companion.listen(0, "127.0.0.1", resolve));
    const session = {
      openStream: async () => createConnection({ host: "127.0.0.1", port: companion.address().port }),
      shutdown: vi.fn(),
    };
    const relay = await startDesktopCompanionRelay({ access, session, ports: [0] });
    try {
      expect(relay.speech.pointScope).toMatch(/^[a-f0-9]{64}$/);
      const url = relay.speech.origin + "/api/groups/room/speech";
      expect((await fetch(url)).status).toBe(403);
      const init = { method: "POST", body: "{}", signal: new AbortController().signal };
      for (const action of ["begin", "finish", "status", "challenge", "confirm"]) {
        const device = relay.speech.origin + "/api/speech/devices/" + action;
        expect((await fetch(device, init)).status).toBe(403);
      }
      expect(received).toEqual([]);
      await expect(relay.speech.fetch("https://elsewhere.invalid/api/groups/room/speech", init)).rejects.toThrow();
      await expect(relay.speech.fetch(url, { ...init, signal: AbortSignal.abort() })).rejects.toThrow();
      const bytes = new Uint8Array([1, 2]);
      await expect(relay.speech.upload(bytes, {}, AbortSignal.abort())).rejects.toThrow();
      const upload = await relay.speech.upload(bytes, {}, init.signal);
      expect(upload).toMatch(/^[a-f0-9-]{36}$/);
      expect(received.shift()).toEqual({ url: "/api/attachments?uploadId=" + upload, body: "\x01\x02", paired: true });
      await expect(relay.speech.upload(Buffer.from("wrong"), {}, init.signal)).rejects.toThrow("Invalid capture receipt");
      expect(received.shift().body).toBe("wrong");
      const draft = { botId: "ada", captureId: "test", attachments: [upload] };
      await relay.speech.submit(draft, init.signal);
      expect(received.shift()).toEqual({ url: "/api/bots/ada/point-destination", body: JSON.stringify({ captureId: "test", attachments: [upload] }), paired: true });
      const point = relay.speech.origin + "/api/bots/ada/point-destination";
      expect((await fetch(point, init)).status).toBe(403);
      expect(received).toHaveLength(0);
      expect((await relay.speech.fetch(point, init)).status).toBe(202);
      expect(received.shift()).toEqual({ url: "/api/bots/ada/point-destination", body: "{}", paired: true });
      expect((await relay.speech.fetch(url, init)).status).toBe(202);
      expect(received).toEqual([{ url: "/api/groups/room/speech", body: "{}", paired: true }]);
    } finally {
      relay.close();
    }
    expect(session.shutdown).toHaveBeenCalledOnce();
  });

  it("refuses a closed paired session without sending the bearer over HTTP", async () => {
    const fallback = vi.fn((_req, res) => res.end("wrong transport"));
    const companion = createServer(fallback);
    servers.push(companion);
    await new Promise(resolve => companion.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${companion.address().port}`;
    const relay = createServer((req, res) => proxyDesktopCompanionApi(
      req, res, { ...access, endpoint }, { openStream() { throw new Error("closed"); } },
    ));
    servers.push(relay);
    await new Promise(resolve => relay.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${relay.address().port}/api/bots`);
    expect(response.status).toBe(502);
    expect(fallback).not.toHaveBeenCalled();
  });

  /** A relay in front of a stand-in for the other computer, and a client that shows each answer as it came. */
  async function relayTo(paired, handle) {
    const companion = createServer(handle);
    servers.push(companion);
    const companionPort = await new Promise((resolve) =>
      companion.listen(0, "127.0.0.1", () => resolve(companion.address().port)));
    const session = paired ? {
      openStream: () => createConnection({ host: "127.0.0.1", port: companionPort }),
    } : undefined;
    const relay = createServer((req, res) => proxyDesktopCompanionApi(
      req,
      res,
      { ...access, endpoint: paired ? "https://127.0.0.1:1" : `http://127.0.0.1:${companionPort}` },
      session,
    ));
    servers.push(relay);
    const relayPort = await new Promise((resolve) =>
      relay.listen(0, "127.0.0.1", () => resolve(relay.address().port)));
    return (requestPath, headers) => new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: relayPort, path: requestPath, headers }, async (response) => {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
      }).on("error", reject);
    });
  }

  it.each([false, true])("leaves an answer as compressed as the other computer sent it (session %s)", async (paired) => {
    const list = JSON.stringify(Array.from({ length: 500 }, (_, id) => ({ id, name: "A bot" })));
    const get = await relayTo(paired, (req, res) => {
      const zipped = req.headers["accept-encoding"] === "gzip";
      res.writeHead(200, { "content-type": "application/json", vary: "Accept-Encoding", ...(zipped && { "content-encoding": "gzip" }) });
      res.end(zipped ? gzipSync(list) : list);
    });

    const zipped = await get("/api/bots", { "accept-encoding": "gzip" });
    expect(zipped.headers).toMatchObject({ "content-encoding": "gzip", vary: "Accept-Encoding" });
    expect(gunzipSync(zipped.body).toString()).toBe(list);
    const plain = await get("/api/bots", {});
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body.toString()).toBe(list);
  });

  it.each([false, true])("hands on the part of a voice note that a player asks for (session %s)", async (paired) => {
    const note = Buffer.from("0123456789");
    const get = await relayTo(paired, (req, res) => {
      const [, start, end] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "") ?? [];
      const headers = { "content-type": "audio/mpeg", "accept-ranges": "bytes" };
      if (req.headers.range && req.headers["accept-encoding"] !== "identity") headers["content-encoding"] = "gzip";
      if (start === undefined) return res.writeHead(200, { ...headers, "content-length": note.length }).end(note);
      if (Number(start) >= note.length) return res.writeHead(416, { ...headers, "content-range": `bytes */${note.length}` }).end();
      const part = note.subarray(Number(start), end ? Number(end) + 1 : undefined);
      res.writeHead(206, { ...headers, "content-length": part.length, "content-range": `bytes ${start}-${Number(start) + part.length - 1}/${note.length}` }).end(part);
    });
    const ask = async (range) => {
      const { status, headers, body } = await get("/api/attachments/note.mp3", { "accept-encoding": "gzip", ...(range && { range }) });
      return [status, headers["content-range"], headers["content-length"], headers["content-encoding"], body.toString()];
    };

    expect(await ask("bytes=4-6")).toEqual([206, "bytes 4-6/10", "3", undefined, "456"]);
    expect(await ask("bytes=7-")).toEqual([206, "bytes 7-9/10", "3", undefined, "789"]);
    expect(await ask("bytes=10-")).toEqual([416, "bytes */10", undefined, undefined, ""]);
    expect(await ask()).toEqual([200, undefined, "10", undefined, "0123456789"]);
    expect(await ask("bytes=2-3,5-6")).toEqual([200, undefined, "10", undefined, "0123456789"]);
  });

  it.each([false, true])("keeps the marks the page reads on a file's answer, and no other (session %s)", async (paired) => {
    const marks = { "x-openmausbot-folder": "1", "x-openmausbot-kept-original": "1" };
    const get = await relayTo(paired, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", ...marks, "x-openmausbot-other": "1", "set-cookie": "a=b" }).end("{}");
    });
    const { headers } = await get("/api/threads/t/messages/m/file", {});
    expect(headers).toMatchObject(marks);
    expect(headers["x-openmausbot-other"]).toBeUndefined();
    expect(headers["set-cookie"]).toBeUndefined();
  });

  describe("an upload over the encrypted connection", () => {
    const FILE = Buffer.alloc(2 * 1024 * 1024, 7);
    // Waits in real time: `vi.waitFor` would move the held clock on with every look.
    const until = async (ready) => { while (!ready()) await new Promise(setImmediate); };
    /** A file on its way through a relay whose connection takes one write at a time, when the test lets it. */
    async function upload(file = FILE) {
      const writes = [];
      // One piece at a time, whatever size this system reads them in.
      const stream = new Duplex({ writableHighWaterMark: 1, read() {}, write(chunk, _encoding, done) {
        if (chunk.length) writes.push({ chunk, done });
        else done();
      } });
      const relay = await startDesktopCompanionRelay({
        access, session: { openStream: async () => stream, shutdown() {} }, ports: [0],
      });
      let begin;
      const begun = new Promise((resolve) => { begin = resolve; });
      const answer = new Promise((resolve, reject) => {
        const request = http.request(`${relay.speech.origin}/api/attachments`, { method: "POST" }, async (response) => {
          response.on("error", reject);
          begin();
          let text = "";
          for await (const chunk of response) text += chunk;
          resolve({ status: response.statusCode, text });
        });
        request.on("error", reject);
        request.end(file);
      });
      return {
        answer, begun, relay, stream,
        /** The bytes of one write, taken. */
        async take() {
          await until(() => writes.length);
          const { chunk, done } = writes.shift();
          done();
          await new Promise(setImmediate);
          return chunk;
        },
      };
    }

    beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    afterEach(() => { vi.useRealTimers(); });

    it("lasts as long as the other computer takes it", async () => {
      const { answer, relay, stream, take } = await upload();
      try {
        const first = await take();
        let left = FILE.length - (first.length - first.indexOf("\r\n\r\n") - 4);
        while (left > 0) {
          vi.advanceTimersByTime(100_000);
          left -= (await take()).length;
        }
        vi.advanceTimersByTime(100_000);
        stream.push("HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}");
        await expect(answer).resolves.toEqual({ status: 201, text: "{}" });
      } finally {
        relay.close();
      }
    });

    it("leaves an answer that has begun as long as it takes", async () => {
      const { answer, begun, relay, stream, take } = await upload(Buffer.from("hello"));
      try {
        await take();
        stream.push("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 10\r\n\r\nfirst");
        await begun;
        vi.advanceTimersByTime(300_000);
        stream.push(" last");
        await expect(answer).resolves.toEqual({ status: 200, text: "first last" });
      } finally {
        relay.close();
      }
    });

    it.each([
      ["file it takes nothing of", FILE, 0, 120],
      ["file it takes only the beginning of", FILE, 3, 120],
      ["message", Buffer.from("hello"), 0, 30],
    ])("ends when the other computer doesn't answer a %s", async (_what, body, writes, seconds) => {
      const { answer, relay, stream, take } = await upload(body);
      try {
        for (let done = 0; done < writes; done++) await take();
        await until(() => vi.getTimerCount());
        vi.advanceTimersByTime((seconds - 1) * 1_000);
        expect(stream.destroyed).toBe(false);
        vi.advanceTimersByTime(1_000);
        await expect(answer).resolves.toMatchObject({ status: 502, text: expect.stringContaining("did not answer") });
      } finally {
        relay.close();
      }
    });
  });

  it.each([false, true])("closes an outbound event stream when its loopback client disconnects (session %s)", async (paired) => {
    let remoteClosed;
    const remoteClosedPromise = new Promise((resolve) => {
      remoteClosed = resolve;
    });
    const companion = createServer((req, res) => {
      req.once("close", remoteClosed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: ready\n\n");
    });
    servers.push(companion);
    const companionPort = await new Promise((resolve) =>
      companion.listen(0, "127.0.0.1", () => resolve(companion.address().port)));

    const session = paired ? {
      openStream: () => createConnection({ host: "127.0.0.1", port: companionPort }),
    } : undefined;
    const relay = createServer((req, res) => proxyDesktopCompanionApi(
      req,
      res,
      { ...access, endpoint: paired ? "https://127.0.0.1:1" : `http://127.0.0.1:${companionPort}` },
      session,
    ));
    servers.push(relay);
    const relayPort = await new Promise((resolve) =>
      relay.listen(0, "127.0.0.1", () => resolve(relay.address().port)));
    const response = await fetch(`http://127.0.0.1:${relayPort}/api/events`);
    const reader = response.body.getReader();
    expect(await reader.read()).toMatchObject({ done: false });
    await reader.cancel();

    await expect(Promise.race([
      remoteClosedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("outbound SSE stayed open")), 2_000)),
    ])).resolves.toBeUndefined();
  });

  it.each([false, true])("injects the paired bearer into a VPS viewer WebSocket without forwarding browser Origin (session %s)", async (paired) => {
    let received = null;
    const companion = createServer();
    companion.on("upgrade", (req, socket) => {
      sockets.push(socket);
      received = {
        authorization: req.headers.authorization,
        origin: req.headers.origin,
        path: req.url,
      };
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n"
          + "Upgrade: websocket\r\n"
          + "Connection: Upgrade\r\n"
          + "Sec-WebSocket-Accept: test\r\n\r\n"
          + "remote-viewer-ready",
      );
    });
    servers.push(companion);
    const companionPort = await new Promise((resolve) =>
      companion.listen(0, "127.0.0.1", () => resolve(companion.address().port)));

    const upgraded = new Set();
    const session = paired ? {
      openStream: () => createConnection({ host: "127.0.0.1", port: companionPort }),
    } : undefined;
    const relay = createServer();
    relay.on("upgrade", (req, socket, head) =>
      proxyDesktopCompanionUpgrade(
        req,
        socket,
        head,
        { ...access, endpoint: paired ? "https://127.0.0.1:1" : `http://127.0.0.1:${companionPort}` },
        upgraded,
        session,
      ));
    servers.push(relay);
    const relayPort = await new Promise((resolve) =>
      relay.listen(0, "127.0.0.1", () => resolve(relay.address().port)));

    const response = await new Promise((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: relayPort });
      sockets.push(socket);
      let text = "";
      socket.setEncoding("utf8");
      socket.once("connect", () => socket.write(
        "GET /vps-viewer/session-id/websockify HTTP/1.1\r\n"
          + `Host: 127.0.0.1:${relayPort}\r\n`
          + "Origin: http://127.0.0.1:8798\r\n"
          + "Connection: Upgrade\r\n"
          + "Upgrade: websocket\r\n"
          + "Sec-WebSocket-Key: dGVzdA==\r\n"
          + "Sec-WebSocket-Version: 13\r\n\r\n",
      ));
      socket.on("data", (chunk) => {
        text += chunk;
        if (text.includes("remote-viewer-ready")) resolve(text);
      });
      socket.once("error", reject);
      socket.setTimeout(2_000, () => reject(new Error("desktop relay WebSocket timed out")));
    });

    expect(response).toContain("101 Switching Protocols");
    expect(received).toEqual({
      authorization: `Bearer ${token}`,
      origin: undefined,
      path: "/vps-viewer/session-id/websockify",
    });
    for (const socket of upgraded) socket.destroy();
  });

  it("answers a request target that is not a URL with 400 and keeps serving", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omb-desktop-client-"));
    tempDirs.push(directory);
    fs.writeFileSync(path.join(directory, "index.html"), "<h1>Remote client</h1>");
    const relay = await startDesktopCompanionRelay({ access, staticDir: directory, ports: [0] });
    servers.push(relay.server);
    const { port } = relay.server.address();
    const status = await new Promise((resolve, reject) => {
      const sent = http.request({ hostname: "127.0.0.1", port, path: "//[" }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      sent.on("error", reject);
      sent.end();
    });
    expect(status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
  });

  it("survives a reset on either end of a viewer WebSocket and closes the other end", async () => {
    for (const reset of ["browser", "companion"]) {
      let companionSocket;
      const companion = createServer();
      companion.on("upgrade", (_req, socket) => {
        sockets.push(socket);
        socket.on("error", () => {});
        companionSocket = socket;
        socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nready");
      });
      servers.push(companion);
      const companionPort = await new Promise((resolve) =>
        companion.listen(0, "127.0.0.1", () => resolve(companion.address().port)));
      const relay = createServer();
      relay.on("upgrade", (req, socket, head) => proxyDesktopCompanionUpgrade(
        req,
        socket,
        head,
        { ...access, endpoint: `http://127.0.0.1:${companionPort}` },
        new Set(),
      ));
      servers.push(relay);
      const relayPort = await new Promise((resolve) =>
        relay.listen(0, "127.0.0.1", () => resolve(relay.address().port)));

      const browser = createConnection({ host: "127.0.0.1", port: relayPort });
      sockets.push(browser);
      browser.on("error", () => {});
      await new Promise((resolve) => {
        let text = "";
        browser.setEncoding("utf8");
        browser.on("data", (chunk) => {
          text += chunk;
          if (text.includes("ready")) resolve();
        });
        browser.once("connect", () => browser.write(
          "GET /vps-viewer/session-id/websockify HTTP/1.1\r\n"
            + `Host: 127.0.0.1:${relayPort}\r\n`
            + "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        ));
      });
      const survivor = reset === "browser" ? companionSocket : browser;
      // The companion's server socket is half-open by default: its peer going away shows as `end`.
      const closed = new Promise((resolve) => {
        survivor.once("end", resolve);
        survivor.once("close", resolve);
      });
      (reset === "browser" ? browser : companionSocket).resetAndDestroy();
      await expect(Promise.race([
        closed,
        new Promise((_, fail) => setTimeout(() => fail(new Error(`${reset} reset left the other end open`)), 2_000)),
      ])).resolves.not.toBe("timeout");
    }
  });
});

it.each([false, true])("sends a confirmed capture through the paired stream (readers changed: %s)", async changed => {
  const submitted = [];
  const pictures = [];
  const checks = [];
  const companion = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (req.url.startsWith("/api/attachments?")) {
      pictures.push({ bytes, id: new URL(req.url, "http://localhost").searchParams.get("uploadId") });
      const path = "C:\\uploads\\" + pictures.at(-1).id + ".jpg";
      res.writeHead(201).end(JSON.stringify({ path, mime: "image/jpeg", bytes: bytes.length }));
      return;
    }
    const body = JSON.parse(bytes.toString());
    if (body.audience) {
      submitted.push(body);
      res.writeHead(202).end('{"ok":true}');
      return;
    }
    checks.push(body.captureId);
    res.end(JSON.stringify({ botId: "ada", name: "Ada", threadId: "task", paired: true, people: [],
      audience: (changed && pictures.length ? "b" : "a").repeat(64) }));
  });
  servers.push(companion);
  await new Promise(resolve => companion.listen(0, "127.0.0.1", resolve));
  const session = {
    signal: new AbortController().signal,
    openStream: async () => createConnection({ host: "127.0.0.1", port: companion.address().port }),
    shutdown: vi.fn(),
  };
  const relay = await startDesktopCompanionRelay({ access, session, ports: [0] });
  try {
    const page = Object.assign(new EventEmitter(), { getURL: () => relay.speech.origin, isDestroyed: () => false });
    const gate = createPointConsent({ paired: relay.speech, t: key => key, parent: {}, stop: vi.fn(),
      dialog: { showMessageBox: async () => ({ response: 1 }) } });
    const image = Buffer.from([255, 216, 0, 255, 217]);
    const draft = { botId: "ada", threadId: "task", pictures: [image], text: "read", pointed: [{ kind: "screen", picture: "screen.jpg" }] };
    expect(await gate.send(page, draft)).toBe(!changed);
    expect(pictures).toHaveLength(1);
    expect(pictures[0].bytes).toEqual(image);
    expect(new Set(checks).size).toBe(1);
    expect(submitted).toEqual(changed ? [] : [{ threadId: "task", captureId: checks[0], audience: "a".repeat(64),
      attachments: [pictures[0].id], pointed: draft.pointed, text: "read" }]);
  } finally {
    relay.close();
  }
});

it("rejects malformed upload IDs before sending and refuses negative capture receipts", async () => {
  const send = vi.fn();
  const transport = pointTransport("https://example.invalid", send);
  const bytes = new Uint8Array([1]);
  await expect(transport.upload(bytes, { uploadId: "-".repeat(36) })).rejects.toThrow("Invalid upload ID");
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(transport.upload(bytes, {})).rejects.toThrow("Capture upload refused");
  send.mockResolvedValueOnce(Response.json({ ok: false }, { status: 202 }));
  await expect(transport.submit({ botId: "ada" })).rejects.toThrow("Capture not delivered");
});

it("rejects redirected capture receipts even when both responses look successful", async () => {
  const send = vi.fn(async (url) => {
    const id = url.searchParams.get("uploadId");
    const receipt = id
      ? Response.json({ path: id + ".jpg", mime: "image/jpeg", bytes: 1 }, { status: 201 })
      : Response.json({ ok: true }, { status: 202 });
    return Object.defineProperty(receipt, "redirected", { value: true });
  });
  const transport = pointTransport("https://example.invalid", send);
  await expect(transport.upload(new Uint8Array([1]), {})).rejects.toThrow("Capture upload refused");
  await expect(transport.submit({ botId: "ada" })).rejects.toThrow("Capture not delivered");
  expect(send).toHaveBeenCalledTimes(2);
  for (const [, init] of send.mock.calls) {
    expect(init).toMatchObject({ redirect: "error", cache: "no-store" });
  }
});

it("tells a development checkout to build the companion bundle for encrypted pairing", async () => {
  const appPath = fs.mkdtempSync(path.join(os.tmpdir(), "omb-no-companion-"));
  try {
    await expect(pairedDesktopSession({ isPackaged: false, getAppPath: () => appPath }, { e2e: {} }))
      .rejects.toThrow("run pnpm build:companion");
    await expect(pairedDesktopSession({ isPackaged: false, getAppPath: () => appPath }, {})).resolves.toBeUndefined();
  } finally {
    fs.rmSync(appPath, { recursive: true, force: true });
  }
});
