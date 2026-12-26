// The URL MCP servers someone signed in to, as a bot's engine reaches them: at this server's own address, with a bearer of
// its own. The sign-in's token goes on each request here and never to the engine, so one that ends during a turn is
// renewed without the engine starting again. A sign-in nothing can renew, and a key, go to the engine as they are.
// Security: a bearer belongs to one bot in one conversation. Every request reads that bot's server, as its settings and its
// tool selection allow it now, and the sign-in its turn may use now, a member's own only in a turn that acts for them. One
// McpOAuthManager holds each sign-in and renews it once, however many calls ask.
import { createHash } from "node:crypto";

import type { BrokerGrant } from "./bot-box/broker.ts";
import { trimmedHeaderValues } from "./bot-box/broker-headers.ts";
import { MAX_REFUSABLE_CALL_BYTES, signInRefusedText, signInWantedText } from "./bot-box/broker-mcp-refusal.ts";
import { serveBrokerGrant } from "./bot-box/broker-serve.ts";
import type { McpServerSpec, RemoteMcpSpec } from "./contracts.ts";
import { failure, type RpcId } from "./harness-mcp-request.ts";
import { SERVER_UNREACHED } from "./mcp-http.ts";
import { signedInHeaders, type McpOAuthManager } from "./mcp-oauth.ts";
import { PASS, type RouteContext } from "./routes/pass.ts";

export const SIGNED_IN_MCP_PATH = "/api/internal/signed-in/mcp/";
/** `<name>/<mark>/<since>`, then a legacy SSE server's POST address. */
const ADDRESS = /^([a-z][a-z0-9_-]{0,31})\/([a-f0-9]{16})\/\d+(\/\.mcp-sse\/[a-f0-9]{32})?$/;

type Conversation = { botId: string; threadId: string };
type Turn = Conversation & { generation: string };
type SignIn = { oauth: Pick<McpOAuthManager, "accessToken" | "authState" | "renewableSince" | "tokenRefused">; person: string | null };

export interface SignedInMcpDeps {
  /** The server as this bot may use it now, its Vault key read; undefined when it is off, gone or not the bot's to use. */
  server(at: Conversation, name: string): Promise<McpServerSpec | undefined>;
  /** The sign-in this conversation may use for the server now (`person`: a member's own); null without one. */
  signIn(at: Conversation, name: string, url: string): SignIn | null;
  /** The conversation's bearer for these servers; null when the turn has ended. */
  mint(turn: Turn): string | null;
  /** Whose bearer an Authorization header carries. */
  holder(authorization: string | undefined): Conversation | null;
  /** This server's own loopback address, `http://127.0.0.1:<port>`. */
  origin: string;
}

/** What a server is reached as: with another address, transport or person it is another server to the engine. The same in
 * every conversation of a bot, so an engine started ahead for the next one has it right (engine-prestart.ts). */
const markOf = (server: RemoteMcpSpec, person: string | null): string =>
  createHash("sha256").update(JSON.stringify([server.url, server.type, person])).digest("hex").slice(0, 16);

const changedText = (name: string) => `The MCP server "${name}" was changed or turned off while you worked, so nothing ran. Don't retry: as it is set now, it works from the next message.`;
const notRenewedText = (name: string) => `Could not reach this MCP server's sign-in service to renew the sign-in to ${name}, so nothing ran. Try once more in a minute; if it still fails, tell the person.`;

/** Answers a request that goes nowhere, `text` as a tool call's result. Never with HTTP 401: an engine starts a sign-in of
 * its own on one. */
function say({ method, res, json }: Pick<RouteContext, "method" | "res" | "json">, body: unknown, text: string, ssePost: boolean): void {
  if (method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
  const frames = (Array.isArray(body) ? body : [body]) as Array<{ id?: RpcId; method?: unknown } | null | undefined>;
  // A legacy SSE client reads its replies on the stream, so there only the status and its text reach the engine.
  if (ssePost || body === undefined) return json(res, 403, { error: text });
  const replies = frames.flatMap((frame) => (frame && typeof frame === "object" && Object.hasOwn(frame, "id") ? [failure(frame.id ?? null, frame.method, text)] : []));
  if (!replies.length) { res.writeHead(202).end(); return; }
  json(res, 200, Array.isArray(body) ? replies : replies[0]);
}

function parsed(body: Buffer | null): unknown {
  try { return body ? JSON.parse(body.toString("utf8")) : undefined; } catch { return undefined; }
}

export function createSignedInMcp(deps: SignedInMcpDeps) {
  /** The POST addresses legacy SSE servers announced, by the random address each engine got instead. */
  const sseEndpoints = new Map<string, URL>();

  return {
    /** Those of a turn's servers that carry a sign-in this server can renew, at this server's address. It stays the same
     * through every renewal, so the engine stays warm, and changes with the server or a new sign-in. */
    mounts(custom: Record<string, McpServerSpec>, turn: Turn): Record<string, McpServerSpec> {
      const mounted: Record<string, McpServerSpec> = {};
      let bearer: string | null = null;
      for (const [name, server] of Object.entries(custom)) {
        const token = "url" in server ? /^Bearer (.+)$/.exec(server.headers.Authorization ?? "")?.[1] : undefined;
        if (!token || !("url" in server)) continue;
        const signIn = deps.signIn(turn, name, server.url), since = signIn?.oauth.renewableSince(name, server.url, token) ?? null;
        if (!signIn || since === null) continue;
        bearer ??= deps.mint(turn);
        if (!bearer) return {};
        mounted[name] = { type: server.type, url: `${deps.origin}${SIGNED_IN_MCP_PATH}${name}/${markOf(server, signIn.person)}/${since}`, headers: { authorization: `Bearer ${bearer}` } };
      }
      return mounted;
    },

    async route(ctx: RouteContext): Promise<typeof PASS | void> {
      const { req, res, path } = ctx;
      if (!path.startsWith(SIGNED_IN_MCP_PATH)) return PASS;
      const [, name, mark, ssePost = ""] = ADDRESS.exec(path.slice(SIGNED_IN_MCP_PATH.length)) ?? [];
      const at = deps.holder(req.headers.authorization);
      if (!name || !at) {
        req.resume();
        return ctx.json(res, name ? 403 : 404, { error: name ? "this conversation's access to its MCP servers has ended" : "no such MCP server" });
      }
      const refuse = async (text: string) => say(ctx, ctx.method === "POST" ? await ctx.readBody(req, MAX_REFUSABLE_CALL_BYTES) : undefined, text, ssePost !== "");
      const server = await deps.server(at, name);
      if (!server || !("url" in server)) return refuse(changedText(name));
      const signIn = deps.signIn(at, name, server.url);
      if (!signIn) return refuse(signInWantedText(name));
      if (markOf(server, signIn.person) !== mark) return refuse(changedText(name));
      const { oauth, person } = signIn;
      const signedIn = () => oauth.authState(name, server.url) === "signed-in";
      let token = await oauth.accessToken(name, server.url), renewalAnswered = true;
      if (!token) return refuse(signedIn() ? notRenewedText(name) : signInWantedText(name));
      if (res.destroyed) return;

      // The team's saved headers never ride along with a member's own sign-in.
      const headers = (access: string) => signedInHeaders(person ? {} : trimmedHeaderValues(server.headers), access);
      const grant: BrokerGrant = { upstream: server.url, headers: headers(token), mcpServer: name, ...(server.type === "sse" ? { mcpSse: true as const } : {}) };
      serveBrokerGrant({
        req, res, grant, grantName: name, path: ssePost, query: ctx.url.search, prefix: path.slice(0, path.length - ssePost.length), sseEndpoints,
        signIn: {
          async renew() {
            const refused = token!;
            renewalAnswered = await oauth.tokenRefused(name, server.url, refused).catch(() => "unknown") !== "unknown";
            token = await oauth.accessToken(name, server.url).catch(() => null);
            if (!token || token === refused) return false;
            grant.headers = headers(token);
            return true;
          },
          failed: (why, body) => say(ctx, parsed(body), why === "unreachable" ? SERVER_UNREACHED : !signedIn() ? signInWantedText(name)
            : renewalAnswered ? signInRefusedText(name) : notRenewedText(name), ssePost !== ""),
        },
      });
    },
  };
}

export type SignedInMcp = ReturnType<typeof createSignedInMcp>;
