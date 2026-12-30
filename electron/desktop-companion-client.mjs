// The device credential stays in Electron's encrypted document; this loopback relay injects the bearer and strips browser-only headers.
import { Readable } from "node:stream";
import { approveSpeech } from "./speech-approval.mjs";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DESKTOP_COMPANION_FIELD = "desktopCompanionRemote";
const DEVICE_TOKEN = /^omb_[A-Za-z0-9_-]{43}$/;
const DEVICE_ID = /^[0-9a-f-]{36}$/i;
const PAIRING_CODE = /^\d{6}$/;
const MAX_ERROR_BYTES = 64 * 1024;

/** Losing either argument makes the renderer unsafe or makes a live relay look local. */
export function desktopCompanionRendererArguments(localOrigin, remoteAccess) {
  return [
    `--omb-local-origin=${localOrigin}`,
    ...(remoteAccess ? ["--openmausbot-remote-client"] : []),
  ];
}

const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
};

const cleanLabel = (value, fallback) => {
  const label = String(value ?? "")
    // oxlint-disable-next-line no-control-regex -- strips control characters from a display label
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 80);
  return label || fallback;
};

/** The third Cloudflare account's zone apex, "" until the owner names it. Set it, ship that release, and only then
 * add the control-plane entry with that release as its minAppVersion. */
export const NEXT_MANAGED_COMPANION_HOST_SUFFIX = "";

/** Every zone the control plane makes addresses in, lowercase apex names. Ship a new domain here first. */
export const MANAGED_COMPANION_HOST_SUFFIXES = Object.freeze(
  ["openmausbot.com", "mausbot.si", NEXT_MANAGED_COMPANION_HOST_SUFFIX].filter(Boolean),
);

/** Only the control plane's `c-<32 hex>` names: any other name in those zones never receives a pairing code. */
export function managedCompanionHostname(hostname) {
  const match = /^c-[0-9a-f]{32}\.(.+)$/.exec(String(hostname ?? ""));
  return Boolean(match) && MANAGED_COMPANION_HOST_SUFFIXES.includes(match[1]);
}

/** HTTPS, or a Tailscale MagicDNS name (WireGuard protects its HTTP); a LAN IP would put the long-lived bearer on Wi-Fi in plaintext. */
export function normalizeDesktopCompanionEndpoint(value) {
  let raw = String(value ?? "").trim();
  if (!raw) return "";
  if (!/^https?:\/\//i.test(raw)) {
    raw = /\.ts\.net(?::\d+)?\/?$/i.test(raw) ? `http://${raw}` : `https://${raw}`;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return "";
  }
  const hostname = parsed.hostname.toLowerCase();
  const tailscaleHttp = parsed.protocol === "http:" && hostname.endsWith(".ts.net");
  const managedHttps =
    parsed.protocol === "https:" && managedCompanionHostname(hostname);
  if (
    (!tailscaleHttp && !managedHttps) ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    return "";
  }
  if (tailscaleHttp && !parsed.port) parsed.port = "8810";
  const port = Number(parsed.port);
  if (parsed.port && (!Number.isSafeInteger(port) || port < 1 || port > 65_535)) return "";
  return parsed.origin;
}

export const normalizeTailscaleCompanionEndpoint = normalizeDesktopCompanionEndpoint;
export function desktopCompanionAccess(credentials) {
  const stored = credentials?.[DESKTOP_COMPANION_FIELD];
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const endpoint = normalizeDesktopCompanionEndpoint(stored.endpoint);
  const token = typeof stored.token === "string" ? stored.token : "";
  const deviceId = typeof stored.deviceId === "string" ? stored.deviceId : "";
  if (!endpoint || !DEVICE_TOKEN.test(token) || !DEVICE_ID.test(deviceId)) return null;
  return {
    endpoint,
    token,
    deviceId,
    ...(stored.e2e !== undefined ? { e2e: stored.e2e } : {}),
    serverName: cleanLabel(stored.serverName, new URL(endpoint).hostname),
  };
}

export function withDesktopCompanionAccess(credentials, access) {
  const normalized = desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: access });
  if (!normalized) throw new Error("The remote computer returned an invalid device credential");
  return { ...credentials, [DESKTOP_COMPANION_FIELD]: normalized };
}

export function withoutDesktopCompanionAccess(credentials) {
  const next = { ...credentials };
  delete next[DESKTOP_COMPANION_FIELD];
  return next;
}

async function errorMessage(response) {
  const text = (await response.text()).slice(0, MAX_ERROR_BYTES);
  try {
    const body = JSON.parse(text);
    if (typeof body?.error === "string" && body.error.trim()) return body.error.trim();
  } catch {}
  return `The remote computer answered HTTP ${response.status}`;
}

export async function startPairedDesktop(app, access, { enroll, prompt, onReconnect }) {
  return startDesktopCompanionRelay({
    access,
    session: await pairedDesktopSession(app, access, onReconnect),
    voice: process.platform === "darwin" ? { enroll, prompt } : undefined,
    staticDir: app.isPackaged ? path.join(process.resourcesPath, "ui") : path.join(app.getAppPath(), "dist"),
  });
}

export async function pairedDesktopSession(app, access, onReconnect) {
  if (access.e2e === undefined) return undefined;
  const directory = app.isPackaged
    ? path.join(process.resourcesPath, "companion")
    : path.join(app.getAppPath(), "dist-companion");
  let bundle;
  try {
    bundle = await import(pathToFileURL(path.join(directory, "desktop.js")).href);
  } catch (error) {
    // A development checkout has no companion bundle until it is built; say how instead of a bare module error.
    if (!app.isPackaged) throw new Error("Encrypted pairing needs the companion bundle: run pnpm build:companion", { cause: error });
    throw error;
  }
  return bundle.desktopSession(access, undefined, onReconnect);
}

export async function pairDesktopCompanion({
  endpoint: rawEndpoint,
  code: rawCode,
  deviceName,
  directMac = false,
  fetchImpl = fetch,
  requestId = randomUUID(),
}) {
  const endpoint = normalizeDesktopCompanionEndpoint(rawEndpoint);
  if (!endpoint) {
    throw new Error("Enter the OpenMausBot HTTPS companion address or full Tailscale name ending in .ts.net");
  }
  const code = String(rawCode ?? "").trim();
  if (!PAIRING_CODE.test(code)) throw new Error("Enter the six-digit code shown on the other computer");
  const response = await fetchImpl(`${endpoint}/api/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code,
      deviceName: cleanLabel(deviceName, "Desktop companion"),
      platform: process.platform,
      pairRequestId: requestId,
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  const body = await response.json();
  const access = {
    endpoint,
    token: body?.token,
    deviceId: body?.device?.id,
    serverName: body?.serverName,
    ...(directMac && endpoint.startsWith("http:") && body?.e2e !== undefined ? { e2e: body.e2e } : {}),
  };
  const normalized = desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: access });
  if (!normalized) throw new Error("The remote computer returned an invalid pairing response");
  return normalized;
}

function isLoopbackHost(host) {
  if (!host) return false;
  const value = String(host).trim().toLowerCase();
  let hostname = value;
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close < 0) return false;
    hostname = value.slice(1, close);
  } else {
    const first = value.indexOf(":");
    if (first >= 0 && first === value.lastIndexOf(":")) hostname = value.slice(0, first);
  }
  if (hostname === "localhost" || hostname === "localhost.") return true;
  if (isIP(hostname) === 4) return hostname.startsWith("127.");
  return hostname === "::1" || hostname === "0:0:0:0:0:0:0:1";
}

function allowedOrigin(origin, host) {
  if (!origin) return true;
  if (!isLoopbackHost(host)) return false;
  try {
    const parsed = new URL(String(origin));
    const expected = new URL(`http://${host}`);
    return parsed.protocol === "http:" && parsed.origin === expected.origin;
  } catch {
    return false;
  }
}

function json(res, status, body) {
  if (res.headersSent) return res.destroy();
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "private, no-store",
  });
  res.end(text);
}

function serveStatic(req, res, staticDir) {
  if (req.method !== "GET") return json(res, 404, { error: "no route" });
  const requestPath = new URL(req.url ?? "/", "http://localhost").pathname;
  const relative = requestPath === "/" ? "index.html" : requestPath.slice(1);
  const resolved = path.resolve(staticDir, relative);
  const root = path.resolve(staticDir) + path.sep;
  const file = resolved.startsWith(root) ? resolved : path.join(staticDir, "index.html");
  let data;
  let served = file;
  try {
    data = fs.readFileSync(file);
  } catch {
    served = path.join(staticDir, "index.html");
    try {
      data = fs.readFileSync(served);
    } catch {
      return json(res, 503, { error: "The desktop UI is not built" });
    }
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(served)] ?? "application/octet-stream",
    "content-length": data.length,
    "cache-control": path.extname(served) === ".html" ? "no-store" : "public, max-age=31536000, immutable",
  });
  res.end(data);
}

export function desktopCompanionProxyTarget(endpoint, requestUrl) {
  const incoming = new URL(requestUrl ?? "/", "http://loopback.invalid");
  const target = new URL(`${incoming.pathname}${incoming.search}`, endpoint);
  if (target.origin !== new URL(endpoint).origin) throw new Error("Invalid remote request target");
  return target;
}

// Both ordinary requests and viewer upgrades must stay inside the paired session.
function companionRequest(target, options, session, onResponse) {
  if (!session) {
    const request = target.protocol === "https:" ? httpsRequest : httpRequest;
    return request(target, options, onResponse);
  }
  const upstream = httpRequest({
    ...options,
    host: "companion",
    path: target.pathname + target.search,
    createConnection: (_options, done) => {
      void Promise.resolve().then(() => session.openStream()).then(
        stream => upstream.destroyed ? stream.destroy() : done(null, stream),
        () => done(new Error("The paired connection is closed")),
      );
    },
  }, onResponse);
  // Counted from the last bytes that left: a large upload on a slow line lasts as long as it needs. Up to 2 MiB of it are
  // still on their way when the last ones leave. A line that is gone ends sooner, with its session.
  const upload = Number(options.headers?.["content-length"]) > 256 * 1024;
  const deadline = setTimeout(() => upstream.destroy(new Error("The remote computer did not answer")), upload ? 120_000 : 30_000);
  deadline.unref();
  const moved = () => deadline.refresh();
  const clear = () => {
    upstream.off("drain", moved).off("finish", moved);
    clearTimeout(deadline);
  };
  upstream.on("drain", moved).on("finish", moved);
  upstream.once("response", clear);
  upstream.once("upgrade", clear);
  upstream.once("close", clear);
  return upstream;
}

const nativeConsentPath = /^\/api\/(?:bots\/[\w-]+\/(?:speech|point-destination)|groups\/[\w-]+\/speech)$/;

function pairedSpeech(origin, access, session, voice) {
  async function send(target, init, mime, token = access.token, signingIn = false) {
    const signal = AbortSignal.any([init.signal, ...(session.signal ? [session.signal] : []), ...(target.pathname === "/api/speech/devices/challenge" ? [] : [AbortSignal.timeout(30_000)])]);
    signal.throwIfAborted();
    let onAbort;
    const response = await new Promise((resolve, reject) => {
      // ClientRequest can defer its abort error until a socket is assigned.
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      const request = companionRequest(target, {
        signal, method: init.method ?? "GET",
        headers: { ...(!signingIn && { authorization: "Bearer " + token }), "content-type": mime },
      }, session, resolve);
      request.once("error", reject);
      request.end(init.body);
    }).finally(() => signal.removeEventListener("abort", onAbort));
    if (target.pathname === "/api/speech/devices/challenge" && response.statusCode === 200) {
      return new Response(Readable.toWeb(response), { headers: { "content-type": response.headers["content-type"] ?? "" } });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error("Companion response too large");
      chunks.push(chunk);
    }
    if (signingIn && target.pathname === "/api/auth/email/verify" && response.statusCode === 200) {
      const cookies = response.headers["set-cookie"];
      const match = cookies?.length === 1 && /^omb_session_\d+_[A-Za-z0-9]+=(omb_sess_[A-Za-z0-9_-]{43});/.exec(cookies[0]);
      if (!match) throw new Error("Missing voice session");
      return match[1];
    }
    return new Response(Buffer.concat(chunks), { status: response.statusCode });
  }
  const host = session.speechHost;
  const enabled = voice && session.signal && /^desktop:[0-9a-f]{32}$/.test(host);
  let signed;
  let signingIn;
  async function signIn(signal) {
    const prompt = async (step, email) => {
      signal.throwIfAborted();
      const value = await voice.prompt({ server: host, signal, step, email });
      signal.throwIfAborted();
      if (!value) throw new Error("Sign-in cancelled");
      return value.trim();
    };
    const post = (step, data) => send(new URL("/api/auth/email/" + step, origin),
      { method: "POST", signal, body: JSON.stringify(data) }, "application/json", null, true);
    const email = await prompt("email");
    const started = await post("start", { email });
    if (!started.ok) throw new Error("Email sign-in unavailable");
    const token = await post("verify", { email, code: await prompt("code", email) });
    signal.throwIfAborted();
    if (typeof token !== "string") throw new Error("Email sign-in failed");
    signed = token;
    session.signal.addEventListener("abort", () => { if (signed === token) signed = undefined; }, { once: true });
  }
  async function accountFetch(target, init) {
    if (!signed) {
      signingIn ??= signIn(AbortSignal.any([init.signal, session.signal])).finally(() => { signingIn = undefined; });
      await signingIn;
    }
    const token = signed;
    if (!token) throw new Error("Sign in again");
    const response = await send(target, init, "application/json", token);
    if (response.status === 401 && signed === token) signed = undefined;
    return response;
  }
  const deviceRequest = (url, init) => {
    const target = new URL(url);
    if (!signed || target.origin !== origin || target.search || target.hash ||
        !/^\/api\/(auth\/session|speech\/devices\/(begin|finish|status|challenge|confirm))$/.test(target.pathname)) {
      throw new Error("Invalid approval request");
    }
    return accountFetch(target, init);
  };
  return {
    origin,
    server: enabled ? host : new URL(access.endpoint).host,
    ...(enabled && {
      async approveSpeech(call, line) {
        const mac = await voice.enroll(origin, call, deviceRequest, host);
        return approveSpeech(mac, call, deviceRequest, line, host);
      },
    }),
    // The loopback port can serve another pairing after a reconnect.
    pointScope: createHash("sha256").update(JSON.stringify([access.endpoint, access.deviceId])).digest("hex"),
    get signal() { return session.signal; },
    async fetch(url, init) {
      const target = new URL(url);
      if (target.origin !== origin || !nativeConsentPath.test(target.pathname) || target.search || target.hash) {
        throw new Error("Invalid speech destination");
      }
      if (enabled && target.pathname.endsWith("/speech")) return accountFetch(target, init);
      return send(target, init, "application/json");
    },
    async pointEnabled(signal) {
      const response = await send(new URL("/api/config", origin), { signal }, "application/json");
      return response.status === 200 && (await response.json()).features?.pointAndAsk === true;
    },
    ...pointTransport(origin, send),
  };
}

const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function pointTransport(origin, send) {
  return {
    async upload(bytes, { uploadId }, signal) {
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error("Missing capture");
      const id = uploadId ?? randomUUID();
      if (typeof id !== "string" || !UPLOAD_ID.test(id)) throw new Error("Invalid upload ID");
      const target = new URL("/api/attachments?uploadId=" + id, origin);
      const response = await send(target, { method: "POST", redirect: "error", cache: "no-store", body: bytes, signal }, "image/jpeg");
      if (response.redirected || response.status !== 201) throw new Error("Capture upload refused");
      const saved = await response.json();
      const file = typeof saved?.path === "string" ? path.win32.basename(saved.path) : null;
      if (file !== id + ".jpg" || saved.mime !== "image/jpeg" || saved.bytes !== bytes.length) {
        throw new Error("Invalid capture receipt");
      }
      return id;
    },
    async submit({ botId, ...draft }, signal) {
      if (typeof botId !== "string" || !/^[\w-]+$/.test(botId)) throw new Error("Invalid capture destination");
      const target = new URL("/api/bots/" + botId + "/point-destination", origin);
      const response = await send(target, { method: "POST", redirect: "error", cache: "no-store", body: JSON.stringify(draft), signal }, "application/json");
      if (response.redirected || response.status !== 202 || (await response.json()).ok !== true) throw new Error("Capture not delivered");
    },
  };
}

export function proxyDesktopCompanionApi(req, res, access, session) {
  const target = desktopCompanionProxyTarget(access.endpoint, req.url);
  if (nativeConsentPath.test(target.pathname) || target.pathname.startsWith("/api/speech/devices/")) {
    return json(res, 403, { error: "Desktop confirmation required" });
  }
  const headers = {
    accept: String(req.headers.accept ?? "*/*"),
    authorization: `Bearer ${access.token}`,
  };
  for (const name of ["content-type", "content-length", "last-event-id", "accept-encoding", "range"]) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  // A part of a compressed file is not that part of the file, and a proxy on the way may compress.
  if (headers.range) headers["accept-encoding"] = "identity";
  const upstream = companionRequest(target, { method: req.method, headers }, session, (remote) => {
    if (!session) upstream.setTimeout(0);
    const responseHeaders = {};
    for (const name of [
      "content-type", "content-length", "content-encoding", "content-disposition", "cache-control", "vary",
      "content-range", "accept-ranges", "x-openmausbot-folder", "x-openmausbot-kept-original",
    ]) {
      const value = remote.headers[name];
      if (value !== undefined) responseHeaders[name] = value;
    }
    res.writeHead(remote.statusCode ?? 502, responseHeaders);
    remote.pipe(res);
    remote.on("error", () => res.destroy());
  });
  if (!session) upstream.setTimeout(30_000, () => upstream.destroy(new Error("The remote computer did not answer")));
  upstream.on("error", (error) => {
    if (res.headersSent) return res.destroy();
    json(res, 502, { error: error.message || "Could not reach the remote computer" });
  });
  res.once("close", () => upstream.destroy());
  req.pipe(upstream);
}

function websocketHeaders(req, authorization) {
  if (req.method !== "GET" || String(req.headers.upgrade ?? "").toLowerCase() !== "websocket") return null;
  const headers = { authorization, connection: "Upgrade", upgrade: "websocket" };
  for (const name of [
    "sec-websocket-key",
    "sec-websocket-version",
    "sec-websocket-protocol",
    "sec-websocket-extensions",
  ]) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  return headers;
}

function writeUpgrade(socket, response) {
  const lines = [];
  for (const name of [
    "upgrade",
    "connection",
    "sec-websocket-accept",
    "sec-websocket-protocol",
    "sec-websocket-extensions",
  ]) {
    const value = response.headers[name];
    if (typeof value === "string") lines.push(`${name}: ${value}`);
  }
  socket.write(
    `HTTP/1.1 ${response.statusCode ?? 101} ${response.statusMessage ?? "Switching Protocols"}\r\n`
      + `${lines.join("\r\n")}\r\n\r\n`,
  );
}

export function proxyDesktopCompanionUpgrade(req, socket, head, access, activeSockets = new Set(), session) {
  let target;
  try {
    target = desktopCompanionProxyTarget(access.endpoint, req.url);
  } catch {
    socket.destroy();
    return;
  }
  if (!target.pathname.startsWith("/vps-viewer/")) return socket.destroy();
  const headers = websocketHeaders(req, `Bearer ${access.token}`);
  if (!headers) return socket.destroy();
  const upstream = companionRequest(target, { method: "GET", headers }, session);
  if (!session) upstream.setTimeout(30_000, () => upstream.destroy(new Error("The remote viewer did not answer")));
  upstream.once("upgrade", (response, remote, remoteHead) => {
    if (!session) upstream.setTimeout(0);
    remote.setTimeout?.(0);
    writeUpgrade(socket, response);
    activeSockets.add(socket);
    activeSockets.add(remote);
    const release = () => {
      activeSockets.delete(socket);
      activeSockets.delete(remote);
    };
    // `pipe` forwards no error, so a reset on one end must end the other.
    const teardown = () => {
      socket.destroy();
      remote.destroy();
    };
    socket.on("error", teardown);
    remote.on("error", teardown);
    socket.once("close", release);
    remote.once("close", release);
    if (head.length) remote.write(head);
    if (remoteHead.length) socket.write(remoteHead);
    socket.pipe(remote).pipe(socket);
  });
  upstream.once("response", (response) => {
    response.resume();
    socket.destroy();
  });
  upstream.once("error", () => socket.destroy());
  socket.once("close", () => upstream.destroy());
  upstream.end();
}

function listen(server, port) {
  return new Promise((resolve) => {
    const onError = (error) => {
      server.off("listening", onListening);
      resolve({ ok: false, error });
    };
    const onListening = () => {
      server.off("error", onError);
      resolve({ ok: true });
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

export async function startDesktopCompanionRelay({
  access,
  staticDir,
  session,
  voice,
  ports = [8798, 18_798, 28_798],
}) {
  const normalized = desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: access });
  if (!normalized) throw new Error("The saved remote computer credential is invalid");
  if (normalized.e2e !== undefined && !session) throw new Error("Missing encrypted desktop connection");
  for (const port of ports) {
    const activeSockets = new Set();
    const server = createServer((req, res) => {
      if (!isLoopbackHost(req.headers.host) || !allowedOrigin(req.headers.origin, req.headers.host)) {
        return json(res, 403, { error: "forbidden: loopback client required" });
      }
      let pathname;
      try {
        pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        return json(res, 400, { error: "invalid request target" });
      }
      if (pathname.startsWith("/api/") || pathname.startsWith("/vps-viewer/")) {
        return proxyDesktopCompanionApi(req, res, normalized, session);
      }
      return serveStatic(req, res, staticDir);
    });
    server.on("upgrade", (req, socket, head) => {
      // Node removes its own error listener from a socket it hands to `upgrade`.
      socket.on("error", () => socket.destroy());
      if (!isLoopbackHost(req.headers.host) || !allowedOrigin(req.headers.origin, req.headers.host)) {
        return socket.destroy();
      }
      proxyDesktopCompanionUpgrade(req, socket, head, normalized, activeSockets, session);
    });
    const result = await listen(server, port);
    if (result.ok) return {
      server,
      port,
      access: normalized,
      speech: session ? pairedSpeech(`http://127.0.0.1:${server.address().port}`, normalized, session, voice) : null,
      close() {
        for (const socket of activeSockets) socket.destroy();
        activeSockets.clear();
        session?.shutdown();
        server.close();
      },
    };
    server.close();
    if (result.error?.code !== "EADDRINUSE") throw result.error;
  }
  throw new Error("Every desktop companion relay port is already in use");
}
