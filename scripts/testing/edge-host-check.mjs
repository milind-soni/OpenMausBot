// What a visitor does with a Cloud home that stands behind a hosting proxy which rewrites the Host header: a small proxy of
// that kind, and the visits through it. Built-in modules only, so the image's workflow runs it as it is:
//   OMB_EDGE_SECRET=<bootstrap secret> node scripts/testing/edge-host-check.mjs <edge host:port> <public name>
// server/cloud-home-edge-host.test.ts runs the same visits against the server from source behind the real edge config.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { pathToFileURL } from "node:url";

/** The proxy: `Host` becomes the machine's address, the client is named in CF-Connecting-IP (never the visitor's own copy) and a
 * visitor's X-Forwarded-For passes on as it came. `x-test-client` says which client a visit is. */
export async function startRewritingProxy({ host, port, localAddress, rewrittenHost = "10.20.30.40:8080", namesClient = true }) {
  const forward = (req) => {
    const headers = { ...req.headers, host: rewrittenHost, "x-forwarded-proto": "https" };
    delete headers["cf-connecting-ip"];
    delete headers["x-test-client"];
    if (namesClient) headers["cf-connecting-ip"] = String(req.headers["x-test-client"] ?? "203.0.113.9");
    return request({ host, port, localAddress, method: req.method, path: req.url, headers, agent: false });
  };
  const server = createServer((req, res) => {
    const up = forward(req);
    up.on("response", (answer) => { res.writeHead(answer.statusCode, answer.headers); res.flushHeaders(); answer.on("error", () => res.destroy()); answer.pipe(res); });
    up.on("error", (error) => { if (!res.headersSent) res.writeHead(502); res.end(String(error)); });
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  server.on("upgrade", (req, socket, head) => {
    const up = forward(req);
    const lines = (answer) => `HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\n${Object.entries(answer.headers).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`;
    up.on("upgrade", (answer, peer, first) => {
      socket.write(lines(answer));
      if (first.length) socket.write(first);
      if (head.length) peer.write(head);
      for (const [from, to] of [[peer, socket], [socket, peer]]) { from.on("error", () => to.destroy()); from.on("close", () => to.destroy()); from.pipe(to); }
    });
    up.on("response", (answer) => { socket.end(`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); answer.resume(); });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
    up.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); } };
}

/** One request; `until` ends a stream once its text matches. */
export function visit({ port, host = "127.0.0.1", localAddress }, method, path, { headers = {}, body, until } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, localAddress, method, path, agent: false, headers: { ...headers, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) } });
    const timer = setTimeout(() => req.destroy(new Error(`${method} ${path}: no answer in 20 s`)), 20_000);
    const done = (answer, text, upgraded = false) => {
      clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(text); } catch { /* a page or a stream */ }
      resolve({ status: answer.statusCode, headers: answer.headers, text, json, upgraded });
      if (until || upgraded) req.destroy();
    };
    req.on("response", (answer) => {
      let text = "";
      answer.on("data", (chunk) => { text += chunk; if (until?.test(text)) done(answer, text); });
      answer.on("end", () => done(answer, text));
      answer.on("error", reject);
    });
    req.on("upgrade", (answer, socket, head) => {
      let text = head.toString("latin1");
      const seen = () => { if (!until || until.test(text)) { done(answer, text, true); socket.destroy(); } };
      socket.on("data", (chunk) => { text += chunk.toString("latin1"); seen(); });
      socket.on("error", () => {});
      seen();
    });
    req.on("error", (error) => { clearTimeout(timer); reject(error); });
    req.end(body);
  });
}

const PAIRING = "/api/cloud/pairing";
/** The hosting side's signed request for a pairing window (server/cloud-home.ts cloudRequestSignature). */
export function signedPairing(secret) {
  const body = JSON.stringify({ label: "MausBot app (Cloud)", ttlSeconds: 300 });
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const hash = createHash("sha256").update(body).digest("base64url");
  const signature = createHmac("sha256", secret).update(`v1\n${timestamp}\n${nonce}\nPOST\n${PAIRING}\n${hash}`).digest("base64url");
  return { body, headers: { "content-type": "application/json", "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce, "x-omb-cloud-signature": `v1=${signature}` } };
}

/** A wrong pairing signature: it counts toward the lockout of whoever the edge says sent it (10 a minute). */
export const wrongPairing = (at, headers = {}) => {
  const signed = signedPairing("w".repeat(43));
  return visit(at, "POST", PAIRING, { body: signed.body, headers: { ...signed.headers, ...headers } }).then((answer) => answer.status);
};

const UPGRADE = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };

/** Every kind of visit, through the proxy at `port`. Throws with what went wrong; returns what it saw. */
export async function visitThroughProxy({ port, name, secret }) {
  const at = { port }, origin = `https://${name}`, foreign = "https://elsewhere.example.test";
  const must = (what, ok, answer) => { if (!ok) throw new Error(`${what}: ${answer.status} ${answer.text?.slice(0, 300)}`); passed.push(what); };
  const passed = [];
  const json = { "content-type": "application/json" };

  let answer = await visit(at, "GET", "/");
  must("a page", answer.status === 200 && /<title/i.test(answer.text), answer);
  answer = await visit(at, "GET", "/api/health");
  must("the health check", answer.status === 200 && answer.json?.app === "openmausbot", answer);
  answer = await visit(at, "GET", "/api/bots", { headers: { host: "127.0.0.1" } });
  must("a visitor who is not signed in is nobody", answer.status === 401 || answer.status === 403, answer);

  const signed = signedPairing(secret);
  const window = await visit(at, "POST", PAIRING, signed);
  must("a signed pairing", window.status === 200 && Boolean(window.json?.code), window);
  answer = await visit(at, "POST", "/api/auth/pair", { headers: { ...json, origin }, body: JSON.stringify({ code: window.json.code, cookie: true }) });
  const set = String(answer.headers["set-cookie"] ?? "");
  must("a sign-in sets a Secure cookie", answer.status === 200 && /;\s*Secure/i.test(set) && /HttpOnly/i.test(set), answer);
  const cookie = { cookie: set.split(";")[0] };

  const bots = await visit(at, "GET", "/api/bots?messages=0", { headers: cookie });
  must("the signed-in person's bots", bots.status === 200 && bots.json?.bots?.length > 0, bots);
  const hook = JSON.stringify({ name: "Edge check", prompt: "Read it.", botId: bots.json.bots[0].id, enabled: true });
  answer = await visit(at, "POST", "/api/webhooks", { headers: { ...json, ...cookie, origin: foreign }, body: hook });
  must("a change from another site's page is refused", answer.status === 403, answer);
  const made = await visit(at, "POST", "/api/webhooks", { headers: { ...json, ...cookie, origin }, body: hook });
  must("a change from the home's own page", made.status === 201, made);
  const address = new URL(made.json.credential.url);
  must("a webhook's address has the public name", address.origin === origin, made);
  answer = await visit(at, "POST", address.pathname.replace(/[^/]+$/, "wrong"), { headers: json, body: "{}" });
  must("a webhook with a wrong secret is refused", answer.status === 401, answer);
  answer = await visit(at, "POST", address.pathname, { headers: json, body: JSON.stringify({ hello: "there" }) });
  must("a webhook", answer.status === 202, answer);

  const file = randomBytes(3 * 1024 * 1024);
  answer = await visit(at, "POST", "/api/files?name=edge-check.bin", { headers: { ...cookie, origin, "content-type": "application/octet-stream" }, body: file });
  must("a 3 MB upload", answer.status === 201, answer);

  answer = await visit(at, "GET", "/api/events", { headers: { ...cookie, accept: "text/event-stream" }, until: /data: [^]+?\n\n/ });
  must("the event stream, not held back", answer.status === 200 && /text\/event-stream/.test(answer.headers["content-type"]), answer);
  answer = await visit(at, "GET", "/api/events", { headers: { ...cookie, ...UPGRADE, origin }, until: /\{"/ });
  must("a WebSocket", answer.status === 101 && answer.upgraded, answer);
  answer = await visit(at, "GET", "/api/events", { headers: { ...cookie, ...UPGRADE, origin: foreign } });
  must("a WebSocket from another site's page is refused", answer.status === 403, answer);

  // Ten wrong tries lock one client out, whatever X-Forwarded-For it writes, and no one else.
  for (let i = 0; i < 10; i++) must(`wrong try ${i + 1}`, await wrongPairing(at, { "x-test-client": "198.51.100.7", "x-forwarded-for": `192.0.2.${i}` }) === 401, { status: "not 401" });
  must("the client who tried is locked out", await wrongPairing(at, { "x-test-client": "198.51.100.7", "x-forwarded-for": "192.0.2.99" }) === 429, { status: "not 429" });
  must("another client is not", await wrongPairing(at, { "x-test-client": "198.51.100.8" }) === 401, { status: "not 401" });
  return passed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [edge = "", name = ""] = process.argv.slice(2);
  const [host, port] = edge.split(":");
  const proxy = await startRewritingProxy({ host, port: Number(port) });
  try {
    const passed = await visitThroughProxy({ port: proxy.port, name, secret: process.env.OMB_EDGE_SECRET ?? "" });
    console.log(`through a proxy that rewrites Host: ${passed.length} checks passed\n${passed.join("\n")}`);
  } finally { await proxy.close(); }
}
