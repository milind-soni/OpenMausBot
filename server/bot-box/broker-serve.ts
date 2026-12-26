import { randomBytes } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { Agent as HttpsAgent, globalAgent as nodeAgent, request as httpsRequest } from "node:https";
import { pipeline } from "node:stream";

import { unsendableHeader, unusableCredentialBody } from "./broker-headers.ts";
import { MAX_REFUSABLE_CALL_BYTES, refusedCallAnswer } from "./broker-mcp-refusal.ts";
import { MCP_SSE_POST_PREFIX, McpSseEndpointError, rewriteMcpSseEndpoint } from "./broker-mcp-sse.ts";
import { forwardableHeaders, relayableHeaders, sameOrigin, upstreamUrl } from "./broker-shared.ts";
import type { BrokerGrant } from "./broker.ts";

export interface ServeBrokerGrantInput {
  req: IncomingMessage;
  res: ServerResponse;
  grant: BrokerGrant;
  grantName: string;
  path: string;
  query: string;
  prefix: string;
  /** The POST addresses this grant's legacy SSE servers announced. */
  sseEndpoints: Map<string, URL>;
  /** The grant's credential is a sign-in. Refused with HTTP 401, `renew` puts another token in `grant.headers` (false: there
   * is none) and the request goes out once more. `failed` answers one that stays refused, and a POST its server never
   * answered; `body` is null when it was too large to keep. The request is also sent on to another path of its server, as
   * an engine connected to it itself does. */
  signIn?: { renew(): Promise<boolean>; failed(why: "refused" | "unreachable", body: Buffer | null): void };
  /** Test seam: the upstream request function. */
  request?: typeof httpRequest;
  onForwarded?: () => void;
  onRefused?: () => void;
  log?: (line: string) => void;
}

const MAX_REDIRECTS = 3;

/** Lets go of an idle connection after 4 s, as an engine's own client does (Node's agent: 5 s). Many servers close one
 * after 5 s, and a call that goes out in that moment is lost. Through a proxy where Node's own agent uses one. */
const IDLE = { keepAlive: true, timeout: 4_000, proxyEnv: nodeAgent.options.proxyEnv };
const httpAgent = new HttpAgent(IDLE), httpsAgent = new HttpsAgent(IDLE);

/** The address the server sends this same request on to, on its own origin: the saved headers go nowhere else. */
function redirectedTo(answer: IncomingMessage, from: URL): URL | null {
  if ((answer.statusCode !== 307 && answer.statusCode !== 308) || !answer.headers.location) return null;
  try {
    const to = new URL(answer.headers.location, from);
    return sameOrigin(to, from.href) ? to : null;
  } catch { return null; }
}

const refuse = (req: IncomingMessage, res: ServerResponse, status: number, error: string): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error }));
  req.resume();
};

/** Forwards one request to a broker grant's fixed upstream, adding its saved headers and stripping any client sent. */
export function serveBrokerGrant(input: ServeBrokerGrantInput): void {
  const { req, res, grant, grantName, path, query, prefix, sseEndpoints, signIn, request: requestFn } = input;
  const log = input.log ?? ((line: string) => console.warn(line));
  const ssePost = grant.mcpSse && path.startsWith(MCP_SSE_POST_PREFIX);
  const upstream = ssePost ? sseEndpoints.get(path) : upstreamUrl(grant.upstream, path, query);
  if (ssePost && (!upstream || query || req.method !== "POST")) return refuse(req, res, 404, "not_found");
  if (!upstream) return refuse(req, res, 502, "bad_upstream");
  // Security: an announced POST address was checked when it was registered; check again before any header goes on.
  if (ssePost && !sameOrigin(upstream, grant.upstream)) return refuse(req, res, 404, "not_found");
  // A saved key Node cannot put in a header (a control character, a character beyond Latin-1) fails this request
  // with words naming it, never the process: the request would throw where it is built.
  const unsendable = unsendableHeader(grant.headers);
  const unusable = (header: string) => {
    input.onRefused?.();
    res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" }).end(unusableCredentialBody(grant.mcpServer ? `the MCP server ${grant.mcpServer}` : grantName, header));
    req.resume();
  };
  if (unsendable) return unusable(unsendable);
  const sseOpening = grant.mcpSse && req.method === "GET" && !path;
  const relay = (answer: IncomingMessage, from: URL) => {
    const rewrite = sseOpening && answer.statusCode === 200 && answer.headers["content-type"]?.toLowerCase().startsWith("text/event-stream");
    const responseHeaders = relayableHeaders(answer.headers);
    if (rewrite) delete responseHeaders["content-length"];
    try {
      // The head goes on as soon as the upstream sends it: an engine waits only so long for one, however long the body takes.
      // A rewritten stream sends its head with the checked announcement, so a refused one still answers 502.
      if (!rewrite) res.writeHead(answer.statusCode ?? 502, responseHeaders).flushHeaders();
      else for (const [name, value] of Object.entries(responseHeaders)) res.setHeader(name, value);
    } catch { answer.resume(); res.destroy(); return; }
    if (rewrite) {
      let registered: string | undefined;
      const rewritten = rewriteMcpSseEndpoint(from, (endpoint) => {
        registered = `${MCP_SSE_POST_PREFIX}${randomBytes(16).toString("hex")}`;
        sseEndpoints.set(registered, endpoint);
        return `${prefix}${registered}`;
      });
      res.once("close", () => { if (registered) sseEndpoints.delete(registered); rewritten.destroy(); answer.destroy(); });
      rewritten.once("error", (error) => {
        answer.destroy();
        if (!(error instanceof McpSseEndpointError) || res.headersSent) { res.destroy(); return; }
        input.onRefused?.();
        log(`refused the MCP server ${grant.mcpServer ?? grantName}: ${error.message}`);
        for (const name of res.getHeaderNames()) res.removeHeader(name);
        res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify({ error: "mcp_sse_endpoint_refused", message: error.message }));
      });
      answer.once("error", () => { rewritten.destroy(); res.destroy(); });
      answer.pipe(rewritten).pipe(res);
      return;
    }
    pipeline(answer, res, () => {});
  };
  // Legacy SSE clients read RPC replies on the GET stream and discard successful POST response bodies.
  const mcpServer = req.method === "POST" && !ssePost ? grant.mcpServer : undefined;
  const sent: Buffer[] = [];
  let sentBytes = 0;
  if (mcpServer || signIn) req.on("data", (chunk: Buffer) => { sentBytes += chunk.length; if (sentBytes <= MAX_REFUSABLE_CALL_BYTES) sent.push(chunk); });
  /** Calls `then` with the client's whole body once it has sent it; null when it was too large to keep. */
  const onceSent = (then: (kept: Buffer | null) => void): void => {
    const go = () => then(sentBytes <= MAX_REFUSABLE_CALL_BYTES ? Buffer.concat(sent) : null);
    if (req.readableEnded) go(); else req.once("end", go);
  };
  let forwarded: ReturnType<typeof httpRequest> | undefined;
  let renewed = false;
  let redirects = 0;
  res.on("close", () => forwarded?.destroy());

  /** For an answer that sends the request on (`onward`) or refuses its credential. */
  const decide = async (answer: IncomingMessage, at: URL, onward: URL | null, kept: Buffer | null): Promise<void> => {
    if (onward && kept && redirects++ < MAX_REDIRECTS) {
      answer.resume();
      if (!res.destroyed) forward(onward, kept);
      return;
    }
    if (answer.statusCode === 401 && signIn) {
      const another = !renewed && await signIn.renew();
      renewed = true;
      answer.resume();
      if (res.destroyed) return;
      if (!another) signIn.failed("refused", kept);
      else if (kept) forward(at, kept);
      else refuse(req, res, 503, "sign_in_renewed_send_again");
      return;
    }
    const sentCredentials = Object.values(grant.headers).some((value) => value !== "");
    const refusal = mcpServer && answer.statusCode === 401 && kept ? refusedCallAnswer(mcpServer, sentCredentials, kept.toString("utf8"), grant.mcpApp) : null;
    if (refusal === null) return relay(answer, at);
    answer.resume();
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(refusal);
  };

  /** Sends the request to `to`: the client's own body as it comes, or `kept`, that body when it goes out again. */
  const forward = (to: URL, kept?: Buffer): boolean => {
    const headers = forwardableHeaders(req.headers);
    for (const [name, value] of Object.entries(grant.headers)) headers[name.toLowerCase()] = value;
    headers.host = to.host;
    if (sseOpening) headers["accept-encoding"] = "identity";
    const tls = to.protocol === "https:", send = requestFn ?? (tls ? httpsRequest : httpRequest);
    let handled = false;
    let outgoing: ReturnType<typeof httpRequest>;
    try {
      outgoing = send({ protocol: to.protocol, host: to.hostname.replace(/^\[|\]$/g, ""), port: to.port || (tls ? 443 : 80), agent: tls ? httpsAgent : httpAgent, method: req.method, path: `${to.pathname}${to.search}`, headers }, (answer) => {
        const onward = signIn ? redirectedTo(answer, to) : null;
        if (!onward && (answer.statusCode !== 401 || !(mcpServer || signIn))) return relay(answer, to);
        handled = true;
        onceSent((kept) => void decide(answer, to, onward, kept).catch(() => relay(answer, to)));
      });
    } catch {
      unusable(unsendableHeader(headers) ?? "a header");
      return false;
    }
    forwarded = outgoing;
    // An upstream may hang up before all of a request arrived; the rest is still read for its answer.
    outgoing.on("close", () => { if (handled) req.resume(); });
    outgoing.on("error", () => {
      if (handled) return;
      if (res.headersSent) { res.destroy(); return; }
      if (signIn && req.method === "POST") { handled = true; onceSent((body) => signIn.failed("unreachable", body)); return; }
      res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "upstream_unreachable" }));
    });
    if (!kept) req.pipe(outgoing);
    else if (kept.length) outgoing.end(kept);
    else outgoing.end();
    return true;
  };
  if (forward(upstream)) input.onForwarded?.();
}
