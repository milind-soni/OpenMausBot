import { randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";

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
  sseEndpoints: WeakMap<BrokerGrant, Map<string, URL>>;
  /** Test seam: the upstream request function. */
  request?: typeof httpRequest;
  onForwarded?: () => void;
  onRefused?: () => void;
  log?: (line: string) => void;
}

const refuse = (req: IncomingMessage, res: ServerResponse, status: number, error: string): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error }));
  req.resume();
};

/** Forwards one request to a broker grant's fixed upstream, adding its saved headers and stripping any client sent. */
export function serveBrokerGrant(input: ServeBrokerGrantInput): void {
  const { req, res, grant, grantName, path, query, prefix, sseEndpoints, request: requestFn } = input;
  const log = input.log ?? ((line: string) => console.warn(line));
  const ssePost = grant.mcpSse && path.startsWith(MCP_SSE_POST_PREFIX);
  const upstream = ssePost ? sseEndpoints.get(grant)?.get(path) : upstreamUrl(grant.upstream, path, query);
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
  const headers = forwardableHeaders(req.headers);
  for (const [name, value] of Object.entries(grant.headers)) headers[name.toLowerCase()] = value;
  headers.host = upstream.host;
  const sseOpening = grant.mcpSse && req.method === "GET" && !path;
  if (sseOpening) headers["accept-encoding"] = "identity";
  const send = requestFn ?? (upstream.protocol === "https:" ? httpsRequest : httpRequest);
  const relay = (answer: IncomingMessage) => {
    const rewrite = sseOpening && answer.statusCode === 200 && answer.headers["content-type"]?.toLowerCase().startsWith("text/event-stream");
    const responseHeaders = relayableHeaders(answer.headers);
    if (rewrite) delete responseHeaders["content-length"];
    try {
      // A rewritten stream sends its head with the checked announcement, so a refused one still answers 502.
      if (!rewrite) res.writeHead(answer.statusCode ?? 502, responseHeaders);
      else for (const [name, value] of Object.entries(responseHeaders)) res.setHeader(name, value);
    } catch { answer.resume(); res.destroy(); return; }
    if (rewrite) {
      let endpoints = sseEndpoints.get(grant);
      if (!endpoints) { endpoints = new Map(); sseEndpoints.set(grant, endpoints); }
      let registered: string | undefined;
      const rewritten = rewriteMcpSseEndpoint(upstream, (endpoint) => {
        registered = `${MCP_SSE_POST_PREFIX}${randomBytes(16).toString("hex")}`;
        endpoints.set(registered, endpoint);
        return `${prefix}${registered}`;
      });
      res.once("close", () => { if (registered) endpoints.delete(registered); rewritten.destroy(); answer.destroy(); });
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
    answer.pipe(res);
  };
  // Legacy SSE clients read RPC replies on the GET stream and discard successful POST response bodies.
  const mcpServer = req.method === "POST" && !ssePost ? grant.mcpServer : undefined;
  const sent: Buffer[] = [];
  let sentBytes = 0;
  if (mcpServer) req.on("data", (chunk: Buffer) => { sentBytes += chunk.length; if (sentBytes <= MAX_REFUSABLE_CALL_BYTES) sent.push(chunk); });
  let forwarded: ReturnType<typeof httpRequest>;
  try {
    forwarded = send({ protocol: upstream.protocol, host: upstream.hostname, port: upstream.port || (upstream.protocol === "https:" ? 443 : 80), method: req.method, path: `${upstream.pathname}${upstream.search}`, headers }, (answer) => {
      if (!mcpServer || answer.statusCode !== 401) return relay(answer);
      const decide = () => {
        const sentCredentials = Object.values(grant.headers).some((value) => value !== "");
        const refusal = sentBytes <= MAX_REFUSABLE_CALL_BYTES ? refusedCallAnswer(mcpServer, sentCredentials, Buffer.concat(sent).toString("utf8"), grant.mcpApp) : null;
        if (refusal === null) return relay(answer);
        answer.resume();
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(refusal);
      };
      if (req.readableEnded) decide(); else req.once("end", decide);
    });
  } catch {
    return unusable(unsendableHeader(headers) ?? "a header");
  }
  input.onForwarded?.();
  forwarded.on("error", () => { if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "upstream_unreachable" })); else res.destroy(); });
  req.pipe(forwarded);
  res.on("close", () => forwarded.destroy());
}
