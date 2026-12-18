import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const RETENTION_MS = 30 * 86_400_000;
export const CLAIM_MS = 15 * 60_000;
const MAX_ATTEMPTS = 4;
const MAX_PENDING = 100;
const MAX_QUEUES = 16;
const MAX_RECEIPTS = 50_000;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");

export class QueueError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Role = "producer" | "worker";
type Head = {
  id: string; state: "queued" | "running" | "review"; attempts: number; readyAt: number;
  expiresAt: number | null; reviewId: string | null; claimHash: string | null; receivedAt: number;
};
type Outcome = "done" | "retry" | "review";
type Resolution = "done" | "retry" | "skip";
type Claim = { status: "empty" | "paused" | "busy" } | { status: "waiting"; readyAt: number } | { status: "review"; id: string }
  | { status: "claimed"; id: string; attempt: number; expiresAt: number; body: string };
type Access = { role: Role; token: string };

function open(path: string) {
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS queues (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, producer TEXT NOT NULL, worker TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS jobs (
        seq INTEGER PRIMARY KEY, queue TEXT NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
        id TEXT NOT NULL UNIQUE, keyHash TEXT NOT NULL, bodyHash TEXT NOT NULL, body BLOB,
        state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, receivedAt INTEGER NOT NULL,
        readyAt INTEGER NOT NULL, expiresAt INTEGER, reviewId TEXT, claimHash TEXT, finishedAt INTEGER,
        UNIQUE(queue, keyHash)
      );
      CREATE INDEX IF NOT EXISTS jobs_pending ON jobs(queue,seq) WHERE finishedAt IS NULL;
      CREATE INDEX IF NOT EXISTS jobs_finished ON jobs(finishedAt) WHERE finishedAt IS NOT NULL;
      CREATE TABLE IF NOT EXISTS transitions (
        seq INTEGER PRIMARY KEY, queue TEXT NOT NULL, job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        at INTEGER NOT NULL, action TEXT NOT NULL, attempt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS transitions_job ON transitions(job);
      CREATE INDEX IF NOT EXISTS transitions_queue ON transitions(queue,seq);
      CREATE INDEX IF NOT EXISTS transitions_at ON transitions(queue,at,action);
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function createAutomationQueues(path: string, now = Date.now) {
  let connection: DatabaseSync | undefined;
  const db = () => connection ??= open(path);
  function transaction<T>(action: (sql: DatabaseSync, time: number) => T): T {
    const sql = db();
    sql.exec("BEGIN IMMEDIATE");
    try {
      const result = action(sql, now());
      sql.exec("COMMIT");
      return result;
    } catch (error) {
      sql.exec("ROLLBACK");
      throw error;
    }
  }

  function check(id: string, access?: Access) {
    const row = (connection || existsSync(path)) && db().prepare("SELECT producer, worker, paused FROM queues WHERE id=?").get(id);
    if (access && (!row || !timingSafeEqual(Buffer.from(hash(access.token)), Buffer.from(String(row[access.role]))))) {
      throw new QueueError(401, "Invalid queue or credential");
    }
    if (!row) throw new QueueError(404, "Unknown queue");
    return Boolean(row.paused);
  }

  function audit(queue: string, id: string, time: number, action: string, attempts: number) {
    db().prepare("INSERT INTO transitions(queue,job,at,action,attempt) VALUES(?,?,?,?,?)").run(queue, id, time, action, attempts);
  }

  function head(queue: string, time: number) {
    const job = db().prepare(`SELECT id,state,attempts,readyAt,expiresAt,reviewId,claimHash,receivedAt FROM jobs
      WHERE queue=? AND finishedAt IS NULL ORDER BY seq LIMIT 1`).get(queue) as Head | undefined;
    // An interrupted worker may already have committed an external purchase. Only reconciliation can release this head.
    if (job?.state === "running" && job.expiresAt !== null && job.expiresAt <= time) {
      job.reviewId = randomUUID();
      db().prepare("UPDATE jobs SET state='review', expiresAt=NULL, reviewId=? WHERE id=?").run(job.reviewId, job.id);
      audit(queue, job.id, time, "expired", job.attempts);
      job.state = "review";
      job.expiresAt = null;
    }
    return job;
  }

  function seal(queue: string, id: string, body: Buffer) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", readFileSync(path + ".key"), nonce);
    cipher.setAAD(Buffer.from(queue + ":" + id));
    const data = Buffer.concat([cipher.update(body), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), data]);
  }

  function unseal(queue: string, id: string, body: Uint8Array) {
    const cipher = createDecipheriv("aes-256-gcm", readFileSync(path + ".key"), body.subarray(0, 12));
    cipher.setAAD(Buffer.from(queue + ":" + id));
    cipher.setAuthTag(body.subarray(12, 28));
    return Buffer.concat([cipher.update(body.subarray(28)), cipher.final()]);
  }

  function create(name: string) {
    return transaction((sql) => {
      if (Number(sql.prepare("SELECT count(*) AS n FROM queues").get()!.n) >= MAX_QUEUES) throw new QueueError(409, "Queue limit reached");
      if (!existsSync(path + ".key")) {
        if (sql.prepare("SELECT 1 FROM queues LIMIT 1").get()) throw new QueueError(503, "Missing queue key");
        writeFileSync(path + ".key", randomBytes(32), { flag: "wx", mode: 0o600, flush: true });
      }
      const id = randomUUID(), producer = secret(), worker = secret();
      sql.prepare("INSERT INTO queues(id,name,producer,worker) VALUES(?,?,?,?)").run(id, name, hash(producer), hash(worker));
      return { id, name, producer, worker };
    });
  }

  function enqueue(queue: string, token: string, key: string, body: Buffer) {
    return transaction((sql, time) => {
      const paused = check(queue, { role: "producer", token });
      const keyHash = hash(key), bodyHash = hash(body);
      const known = sql.prepare("SELECT id,bodyHash FROM jobs WHERE queue=? AND keyHash=?").get(queue, keyHash);
      if (known) {
        if (known.bodyHash !== bodyHash) throw new QueueError(409, "Delivery key already used for different content");
        return { id: String(known.id), duplicate: true };
      }
      if (paused) throw new QueueError(409, "Queue paused");
      sql.prepare("DELETE FROM jobs WHERE seq IN (SELECT seq FROM jobs WHERE finishedAt < ? ORDER BY finishedAt LIMIT 100)").run(time - RETENTION_MS);
      if (Number(sql.prepare("SELECT count(*) AS n FROM jobs WHERE queue=? AND finishedAt IS NULL").get(queue)!.n) >= MAX_PENDING ||
          Number(sql.prepare("SELECT count(*) AS n FROM jobs").get()!.n) >= MAX_RECEIPTS) {
        throw new QueueError(429, "Queue capacity reached");
      }
      const id = randomUUID();
      sql.prepare(`INSERT INTO jobs(queue,id,keyHash,bodyHash,body,state,receivedAt,readyAt)
        VALUES(?,?,?,?,?,'queued',?,?)`).run(queue, id, keyHash, bodyHash, seal(queue, id, body), time, time);
      audit(queue, id, time, "accepted", 0);
      return { id, duplicate: false };
    });
  }

  function claim(queue: string, token: string, claimId: string) {
    return transaction<Claim>((sql, time) => {
      if (check(queue, { role: "worker", token })) return { status: "paused" };
      const job = head(queue, time);
      if (!job) return { status: "empty" };
      if (job.state === "review") return { status: "review", id: job.id };
      const claimHash = hash(claimId);
      if (job.state === "running" && job.claimHash !== claimHash) return { status: "busy" };
      if (job.readyAt > time) return { status: "waiting", readyAt: job.readyAt };
      if (job.state === "queued") {
        job.attempts++;
        job.expiresAt = time + CLAIM_MS;
        sql.prepare("UPDATE jobs SET state='running',attempts=?,claimHash=?,expiresAt=? WHERE id=?")
          .run(job.attempts, claimHash, job.expiresAt, job.id);
        audit(queue, job.id, time, "claimed", job.attempts);
      }
      const body = sql.prepare("SELECT body FROM jobs WHERE id=?").get(job.id)!.body as Uint8Array;
      return { status: "claimed", id: job.id, attempt: job.attempts, expiresAt: job.expiresAt!, body: unseal(queue, job.id, body).toString("base64") };
    });
  }

  function settle(queue: string, id: string, action: Outcome | Resolution, actor: { token: string; claimId: string } | { reviewId: string }) {
    const worker = "token" in actor ? actor : undefined;
    return transaction((sql, time) => {
      check(queue, worker && { role: "worker", token: worker.token });
      const job = head(queue, time);
      if (worker && action === "done" && sql.prepare("SELECT 1 FROM jobs WHERE queue=? AND id=? AND state='done' AND claimHash=?")
        .get(queue, id, hash(worker.claimId))) return { status: "done" };
      if (!job || job.id !== id || (worker
        ? job.state !== "running" || job.claimHash !== hash(worker.claimId) || action === "skip"
        : job.state !== "review" || action === "review" || !("reviewId" in actor) || job.reviewId !== actor.reviewId)) throw new QueueError(409, "Job or claim is no longer current");
      const retry = action === "retry" && (!worker || job.attempts < MAX_ATTEMPTS);
      const finished = action === "done" || action === "skip";
      const status = finished ? action : retry ? "queued" : "review";
      const delay = retry && worker ? 5_000 * 2 ** (job.attempts - 1) : 0;
      sql.prepare(`UPDATE jobs SET state=?, readyAt=?, expiresAt=NULL, finishedAt=?, body=CASE WHEN ? THEN NULL ELSE body END,
        claimHash=?, reviewId=?, attempts=? WHERE id=?`).run(status, time + delay, finished ? time : null, Number(finished),
        finished && worker ? job.claimHash : null, status === "review" ? randomUUID() : null, !worker && retry ? 0 : job.attempts, job.id);
      audit(queue, job.id, time, worker ? (action === "retry" && !retry ? "exhausted" : action) : "admin-" + action, job.attempts);
      return { status };
    });
  }

  function inspect(queue: string) {
    return transaction((sql, time) => {
      const paused = check(queue);
      const job = head(queue, time);
      const pending = sql.prepare("SELECT count(*) AS n FROM jobs WHERE queue=? AND finishedAt IS NULL").get(queue)!.n;
      const history = sql.prepare("SELECT job,at,action,attempt FROM transitions WHERE queue=? ORDER BY seq DESC LIMIT 100").all(queue);
      return { paused, pending, head: job ? { id: job.id, state: job.state, attempts: job.attempts, receivedAt: job.receivedAt,
        readyAt: job.readyAt, expiresAt: job.expiresAt, reviewId: job.reviewId } : null, history };
    });
  }

  function report(queue: string) {
    return transaction((sql, time) => {
      check(queue);
      head(queue, time);
      const day = 86_400_000;
      const counts = sql.prepare(`SELECT action, sum(at >= ?) AS last24h, count(*) AS last7d
        FROM transitions WHERE queue=? AND at>=? GROUP BY action ORDER BY action`).all(time - day, queue, time - 7 * day);
      return { asOf: time, counts };
    });
  }

  function manage(queue: string, action: "pause" | "resume" | "delete" | Role) {
    return transaction((sql, time) => {
      check(queue);
      if (action === "delete") {
        if (head(queue, time)) throw new QueueError(409, "Resolve pending work before deletion");
        sql.prepare("DELETE FROM queues WHERE id=?").run(queue);
      } else if (action === "pause" || action === "resume") {
        sql.prepare("UPDATE queues SET paused=? WHERE id=?").run(Number(action === "pause"), queue);
      } else {
        const token = secret();
        sql.prepare(action === "producer" ? "UPDATE queues SET producer=? WHERE id=?" : "UPDATE queues SET worker=? WHERE id=?").run(hash(token), queue);
        return { token };
      }
      return { ok: true };
    });
  }

  return { create, check, enqueue, claim, settle, inspect, report, manage,
    list: () => db().prepare("SELECT id,name,paused FROM queues ORDER BY rowid").all(),
    close: () => { connection?.close(); connection = undefined; } };
}
