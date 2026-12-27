import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ownerEmail } from "../../shared/bot-owner.ts";
import { personKey } from "../person-key.ts";
import type { TeamPeople } from "../team-people.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const peer = z.string().trim().min(3).max(254).transform(ownerEmail);
const send = z.object({ peer, text: z.string().trim().min(1).max(8000), nonce: z.string().uuid() }).strict();
const read = z.object({ peer, through: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
const PAGE = 60;
const LINE = 200;
const key = (email: string) => personKey({ email, id: "" });

function openMessages(dir: string) {
  const folder = join(dir, "team-direct");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(folder, "messages.sqlite"));
  db.exec(`
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL,
      nonce TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0,
      UNIQUE (sender, recipient, nonce)
    );
    CREATE INDEX IF NOT EXISTS conversation ON messages(sender,recipient,id);
    CREATE INDEX IF NOT EXISTS received ON messages(recipient,sender,id);
  `);
  return {
    list: db.prepare(`
      SELECT chat.peer, last.at, chat.unread, last.sender, substr(last.text, 1, ${LINE}) AS text FROM (
        SELECT peer, MAX(id) AS latest, MAX(unread) AS unread FROM (
          SELECT recipient AS peer, id, 0 AS unread FROM messages WHERE sender=?
          UNION ALL
          SELECT sender AS peer, id, 1-seen AS unread FROM messages WHERE recipient=?
        ) GROUP BY peer
      ) AS chat JOIN messages AS last ON last.id = chat.latest ORDER BY chat.latest DESC`),
    page: db.prepare(`SELECT id, sender, text, at FROM messages
      WHERE ((sender=? AND recipient=?) OR (sender=? AND recipient=?)) AND id < ?
      ORDER BY id DESC LIMIT ?`),
    send: db.prepare("INSERT INTO messages(sender,recipient,nonce,text,at) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING"),
    read: db.prepare("UPDATE messages SET seen=1 WHERE recipient=? AND sender=? AND id<=? AND seen=0"),
    leave: db.prepare("DELETE FROM messages WHERE sender=? OR recipient=?"),
  };
}

export function createDirectRoutes(dir: string, people: TeamPeople, changed: (person: string) => void): RouteHandler {
  let store: ReturnType<typeof openMessages> | undefined;
  const messages = () => store ??= openMessages(dir);
  people.onChange((email, change) => {
    if (change === "left") messages().leave.run(key(email), key(email));
  });
  return async ({ path, method, url, req, res, json, auth, readBody }) => {
    if (path !== "/api/team/direct") return PASS;
    res.setHeader("Cache-Control", "private, no-store");
    if (method !== "GET" && method !== "POST") return json(res, 405, { error: "Method not allowed" });
    if (auth.kind !== "session" || auth.session.membershipAuthority !== "team" || !auth.session.email) {
      return json(res, 403, { error: "Team membership required" });
    }
    const body = method === "POST" ? await readBody(req) : null;
    const email = ownerEmail(auth.session.email);
    if (!people.has(email)) return json(res, 403, { error: "Team membership required" });
    const me = key(email);
    const db = messages();
    if (method === "GET" && !url.searchParams.has("peer")) {
      const roster = new Map(people.list().map(person => [key(person.email), person.email]));
      const chats = db.list.all(me, me).flatMap(row => {
        const email = roster.get(String(row.peer));
        return email ? [{ email, at: row.at, unread: Boolean(row.unread), last: { text: row.text, mine: row.sender === me } }] : [];
      });
      return json(res, 200, { chats });
    }
    const parsed = method === "POST" ? z.union([send, read]).safeParse(body) : z.object({
      peer, before: z.coerce.number().int().positive(),
    }).safeParse({ peer: url.searchParams.get("peer"), before: url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER });
    if (!parsed.success) return json(res, 400, { error: "Invalid message request" });
    const data = parsed.data;
    if (data.peer === email || !people.has(data.peer)) return json(res, 404, { error: "No such teammate" });
    // The session always supplies one side of the pair. Admin scope never grants access to a different pair.
    const other = key(data.peer);
    if ("before" in data) {
      const rows = db.page.all(me, other, other, me, data.before, PAGE + 1);
      return json(res, 200, { earlier: rows.length > PAGE, messages: rows.slice(0, PAGE).reverse()
        .map(({ id, sender, at, text }) => ({ id, mine: sender === me, at, text })) });
    }
    if ("through" in data) {
      if (db.read.run(me, other, data.through).changes) changed(me);
    } else if (db.send.run(me, other, data.nonce, data.text, Date.now()).changes) {
      changed(me);
      changed(other);
    }
    return json(res, 200, { ok: true });
  };
}
