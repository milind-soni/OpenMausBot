// A loopback-only stand-in for Discord's REST API and Gateway: /users/@me, /gateway/bot, channel messages, and a
// minimal Gateway v10 session with Identify, Resume, heartbeats and MESSAGE_CREATE dispatches. Every token is synthetic.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";

export interface FakeDiscordBot {
  id: string;
  username: string;
  globalName?: string;
}

export interface FakeDiscordPushMessage {
  id?: string;
  channelId: string;
  guildId?: string;
  author: { id: string; username?: string; globalName?: string; bot?: boolean };
  memberNick?: string;
  content?: string;
  mentions?: Array<{ id: string; username?: string }>;
  replyToMessageId?: string;
  referencedAuthorId?: string;
  referencedAuthorBot?: boolean;
  timestamp?: string;
  type?: number;
  webhookId?: string;
}

export interface FakeDiscordSent {
  token: string;
  channelId: string;
  body: Record<string, unknown>;
}

export interface FakeDiscordGatewaySession {
  id: string;
  token: string;
  seq: number;
  events: Array<{ seq: number; t: string; d: unknown }>;
}

export interface FakeDiscord {
  restBase: string;
  gatewayUrl: string;
  sent: FakeDiscordSent[];
  identifies: Array<Record<string, unknown>>;
  resumes: Array<Record<string, unknown>>;
  heartbeats: Array<{ token: string; seq: unknown }>;
  closes: Array<{ token?: string; code: number }>;
  pushMessage(token: string, message: FakeDiscordPushMessage): { payload: Record<string, unknown>; sequence: number };
  pushRawDispatch(token: string, event: string, data: unknown): number;
  dropConnection(token: string): void;
  requestHeartbeat(token: string): void;
  failNextRest(status: number, body?: unknown, headers?: Record<string, string>): void;
  close(): Promise<void>;
}

const API = "/api/v10";

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export async function startFakeDiscord(
  bots: Record<string, FakeDiscordBot>,
  options: { heartbeatIntervalMs?: number; rejectIntents?: boolean } = {},
): Promise<FakeDiscord> {
  const identities = new Map(Object.entries(bots));
  const sessions = new Map<string, FakeDiscordGatewaySession>();
  const byToken = new Map<string, FakeDiscordGatewaySession>();
  const sockets = new Map<string, WebSocket>();
  const sent: FakeDiscordSent[] = [];
  const identifies: Array<Record<string, unknown>> = [];
  const resumes: Array<Record<string, unknown>> = [];
  const heartbeats: Array<{ token: string; seq: unknown }> = [];
  const closes: Array<{ token?: string; code: number }> = [];
  let restFailure: { status: number; body?: unknown; headers?: Record<string, string> } | null = null;
  let nextMessage = 900_000_000_000_000_001n;
  let nextSent = 1;
  let nextSession = 1;
  let port = 0;
  const gatewayUrl = () => `ws://127.0.0.1:${port}/gateway`;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const authorization = String(req.headers.authorization ?? "");
      const token = /^Bot (.+)$/u.exec(authorization)?.[1] ?? "";
      const identity = identities.get(token);
      if (!identity) return json(res, 401, { message: "401: Unauthorized", code: 0 });

      if (req.method === "GET" && url.pathname === `${API}/users/@me`) {
        return json(res, 200, { id: identity.id, username: identity.username, global_name: identity.globalName ?? null, bot: true });
      }
      if (req.method === "GET" && url.pathname === `${API}/gateway/bot`) {
        return json(res, 200, {
          url: gatewayUrl(),
          shards: 1,
          session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 },
        });
      }
      const channel = /^\/api\/v10\/channels\/([^/]+)\/messages$/u.exec(url.pathname);
      if (req.method === "POST" && channel) {
        if (restFailure) {
          const failure = restFailure;
          restFailure = null;
          return json(res, failure.status, failure.body ?? { message: "Discord request failed", code: 0 }, failure.headers);
        }
        const body = JSON.parse(await readBody(req) || "{}") as Record<string, unknown>;
        if (typeof body.content !== "string" || !body.content.trim() || body.content.length > 2000) {
          return json(res, 400, { message: "Invalid message content", code: 50006 });
        }
        const channelId = decodeURIComponent(channel[1]!);
        sent.push({ token, channelId, body });
        return json(res, 200, { id: String(nextSent++), channel_id: channelId, content: body.content });
      }
      return json(res, 404, { message: "404: Not Found", code: 0 });
    })();
  });

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const activeSocket = (token: string) => {
    const session = byToken.get(token);
    return session ? sockets.get(session.id) : undefined;
  };
  const sendFrame = (socket: WebSocket | undefined, frame: Record<string, unknown>) => {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  };
  const dispatch = (session: FakeDiscordGatewaySession, event: string, data: unknown): number => {
    session.seq += 1;
    const seq = session.seq;
    session.events.push({ seq, t: event, d: data });
    if (session.events.length > 500) session.events.splice(0, session.events.length - 500);
    sendFrame(sockets.get(session.id), { op: 0, t: event, s: seq, d: data });
    return seq;
  };

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname !== "/gateway") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket) => {
    let token = "";
    let session: FakeDiscordGatewaySession | undefined;
    const interval = options.heartbeatIntervalMs ?? 25;
    sendFrame(ws, { op: 10, d: { heartbeat_interval: interval } });
    ws.on("error", () => {});
    ws.on("message", (data: Buffer) => {
      let frame: { op?: unknown; d?: unknown };
      try {
        frame = JSON.parse(data.toString()) as { op?: unknown; d?: unknown };
      } catch {
        return;
      }
      if (frame.op === 1) {
        heartbeats.push({ token, seq: frame.d ?? null });
        sendFrame(ws, { op: 11 });
        return;
      }
      if (frame.op === 2) {
        const payload = frame.d && typeof frame.d === "object" ? frame.d as Record<string, unknown> : {};
        identifies.push(payload);
        const candidate = typeof payload.token === "string" ? payload.token : "";
        const bot = identities.get(candidate);
        if (!bot) {
          ws.close(4004, "Authentication failed");
          return;
        }
        if (options.rejectIntents) {
          ws.close(4014, "Disallowed intents");
          return;
        }
        token = candidate;
        const previous = byToken.get(token);
        if (previous) sessions.delete(previous.id);
        const id = `fake-session-${nextSession++}`;
        session = { id, token, seq: 1, events: [] };
        sessions.set(id, session);
        byToken.set(token, session);
        sockets.set(id, ws);
        sendFrame(ws, {
          op: 0,
          t: "READY",
          s: session.seq,
          d: {
            v: 10,
            user: { id: bot.id, username: bot.username, bot: true },
            session_id: session.id,
            resume_gateway_url: gatewayUrl(),
            guilds: [],
            application: { id: bot.id, flags: 0 },
          },
        });
        return;
      }
      if (frame.op === 6) {
        const payload = frame.d && typeof frame.d === "object" ? frame.d as Record<string, unknown> : {};
        resumes.push(payload);
        const candidate = typeof payload.token === "string" ? payload.token : "";
        const wanted = typeof payload.session_id === "string" ? sessions.get(payload.session_id) : undefined;
        const from = typeof payload.seq === "number" ? payload.seq : 0;
        if (!wanted || !identities.has(candidate) || wanted.token !== candidate || options.rejectIntents) {
          sendFrame(ws, { op: 9, d: false });
          return;
        }
        token = candidate;
        session = wanted;
        sockets.set(session.id, ws);
        for (const event of session.events) {
          if (event.seq > from) sendFrame(ws, { op: 0, t: event.t, s: event.seq, d: event.d });
        }
        sendFrame(ws, { op: 0, t: "RESUMED", s: session.seq, d: {} });
      }
    });
    ws.on("close", (code) => {
      closes.push({ ...(token ? { token } : {}), code });
      if (session && sockets.get(session.id) === ws) sockets.delete(session.id);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  return {
    restBase: `http://127.0.0.1:${port}${API}`,
    gatewayUrl: gatewayUrl(),
    sent,
    identifies,
    resumes,
    heartbeats,
    closes,
    pushMessage(token, message) {
      const id = message.id ?? String(nextMessage++);
      const payload: Record<string, unknown> = {
        id,
        channel_id: message.channelId,
        ...(message.guildId ? { guild_id: message.guildId } : {}),
        author: {
          id: message.author.id,
          username: message.author.username ?? "ada",
          ...(message.author.globalName ? { global_name: message.author.globalName } : {}),
          bot: message.author.bot ?? false,
        },
        ...(message.memberNick ? { member: { nick: message.memberNick } } : {}),
        content: message.content ?? "",
        ...(message.mentions ? { mentions: message.mentions } : {}),
        ...(message.replyToMessageId ? { message_reference: { message_id: message.replyToMessageId } } : {}),
        ...(message.referencedAuthorId
          ? { referenced_message: { id: message.replyToMessageId ?? "0", author: { id: message.referencedAuthorId, bot: message.referencedAuthorBot ?? false } } }
          : {}),
        ...(message.timestamp ? { timestamp: message.timestamp } : {}),
        ...(message.type === undefined ? {} : { type: message.type }),
        ...(message.webhookId ? { webhook_id: message.webhookId } : {}),
      };
      const session = byToken.get(token);
      if (!session) throw new Error("fake Discord: no Gateway session for token");
      const sequence = dispatch(session, "MESSAGE_CREATE", payload);
      return { payload, sequence };
    },
    pushRawDispatch(token, event, data) {
      const session = byToken.get(token);
      if (!session) throw new Error("fake Discord: no Gateway session for token");
      return dispatch(session, event, data);
    },
    dropConnection(token) {
      activeSocket(token)?.terminate();
    },
    requestHeartbeat(token) {
      sendFrame(activeSocket(token), { op: 1, d: null });
    },
    failNextRest(status, body, headers) {
      restFailure = { status, ...(body === undefined ? {} : { body }), ...(headers ? { headers } : {}) };
    },
    close: async () => {
      for (const socket of sockets.values()) socket.terminate();
      sockets.clear();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
