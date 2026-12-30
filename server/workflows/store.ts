import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { RuleDraft, WorkflowAudience, WorkflowMutation, WorkflowOrigin } from "../../shared/workflows.ts";

export type WorkflowScope = { tenant: string; actor: string; audience: WorkflowAudience };
export type WorkflowBinding = { id: string; revision: number; origin: WorkflowOrigin; owner: string | null; botId?: string };
export type WorkflowStore = ReturnType<typeof createWorkflowStore>;
type Source = { personKey: string } | { botId: string } | { routineId: string } | { threadId: string } | { groupId: string };
type Intent = [scope: WorkflowScope, id: string, operation: string, mutation: WorkflowMutation<unknown>];
type Receipt = { status: "new" | "pending" } | { status: "complete"; resultRef: string };
type Write = (db: DatabaseSync, now: number, binding: WorkflowBinding) => string;

export class WorkflowError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const REVIEW_RETENTION_MS = 90 * 86_400_000;

const schema = `
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL, audience TEXT NOT NULL, owner TEXT,
    origin TEXT NOT NULL, botId TEXT, revision INTEGER NOT NULL, objective TEXT, skillId TEXT,
    createdAt INTEGER NOT NULL, hasGaps INTEGER NOT NULL DEFAULT 0,
    UNIQUE(tenant, audience, origin)
  );
  CREATE INDEX workflows_by_bot ON workflows(tenant, botId);
  CREATE TABLE workflow_revisions (
    workflowId TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, createdAt INTEGER NOT NULL, ruleFingerprint TEXT, modelFingerprint TEXT,
    PRIMARY KEY(workflowId, revision)
  );
  CREATE TABLE workflow_commands (
    tenant TEXT NOT NULL, actor TEXT NOT NULL, audience TEXT NOT NULL,
    workflowId TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    requestId TEXT NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','complete')), resultRef TEXT, createdAt INTEGER NOT NULL,
    PRIMARY KEY(tenant, actor, requestId)
  );
  CREATE INDEX workflow_commands_by_id ON workflow_commands(workflowId);
  CREATE TABLE workflow_results (
    id TEXT PRIMARY KEY, workflowId TEXT NOT NULL, revision INTEGER NOT NULL,
    runId TEXT, deliveryAt INTEGER, version INTEGER NOT NULL, sourceKey TEXT NOT NULL,
    threadId TEXT, messageId TEXT, turnId TEXT, botId TEXT, previousResultId TEXT,
    status TEXT NOT NULL, at INTEGER NOT NULL,
    UNIQUE(workflowId, sourceKey),
    FOREIGN KEY(workflowId, revision) REFERENCES workflow_revisions(workflowId, revision) ON DELETE CASCADE
  );
  CREATE INDEX workflow_results_history ON workflow_results(workflowId, at DESC);
  CREATE INDEX workflow_results_message ON workflow_results(threadId, messageId);
  CREATE TABLE workflow_outcomes (
    seq INTEGER PRIMARY KEY, resultId TEXT NOT NULL REFERENCES workflow_results(id) ON DELETE CASCADE,
    sourceEvent TEXT NOT NULL, actor TEXT, verdict TEXT, reasonCode TEXT, activeMs INTEGER,
    downstream TEXT, at INTEGER NOT NULL, UNIQUE(resultId, sourceEvent)
  );
  PRAGMA user_version = 1;
`;

const lessonSchema = `
  CREATE TABLE workflow_lessons (
    id TEXT PRIMARY KEY, workflowId TEXT NOT NULL, revision INTEGER NOT NULL,
    actor TEXT NOT NULL, deliveryAt INTEGER, botId TEXT, destination TEXT, baseDigest TEXT NOT NULL,
    draft TEXT, status TEXT NOT NULL CHECK(status IN ('suggested','saved','discarded')),
    createdAt INTEGER NOT NULL,
    FOREIGN KEY(workflowId, revision) REFERENCES workflow_revisions(workflowId, revision) ON DELETE CASCADE
  );
  CREATE INDEX workflow_lessons_by_workflow ON workflow_lessons(workflowId,createdAt DESC);
  PRAGMA user_version = 2;
`;

const ruleSchema = `
  CREATE TABLE workflow_comparisons (
    id TEXT PRIMARY KEY, workflowId TEXT NOT NULL, actor TEXT NOT NULL,
    lessonId TEXT NOT NULL REFERENCES workflow_lessons(id) ON DELETE CASCADE,
    snapshot TEXT NOT NULL, report TEXT NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE INDEX workflow_comparisons_expiry ON workflow_comparisons(createdAt);
  CREATE INDEX workflow_comparisons_by_lesson ON workflow_comparisons(lessonId);
  CREATE TABLE workflow_rules (
    workflowId TEXT NOT NULL, revision INTEGER NOT NULL, lessonId TEXT NOT NULL,
    draft TEXT NOT NULL, botId TEXT NOT NULL, previousRevision INTEGER NOT NULL,
    PRIMARY KEY(workflowId, revision),
    FOREIGN KEY(workflowId, revision) REFERENCES workflow_revisions(workflowId, revision) ON DELETE CASCADE
  );
  PRAGMA user_version = 3;
`;

const evidenceSchema = `
  CREATE INDEX workflows_by_thread ON workflows(tenant, audience, json_extract(origin, '$.threadId'));
  CREATE TABLE workflow_uses (
    workflowId TEXT NOT NULL, revision INTEGER NOT NULL, attempt TEXT NOT NULL,
    botId TEXT NOT NULL, threadId TEXT NOT NULL, holderSince INTEGER, lessonId TEXT, createdAt INTEGER NOT NULL,
    resultId TEXT UNIQUE REFERENCES workflow_results(id) ON DELETE CASCADE,
    checked INTEGER, beforeDigest TEXT, afterDigest TEXT,
    PRIMARY KEY(workflowId, attempt),
    FOREIGN KEY(workflowId, revision) REFERENCES workflow_revisions(workflowId, revision) ON DELETE CASCADE
  );
  CREATE INDEX workflow_uses_expiry ON workflow_uses(createdAt);
  PRAGMA user_version = 4;
`;

const setupSchema = `
  CREATE TABLE workflow_setups (
    workflowId TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE, actor TEXT NOT NULL,
    source TEXT NOT NULL, version INTEGER NOT NULL, draft TEXT NOT NULL, updatedAt INTEGER NOT NULL,
    preview TEXT, matches TEXT, routineId TEXT, stagedAt INTEGER, active INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(workflowId, actor)
  );
  CREATE INDEX workflow_setups_expiry ON workflow_setups(active,updatedAt);
  PRAGMA user_version = 5;
`;

const exampleSchema = `
  CREATE TABLE workflow_examples (
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL,
    selection TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','paused')),
    createdAt INTEGER NOT NULL, UNIQUE(tenant,selection)
  );
  CREATE INDEX workflow_examples_actor ON workflow_examples(tenant,actor,createdAt DESC);
  CREATE TABLE workflow_example_requests (
    tenant TEXT NOT NULL, actor TEXT NOT NULL, requestId TEXT NOT NULL,
    exampleId TEXT NOT NULL REFERENCES workflow_examples(id) ON DELETE CASCADE,
    PRIMARY KEY(tenant,actor,requestId)
  );
  CREATE INDEX workflow_example_requests_id ON workflow_example_requests(exampleId);
  PRAGMA user_version = 6;
`;

const authoritySchema = `
  CREATE TABLE workflow_authorities (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, workflowId TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    tenant TEXT NOT NULL, field TEXT NOT NULL, scope TEXT NOT NULL, department TEXT,
    botId TEXT NOT NULL, actor TEXT, createdAt INTEGER NOT NULL, sourceId TEXT, revision TEXT,
    expiresAt INTEGER, steps TEXT NOT NULL, cleared INTEGER NOT NULL DEFAULT 0, usedBy TEXT
  );
  CREATE INDEX authority_job ON workflow_authorities(workflowId, field, seq);
  CREATE INDEX authority_department ON workflow_authorities(tenant, department, field, seq);
  CREATE TABLE workflow_source_uses (
    workflowId TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE, attempt TEXT NOT NULL,
    botId TEXT NOT NULL, threadId TEXT NOT NULL, fields TEXT NOT NULL, digest TEXT NOT NULL,
    createdAt INTEGER NOT NULL, PRIMARY KEY(workflowId,attempt)
  );
  CREATE INDEX source_attempt ON workflow_source_uses(attempt,threadId);
  PRAGMA user_version = 9;
`;

const decisionSchema = `
  CREATE TABLE workflow_snoozes (
    tenant TEXT NOT NULL, actor TEXT NOT NULL, requestId TEXT NOT NULL,
    decision TEXT NOT NULL, version TEXT NOT NULL, until INTEGER NOT NULL,
    PRIMARY KEY(tenant, actor, requestId)
  );
  CREATE INDEX snoozed_decisions ON workflow_snoozes(tenant,actor,decision,version,until);
  CREATE TABLE workflow_reminders (
    tenant TEXT NOT NULL, decision TEXT NOT NULL, version TEXT NOT NULL, sentAt INTEGER NOT NULL,
    PRIMARY KEY(tenant,decision,version)
  );
  PRAGMA user_version = 10;
`;

const findingSchema = `
  CREATE TABLE workflow_finding_key (secret BLOB NOT NULL);
  INSERT INTO workflow_finding_key VALUES(randomblob(32));
  CREATE TABLE workflow_findings (
    workflowId TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    destinationId TEXT NOT NULL, digest TEXT NOT NULL, actor TEXT, requestId TEXT NOT NULL,
    creationKey TEXT NOT NULL UNIQUE, threadId TEXT UNIQUE, reason TEXT, createdAt INTEGER NOT NULL,
    PRIMARY KEY(workflowId, destinationId, digest)
  );
  PRAGMA user_version = 11;
`;

const reviewSchema = `
  CREATE TABLE workflow_review_policy (
    workflowId TEXT PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE,
    stepId TEXT NOT NULL, material TEXT NOT NULL, cohort TEXT NOT NULL, version INTEGER NOT NULL,
    auditRate REAL, reason TEXT
  );
  CREATE TABLE workflow_review_runs (
    workflowId TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    runId TEXT NOT NULL, cohort TEXT NOT NULL, version INTEGER NOT NULL, createdAt INTEGER NOT NULL,
    threadId TEXT NOT NULL, resultId TEXT UNIQUE REFERENCES workflow_results(id) ON DELETE CASCADE,
    outputDigest TEXT, category TEXT, sampled INTEGER, humanReview INTEGER REFERENCES workflow_outcomes(seq) ON DELETE SET NULL,
    PRIMARY KEY(workflowId, runId)
  );
  CREATE INDEX review_runs_expiry ON workflow_review_runs(createdAt);
  PRAGMA user_version = 13;
`;

const modelSchema = `
  CREATE TABLE workflow_model_reports (
    id TEXT PRIMARY KEY, workflowId TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    actor TEXT NOT NULL, snapshot TEXT NOT NULL, report TEXT NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE INDEX workflow_model_latest ON workflow_model_reports(workflowId, actor, snapshot);
  CREATE INDEX workflow_model_expiry ON workflow_model_reports(createdAt);
  PRAGMA user_version = 14;
`;

const campaignSchema = `
  CREATE TABLE workflow_campaigns (
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL, audience TEXT NOT NULL, target TEXT NOT NULL,
    source TEXT NOT NULL, reviewer TEXT NOT NULL, bots TEXT NOT NULL, version TEXT NOT NULL,
    report TEXT NOT NULL, UNIQUE(tenant,audience,target)
  );
  CREATE TABLE workflow_campaign_requests (
    tenant TEXT NOT NULL, actor TEXT NOT NULL, requestId TEXT NOT NULL, digest TEXT NOT NULL,
    campaignId TEXT NOT NULL REFERENCES workflow_campaigns(id) ON DELETE CASCADE,
    version TEXT NOT NULL, createdAt INTEGER NOT NULL, PRIMARY KEY(tenant,actor,requestId)
  );
  CREATE INDEX campaign_requests_by_id ON workflow_campaign_requests(campaignId);
  PRAGMA user_version = 16;
`;

export function requestUsed(db: DatabaseSync, tenant: string, actor: string, requestId: string) {
  const key = [tenant, actor, requestId] as const;
  return !!db.prepare(`SELECT 1 FROM workflow_commands WHERE tenant=? AND actor=? AND requestId=?
    UNION ALL SELECT 1 FROM workflow_example_requests WHERE tenant=? AND actor=? AND requestId=?
    UNION ALL SELECT 1 FROM workflow_snoozes WHERE tenant=? AND actor=? AND requestId=?
    UNION ALL SELECT 1 FROM workflow_campaign_requests WHERE tenant=? AND actor=? AND requestId=?`)
    .get(...key, ...key, ...key, ...key);
}

const batchSchema = `
  CREATE TABLE workflow_batches (
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, botId TEXT NOT NULL,
    workflowId TEXT NOT NULL, revision INTEGER NOT NULL, source TEXT NOT NULL, deliveryKey TEXT,
    createdAt INTEGER NOT NULL, slots INTEGER NOT NULL CHECK (slots IN (1,2)),
    reservedUsd REAL NOT NULL CHECK (reservedUsd=0), reservedBytes INTEGER NOT NULL CHECK (reservedBytes BETWEEN 1 AND 1024),
    reservedCount INTEGER NOT NULL CHECK (reservedCount BETWEEN 1 AND 20),
    epoch INTEGER NOT NULL DEFAULT 1, expires INTEGER, state TEXT NOT NULL,
    FOREIGN KEY(workflowId, revision) REFERENCES workflow_revisions(workflowId, revision) ON DELETE CASCADE
  );
  CREATE INDEX workflow_batch_history ON workflow_batches(workflowId, source);
  CREATE UNIQUE INDEX workflow_batch_active ON workflow_batches(workflowId) WHERE state='running';
  CREATE UNIQUE INDEX workflow_batch_bot ON workflow_batches(tenant,botId) WHERE state='running';
  CREATE TABLE workflow_batch_items (
    id TEXT PRIMARY KEY, batchId TEXT NOT NULL REFERENCES workflow_batches(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, resource TEXT NOT NULL, fingerprint TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
    state TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1, expires INTEGER, label TEXT,
    queuedAt INTEGER NOT NULL, startedAt INTEGER, waitMs INTEGER NOT NULL DEFAULT 0, runMs INTEGER NOT NULL DEFAULT 0,
    UNIQUE(batchId, position), UNIQUE(batchId, resource)
  );
  PRAGMA user_version = 15;
`;

export const SETUP_RETENTION_MS = 7 * 86_400_000;

function atomic<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = action();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function revokeMissingLessons(sql: DatabaseSync, now: number, tenant: string | null) {
  // Purge every copy, including revisions created by Undo. Keep revision numbers for past results.
  const lost = sql.prepare(`DELETE FROM workflow_rules AS r
    WHERE (? IS NULL OR workflowId IN (SELECT id FROM workflows WHERE tenant=?))
      AND NOT EXISTS (SELECT 1 FROM workflow_lessons l
        WHERE l.workflowId=r.workflowId AND l.id=r.lessonId AND l.draft IS NOT NULL)
    RETURNING workflowId, revision`).all(tenant, tenant);
  for (const { workflowId, revision } of lost) {
    sql.prepare(`UPDATE workflow_revisions SET ruleFingerprint=NULL, modelFingerprint=NULL
      WHERE workflowId=? AND revision=?`).run(workflowId, revision);
    const active = sql.prepare("UPDATE workflows SET revision=revision+1 WHERE id=? AND revision=?")
      .run(workflowId, revision);
    if (active.changes) sql.prepare("INSERT INTO workflow_revisions(workflowId,revision,createdAt) VALUES(?,?,?)")
      .run(workflowId, Number(revision) + 1, now);
  }
}

function open(path: string, now: number) {
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000");
    atomic(db, () => {
      const version = db.prepare("PRAGMA user_version").get()!.user_version;
      if (version === 0) db.exec(schema);
      if (version === 0 || version === 1) db.exec(lessonSchema);
      if (version === 0 || version === 1 || version === 2) db.exec(ruleSchema);
      if (version === 0 || version === 1 || version === 2 || version === 3) db.exec(evidenceSchema);
      if (typeof version === "number" && version >= 0 && version < 5) db.exec(setupSchema);
      if (typeof version === "number" && version >= 0 && version < 6) db.exec(exampleSchema);
      if (typeof version === "number" && version >= 0 && version < 7) {
        db.exec("ALTER TABLE workflow_examples ADD COLUMN job TEXT; PRAGMA user_version = 7");
      }
      if (typeof version === "number" && version >= 0 && version < 8) {
        // Suggestions were matched by the editor, not by their author. Never infer an editor's match from a suggestion.
        db.exec(`ALTER TABLE workflow_rules ADD COLUMN skillName TEXT;
          ALTER TABLE workflow_rules ADD COLUMN skillDigest TEXT;
          UPDATE workflow_rules AS r SET (skillName,skillDigest) = (
            SELECT destination,baseDigest FROM workflow_lessons l
            WHERE l.workflowId=r.workflowId AND l.id=r.lessonId AND l.status='saved'
          );
          PRAGMA user_version = 8`);
      }
      if (typeof version === "number" && version >= 0 && version < 9) db.exec(authoritySchema);
      if (typeof version === "number" && version >= 0 && version < 10) db.exec(decisionSchema);
      if (typeof version === "number" && version >= 0 && version < 11) db.exec(findingSchema);
      if (typeof version === "number" && version >= 0 && version < 12) {
        db.exec(`ALTER TABLE workflow_example_requests ADD COLUMN digest TEXT;
          CREATE UNIQUE INDEX workflow_copies_by_destination ON workflow_examples(
            tenant, json_extract(selection,'$.copyDigest'), json_extract(selection,'$.groupId'));
          PRAGMA user_version = 12`);
      }
      if (typeof version === "number" && version >= 0 && version < 13) db.exec(reviewSchema);
      if (typeof version === "number" && version >= 0 && version < 14) db.exec(modelSchema);
      if (typeof version === "number" && version >= 0 && version < 15) db.exec(batchSchema);
      if (typeof version === "number" && version >= 0 && version < 16) db.exec(campaignSchema);
      else if (version !== 16) throw new WorkflowError(503, "Unsupported workflow schema");
      revokeMissingLessons(db, now, null);
      db.prepare("DELETE FROM workflow_setups WHERE active=0 AND updatedAt<?").run(now - SETUP_RETENTION_MS);
      const cutoff = now - REVIEW_RETENTION_MS;
      db.prepare("DELETE FROM workflow_snoozes WHERE until<?").run(cutoff);
      db.prepare("DELETE FROM workflow_campaign_requests WHERE createdAt<?").run(cutoff);
      db.prepare("DELETE FROM workflow_batches WHERE createdAt<?").run(cutoff);
      db.prepare("DELETE FROM workflow_model_reports WHERE createdAt<?").run(cutoff);
      db.prepare("DELETE FROM workflow_review_runs WHERE createdAt<?").run(cutoff);
      db.prepare("DELETE FROM workflow_source_uses WHERE createdAt<?").run(cutoff);
      db.prepare("DELETE FROM workflow_uses WHERE createdAt<?").run(cutoff);
      db.prepare("DELETE FROM workflow_comparisons WHERE createdAt<?").run(cutoff);
      db.prepare("UPDATE workflows SET hasGaps=1 WHERE id IN (SELECT workflowId FROM workflow_results WHERE at<?)").run(cutoff);
      db.prepare("DELETE FROM workflow_results WHERE at<?").run(cutoff);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function canonical(value: unknown) {
  return JSON.stringify(value, (_, obj) =>
    obj && typeof obj === "object" && !Array.isArray(obj)
      ? Object.fromEntries(Object.keys(obj).sort().map(key => [key, obj[key]]))
      : obj);
}

function originKey(origin: WorkflowOrigin) {
  if (origin.kind === "routine") return canonical({ kind: origin.kind, routineId: origin.routineId });
  if (origin.kind === "work") return canonical({ kind: origin.kind, groupId: origin.groupId, threadId: origin.threadId });
  return canonical({ kind: origin.kind, botId: origin.botId, threadId: origin.threadId, messageId: origin.messageId });
}

function inScope({ actor, tenant, audience }: WorkflowScope) {
  return actor && tenant && (audience.kind !== "private" || audience.personKey === actor);
}

function conflict(): never {
  throw new WorkflowError(409, "Workflow changed or request already used. Refresh and try again.");
}

export function createWorkflowStore(path: string, now = Date.now) {
  let connection: DatabaseSync | undefined;
  let generation=0;
  const db = () => connection ??= open(path, now());

  function transaction<T>(action: (sql: DatabaseSync, time: number) => T) {
    return atomic(db(), () => action(db(), now()));
  }

  function lookupOrigin(tenant: string, id: string): WorkflowOrigin | undefined {
    // This reference is for resolving current source authority only. It cannot authorize a read.
    const row = db().prepare("SELECT origin FROM workflows WHERE tenant=? AND id=?").get(tenant, id);
    return row && JSON.parse(String(row.origin));
  }

  function get(scope: WorkflowScope, id: string): WorkflowBinding | undefined {
    if (!inScope(scope)) return;
    const row = db().prepare("SELECT origin, owner, botId, revision FROM workflows WHERE tenant=? AND audience=? AND id=?")
      .get(scope.tenant, canonical(scope.audience), id);
    if (!row) return;
    return {
      id, origin: JSON.parse(String(row.origin)), revision: Number(row.revision), owner: row.owner as string | null,
      ...(row.botId ? { botId: String(row.botId) } : {}),
    };
  }

  function find(scope: WorkflowScope, origin: WorkflowOrigin) {
    if (!inScope(scope)) return;
    const row = db().prepare("SELECT id FROM workflows WHERE tenant=? AND audience=? AND origin=?")
      .get(scope.tenant, canonical(scope.audience), originKey(origin));
    return row && get(scope, String(row.id));
  }

  function messageRules(scope: WorkflowScope, botId: string, threadId: string, includeSources=false) {
    if (!inScope(scope) || scope.audience.kind !== "private") return new Map<string, string>();
    const rows = db().prepare(`SELECT id,json_extract(origin,'$.messageId') messageId FROM workflows
      WHERE tenant=? AND audience=? AND json_extract(origin,'$.threadId')=? AND botId=?
      AND json_extract(origin,'$.kind')='message' AND (revision>1 OR ?)`)
      .all(scope.tenant, canonical(scope.audience), threadId, botId, Number(includeSources));
    return new Map(rows.map(row => [String(row.messageId), String(row.id)]));
  }

  function requireBinding(scope: WorkflowScope, id: string) {
    const binding = get(scope, id);
    if (!binding) throw new WorkflowError(404, "Unknown workflow");
    return binding;
  }

  function rule(scope: WorkflowScope, id: string, revision?: number) {
    const current = requireBinding(scope, id);
    const row = db().prepare(`SELECT v.revision, v.ruleFingerprint, v.modelFingerprint, r.draft,
      r.botId, r.lessonId, r.previousRevision, r.skillName, r.skillDigest FROM workflow_revisions v
      LEFT JOIN workflow_rules r USING(workflowId,revision) WHERE v.workflowId=? AND v.revision=?`)
      .get(id, revision ?? current.revision);
    if (!row || (row.ruleFingerprint && !row.draft)) throw new WorkflowError(409, "Rule unavailable");
    return {
      revision: Number(row.revision), activeLessonId: row.lessonId as string | null,
      draft: row.draft ? JSON.parse(String(row.draft)) as RuleDraft : null, botId: row.botId as string | null,
      skillName: row.skillName as string | null, skillDigest: row.skillDigest as string | null,
      previousRevision: row.previousRevision as number | null, ruleFingerprint: row.ruleFingerprint as string | null,
      modelFingerprint: row.modelFingerprint as string | null,
    };
  }

  function intent(time: number, create: boolean, [scope, id, operation, mutation]: Intent): Receipt {
    const binding = requireBinding(scope, id);
    const { tenant, actor } = scope;
    const audience = canonical(scope.audience);
    const { requestId, expectedRevision, input } = mutation;
    const digest = createHash("sha256").update(canonical({ expectedRevision, input })).digest("hex");
    const prior = db().prepare("SELECT * FROM workflow_commands WHERE tenant=? AND actor=? AND requestId=?")
      .get(tenant, actor, requestId);
    if (prior) {
      if (prior.workflowId !== id || prior.audience !== audience || prior.operation !== operation || prior.digest !== digest) conflict();
      return prior.status === "complete" ? { status: "complete", resultRef: String(prior.resultRef) } : { status: "pending" };
    }
    if (!create || binding.revision !== expectedRevision || requestUsed(db(), tenant, actor, requestId)) conflict();
    db().prepare(`INSERT INTO workflow_commands
      (tenant,actor,audience,workflowId,requestId,operation,digest,status,createdAt) VALUES (?,?,?,?,?,?,?,'pending',?)`)
      .run(tenant, actor, audience, id, requestId, operation, digest, time);
    return { status: "new" };
  }

  function finish(scope: WorkflowScope, id: string, requestId: string, resultRef: string) {
    const update = db().prepare(`UPDATE workflow_commands SET status='complete',resultRef=?
      WHERE tenant=? AND actor=? AND audience=? AND workflowId=? AND requestId=? AND status='pending'`)
      .run(resultRef, scope.tenant, scope.actor, canonical(scope.audience), id, requestId);
    if (!update.changes) conflict();
    return resultRef;
  }

  function beginEffect(...[scope,id,operation,mutation,pendingRef]: [...Intent, string?]) {
    return transaction((sql,time) => {
      const receipt=intent(time,true,[scope,id,operation,mutation]);
      if (receipt.status==="new" && pendingRef!==undefined)
        sql.prepare("UPDATE workflow_commands SET resultRef=? WHERE tenant=? AND actor=? AND requestId=?")
          .run(pendingRef,scope.tenant,scope.actor,mutation.requestId);
      return receipt;
    });
  }

  function completeEffect(...[scope, id, operation, mutation, ref, persist]: [...Intent, string, Write?]) {
    return transaction((_, time) => {
      const prior = intent(time, false, [scope, id, operation, mutation]);
      if (prior.status === "complete") return prior.resultRef === ref ? ref : conflict();
      if (persist && persist(db(), time, requireBinding(scope, id)) !== ref) conflict();
      return finish(scope, id, mutation.requestId, ref);
    });
  }

  function write(time: number, args: Intent, apply: Write) {
    const [scope, id, , mutation] = args;
    const prior = intent(time, true, args);
    if (prior.status === "complete") return prior.resultRef;
    if (prior.status === "pending") conflict();
    return finish(scope, id, mutation.requestId, apply(db(), time, requireBinding(scope, id)));
  }

  function command(...[scope, id, operation, mutation, apply]: [...Intent, Write]) {
    return transaction((_, time) => write(time, [scope, id, operation, mutation], apply));
  }

  function ensureBinding(sql: DatabaseSync, time: number, scope: WorkflowScope, origin: WorkflowOrigin,
    options: { owner: string; botId?: string }) {
    if (!inScope(scope)) throw new WorkflowError(404, "Unknown workflow");
    let binding = find(scope, origin);
    if (!binding) {
      const id = randomUUID();
      const bot = origin.kind === "message" ? origin.botId : options.botId ?? null;
      sql.prepare("INSERT INTO workflows(id,tenant,audience,owner,origin,botId,revision,createdAt) VALUES(?,?,?,?,?,?,1,?)")
        .run(id, scope.tenant, canonical(scope.audience), options.owner, originKey(origin), bot, time);
      sql.prepare("INSERT INTO workflow_revisions(workflowId,revision,createdAt) VALUES (?,1,?)").run(id, time);
      binding = requireBinding(scope, id);
    }
    return binding;
  }

  function boundCommand(scope: WorkflowScope, origin: WorkflowOrigin, options: { owner: string; botId?: string },
    operation: string, mutation: WorkflowMutation<unknown>, apply: Write) {
    return transaction((sql, time) => {
      const binding = ensureBinding(sql, time, scope, origin, options);
      const receipt = write(time, [scope, binding.id, operation, mutation], apply);
      return { binding, receipt };
    });
  }

  function bind(scope: WorkflowScope, origin: WorkflowOrigin, options: { owner: string; botId?: string; requestId?: string }) {
    return transaction((sql, time) => {
      const binding = ensureBinding(sql, time, scope, origin, options);
      if (options.requestId) {
        const mutation = { requestId: options.requestId, expectedRevision: 1, input: origin };
        write(time, [scope, binding.id, "bind", mutation], (_, __, current) => current.id);
      }
      return binding;
    });
  }

  function forget(tenant: string, source: Source) {
    transaction((sql, time) => {
      if ("personKey" in source) {
        sql.prepare("DELETE FROM workflow_campaigns WHERE tenant=? AND reviewer=?").run(tenant,source.personKey);
        sql.prepare("DELETE FROM workflow_campaign_requests WHERE tenant=? AND actor=?").run(tenant,source.personKey);
        sql.prepare(`UPDATE workflow_findings SET actor=NULL,requestId='',reason=NULL
          WHERE actor=? AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)`).run(source.personKey,tenant);
        sql.prepare("DELETE FROM workflow_batches WHERE tenant=? AND actor=?").run(tenant, source.personKey);
        sql.prepare("DELETE FROM workflow_snoozes WHERE tenant=? AND actor=?").run(tenant, source.personKey);
        sql.prepare("DELETE FROM workflow_example_requests WHERE tenant=? AND actor=?").run(tenant, source.personKey);
        sql.prepare(`UPDATE workflow_examples AS e SET actor=COALESCE((
          SELECT r.actor FROM workflow_example_requests r WHERE r.tenant=e.tenant AND r.exampleId=e.id
          ORDER BY r.rowid DESC LIMIT 1), e.actor)
          WHERE tenant=? AND actor=? AND json_extract(selection,'$.groupId') IS NOT NULL`)
          .run(tenant, source.personKey);
        sql.prepare("DELETE FROM workflow_examples WHERE tenant=? AND (actor=? OR json_extract(selection,'$.reviewerId')=?)")
          .run(tenant, source.personKey, source.personKey);
        sql.prepare("DELETE FROM workflows WHERE tenant=? AND audience=?")
          .run(tenant, canonical({ kind: "private", personKey: source.personKey }));
        sql.prepare("DELETE FROM workflow_setups WHERE actor=? AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)")
          .run(source.personKey, tenant);
        sql.prepare("DELETE FROM workflow_model_reports WHERE actor=? AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)")
          .run(source.personKey, tenant);
        sql.prepare("DELETE FROM workflow_comparisons WHERE actor=? AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)")
          .run(source.personKey, tenant);
        sql.prepare("DELETE FROM workflow_lessons WHERE actor=? AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)")
          .run(source.personKey, tenant);
        revokeMissingLessons(sql, time, tenant);
        sql.prepare("UPDATE workflow_authorities SET actor=NULL WHERE tenant=? AND actor=?").run(tenant, source.personKey);
        sql.prepare("UPDATE workflows SET owner=NULL WHERE tenant=? AND owner=?").run(tenant, source.personKey);
        sql.prepare("DELETE FROM workflow_commands WHERE tenant=? AND actor=?").run(tenant, source.personKey);
        sql.prepare(`UPDATE workflow_outcomes SET actor=NULL WHERE actor=? AND resultId IN
          (SELECT r.id FROM workflow_results r JOIN workflows w ON w.id=r.workflowId WHERE w.tenant=?)`)
          .run(source.personKey, tenant);
      } else if ("groupId" in source) {
        sql.prepare("DELETE FROM workflow_campaigns WHERE tenant=? AND json_extract(target,'$.groupId')=?")
          .run(tenant,source.groupId);
        sql.prepare("DELETE FROM workflow_examples WHERE tenant=? AND json_extract(selection,'$.groupId')=?")
          .run(tenant, source.groupId);
        sql.prepare("DELETE FROM workflows WHERE tenant=? AND (audience=? OR json_extract(origin,'$.groupId')=?)")
          .run(tenant, canonical({ kind: "room", groupId: source.groupId }), source.groupId);
      } else if ("routineId" in source) {
        sql.prepare("DELETE FROM workflow_examples WHERE tenant=? AND id=? AND json_extract(selection,'$.botId') IS NOT NULL")
          .run(tenant, source.routineId);
        sql.prepare("DELETE FROM workflow_setups WHERE routineId=? AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)")
          .run(source.routineId, tenant);
        sql.prepare("DELETE FROM workflows WHERE tenant=? AND json_extract(origin,'$.routineId')=?").run(tenant, source.routineId);
      } else {
        const bot = "botId" in source;
        const id = bot ? source.botId : source.threadId;
        sql.prepare(bot
          ? "DELETE FROM workflow_campaigns WHERE tenant=? AND EXISTS(SELECT 1 FROM json_each(bots) WHERE value=?)"
          : "DELETE FROM workflow_campaigns WHERE tenant=? AND json_extract(target,'$.threadId')=?").run(tenant,id);
        if (bot) sql.prepare("DELETE FROM workflow_batches WHERE tenant=? AND botId=?").run(tenant,id);
        if (bot) sql.prepare(`DELETE FROM workflow_examples WHERE tenant=? AND
          (json_extract(selection,'$.botId')=? OR EXISTS(SELECT 1 FROM json_each(selection,'$.assignments') WHERE value=?))`)
          .run(tenant, id, id);
        sql.prepare(`DELETE FROM workflows WHERE tenant=? AND ${bot ? "botId" : "json_extract(origin,'$.threadId')"}=?`).run(tenant, id);
        if (bot) sql.prepare(`DELETE FROM workflows WHERE tenant=? AND id IN
          (SELECT workflowId FROM workflow_rules WHERE botId=?)`).run(tenant, id);
        if (bot) sql.prepare("DELETE FROM workflow_lessons WHERE botId=? AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)")
          .run(id, tenant);
        if (bot) sql.prepare("UPDATE workflow_authorities SET actor=NULL WHERE tenant=? AND botId=?").run(tenant,id);
        if (!bot) sql.prepare(`DELETE FROM workflow_review_runs WHERE threadId=?
          AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)`).run(id, tenant);
        sql.prepare(`DELETE FROM workflow_source_uses WHERE ${bot ? "botId" : "threadId"}=?
          AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)`).run(id, tenant);
        sql.prepare(`DELETE FROM workflow_uses WHERE ${bot ? "botId" : "threadId"}=?
          AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)`).run(id, tenant);
        sql.prepare(`DELETE FROM workflow_results WHERE ${bot ? "botId" : "threadId"}=?
          AND workflowId IN (SELECT id FROM workflows WHERE tenant=?)`).run(id, tenant);
      }
    });
  }

  return {
    get db() { return db(); },
    get generation() { return generation; },
    now, lookupOrigin, get, requireBinding, rule, messageRules, find, bind, forget, transaction, command, boundCommand, beginEffect, completeEffect,
    close() { generation++; connection?.close(); connection = undefined; },
  };
}
