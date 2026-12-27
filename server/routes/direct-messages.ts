import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ownerEmail } from "../../shared/bot-owner.ts";
import { personKey } from "../person-key.ts";
import type { TeamPeople } from "../team-people.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const peer = z.string().trim().min(3).max(254).transform(ownerEmail);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const MAX_FILE = 4 * 1024 * 1024;
const MAX_ENCODED = Math.ceil(MAX_FILE / 3) * 4;
const attachment = z.object({
  name: z.string().trim().min(1).max(180).refine(name =>
    ![".", ".."].includes(name) && !/[/\\:%?#\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name) && Buffer.byteLength(name) <= 255),
  base64: z.string().min(4).max(MAX_ENCODED).transform((value, ctx) => {
    const bytes = Buffer.from(value, "base64");
    if (!bytes.length || bytes.length > MAX_FILE || bytes.toString("base64") !== value) {
      ctx.addIssue({ code: "custom", message: "Invalid file" });
      return z.NEVER;
    }
    return bytes;
  }),
}).strict();
const send = z.object({ peer, text: z.string().trim().max(8000), nonce: z.string().uuid(), thread: id.optional(), attachment: attachment.optional() })
  .strict().refine(data => data.text || data.attachment);
const read = z.object({ peer, through: id, thread: id.optional() }).strict();
const page = z.object({ peer, before: z.coerce.number().pipe(id), thread: z.coerce.number().pipe(id).optional(), file: z.coerce.number().pipe(id).optional() });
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
  const columns = db.prepare("PRAGMA table_info(messages)").all();
  for (const [name, type] of [["thread", "INTEGER"], ["filename", "TEXT"], ["data", "BLOB"]]) {
    if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS replies ON messages(thread,id) WHERE thread IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS file_sender ON messages(sender) WHERE data IS NOT NULL");
  const pair = "((sender=? AND recipient=?) OR (sender=? AND recipient=?))";
  const fields = "id, sender, text, at, thread, filename, length(data) AS bytes";
  const timeline = (thread: boolean) => db.prepare(`SELECT ${fields} FROM messages
    WHERE ${pair} AND id < ? ${thread ? "AND thread=?" : ""} ORDER BY id DESC LIMIT ?`);
  return {
    list: db.prepare(`
      SELECT chat.peer, last.at, chat.unread, last.sender, substr(last.text, 1, ${LINE}) AS text FROM (
        SELECT peer, MAX(id) AS latest, MAX(unread) AS unread FROM (
          SELECT recipient AS peer, id, 0 AS unread FROM messages WHERE sender=?
          UNION ALL
          SELECT sender AS peer, id, 1-seen AS unread FROM messages WHERE recipient=?
        ) GROUP BY peer
      ) AS chat JOIN messages AS last ON last.id = chat.latest ORDER BY chat.latest DESC`),
    page: timeline(false),
    replies: timeline(true),
    root: db.prepare(`SELECT ${fields} FROM messages WHERE ${pair} AND id=? AND thread IS NULL`),
    file: db.prepare(`SELECT filename, data FROM messages WHERE ${pair} AND id=? AND data IS NOT NULL`),
    sent: db.prepare("SELECT id FROM messages WHERE sender=? AND recipient=? AND nonce=?"),
    used: db.prepare("SELECT sum(length(data)) AS bytes FROM messages WHERE sender=? AND data IS NOT NULL"),
    send: db.prepare("INSERT INTO messages(sender,recipient,nonce,text,at,thread,filename,data) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING"),
    read: db.prepare("UPDATE messages SET seen=1 WHERE recipient=? AND sender=? AND id<=? AND seen=0 AND (? IS NULL OR thread=? OR id=?)"),
    leave: db.prepare("DELETE FROM messages WHERE sender=? OR recipient=?"),
  };
}

export function createDirectRoutes(dir: string, people: TeamPeople, changed: (person: string) => void, sessionLive: (id: string) => boolean): RouteHandler {
  let store: ReturnType<typeof openMessages> | undefined;
  const messages = () => store ??= openMessages(dir);
  people.onRemoval(email => { messages().leave.run(key(email), key(email)); });
  return async ({ path, method, url, req, res, json, auth, readBody }) => {
    if (path !== "/api/team/direct") return PASS;
    res.setHeader("Cache-Control", "private, no-store");
    if (method !== "GET" && method !== "POST") return json(res, 405, { error: "Method not allowed" });
    if (auth.kind !== "session" || auth.session.membershipAuthority !== "team" || !auth.session.email) {
      return json(res, 403, { error: "Team membership required" });
    }
    const body = method === "POST" ? await readBody(req, MAX_ENCODED + 64 * 1024) : null;
    const email = ownerEmail(auth.session.email);
    if (!sessionLive(auth.session.id) || !people.has(email)) return json(res, 403, { error: "Team membership required" });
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
    const parsed = method === "POST" ? z.union([send, read]).safeParse(body) : page.safeParse({
      peer: url.searchParams.get("peer"), before: url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER,
      thread: url.searchParams.get("thread") ?? undefined, file: url.searchParams.get("file") ?? undefined,
    });
    if (!parsed.success) return json(res, 400, { error: "Invalid message request" });
    const data = parsed.data;
    if (data.peer === email || !people.has(data.peer)) return json(res, 404, { error: "No such teammate" });
    // The session always supplies one side of the pair. Admin scope never grants access to a different pair.
    const other = key(data.peer);
    const pair = [me, other, other, me];
    const root = data.thread && db.root.get(...pair, data.thread);
    if (data.thread && !root) return json(res, 404, { error: "No such conversation" });
    if ("before" in data) {
      if (data.file) {
        const file = db.file.get(...pair, data.file);
        if (!(file?.data instanceof Uint8Array)) return json(res, 404, { error: "No such file" });
        return json(res, 200, { name: file.filename, base64: Buffer.from(file.data).toString("base64") });
      }
      const rows = data.thread ? db.replies.all(...pair, data.before, data.thread, PAGE + 1) : db.page.all(...pair, data.before, PAGE + 1);
      const message = ({ id, sender, at, text, thread, filename, bytes }: typeof rows[number]) => ({
        id, mine: sender === me, at, text, ...(thread && { thread }), ...(filename && { attachment: { name: filename, bytes } }),
      });
      return json(res, 200, { rich: true, earlier: rows.length > PAGE, messages: rows.slice(0, PAGE).reverse().map(message),
        ...(root && { root: message(root) }) });
    }
    if ("through" in data) {
      const thread = data.thread ?? null;
      if (db.read.run(me, other, data.through, thread, thread, thread).changes) changed(me);
    } else {
      const file = data.attachment;
      if (file && !db.sent.get(me, other, data.nonce) && Number(db.used.get(me)?.bytes) + file.base64.length > 256 * 1024 * 1024) {
        return json(res, 413, { error: "Direct message storage full" });
      }
      if (db.send.run(me, other, data.nonce, data.text || `📎 ${file?.name}`, Date.now(), data.thread ?? null, file?.name ?? null, file?.base64 ?? null).changes) {
        changed(me);
        changed(other);
      }
    }
    return json(res, 200, { ok: true });
  };
}
