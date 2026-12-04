# PostgreSQL database

OpenMausBot has an Aurora PostgreSQL database available for the future scale-out control plane. The current Kubernetes vertical slice still uses the existing single-writer SQLite/JSON stores; PostgreSQL support is not implemented by the computer-provider work.

## Connection

| Setting | Value |
| --- | --- |
| Engine | Aurora PostgreSQL |
| Host | `psql-platform-services-rw.mxmfarm.net` |
| Port | `5432` |
| Database | `openmaus` |
| Username | `openmaus` |
| TLS | Required (`sslmode=require`) |
| AWS region | `us-east-1` |
| Secrets Manager secret | `system-team/aurora/mxm-tf-platform-services-psql/dba` |
| Secret JSON key | `openmaus` |

The password is not stored in this repository. Retrieve it for the current shell with AWS credentials that are authorized to read the secret:

```sh
export PGPASSWORD="$(
  aws secretsmanager get-secret-value \
    --secret-id system-team/aurora/mxm-tf-platform-services-psql/dba \
    --region us-east-1 \
    --query SecretString \
    --output text | jq -r '.openmaus'
)"
```

Connect with `psql`:

```sh
psql \
  --host psql-platform-services-rw.mxmfarm.net \
  --port 5432 \
  --username openmaus \
  --dbname openmaus \
  --set sslmode=require
```

This requires the AWS CLI, `jq`, `psql`, network access to the endpoint, and permission to read the secret. Do not commit the password, print it in logs, or place it in CRD specs, status, command arguments, or desktop Pods.

## Production-bound experiment

This database and the Kubernetes experiment are intended for production. Treat every change as production-bound from the start: use isolated fixtures for verification, take SQLite-aware backups before migration, test restore and rollback, and do not run schema or data mutations against this shared database until those checks pass.

## Store architecture

The runtime store is now a two-engine system with a shared contract:

### Factory

`createStore(config)` in `server/runtime/store.ts` accepts explicit config:

```ts
// SQLite (in-memory or file)
const store = await createStore({ kind: "sqlite", path: ":memory:" });

// PostgreSQL
const store = await createStore({
  kind: "postgres",
  host: "localhost",
  port: 5432,
  database: "openmaus",
  user: "openmaus",
  password: "...",
  ssl: { rejectUnauthorized: false },
});
```

No `process.env` reads happen inside the store. Server configuration is the caller's responsibility.

### Interface

Every operation is async. Reads return `Promise<Assignment | undefined>`. Writes use explicit transaction handles:

```ts
await store.transaction(async (tx) => {
  await tx.insert(assignment, { kind: "enqueued" });
  const child = await tx.get(childId);
  await tx.update(child, { kind: "started" });
  // Nested savepoint for partial rollback
  await tx.savepoint(async () => {
    await tx.insert(another, { kind: "enqueued" });
  });
});
```

Top-level convenience methods (`insert`, `update`, `markDelivered`, `prune`) each wrap a one-operation transaction.

### Concurrency

A single FIFO mutex covers every store operation, reads included. While a transaction is open, nothing else touches the connection. This ensures serialised access without `AsyncLocalStorage` or shared depth flags.

### close()

`close()` is idempotent. The first call:
1. Marks the store as closing (new calls are refused with "store is closed").
2. Drains the mutex queue, letting in-flight operations complete.
3. Closes the underlying database connection.

Subsequent calls are no-ops.

### Engines

#### SQLite (`server/runtime/store-sqlite.ts`)

- Uses `node:sqlite` `DatabaseSync` wrapped in the FIFO mutex.
- Nested transactions use SQLite `SAVEPOINT`/`RELEASE`/`ROLLBACK TO`.
- WAL mode, busy timeout, owner-only file permissions.
- Same schema and indexes as the existing `openRuntimeStore`.

#### PostgreSQL (`server/runtime/store-pg.ts`)

- Uses one long-lived `pg.Client` (not a pool).
- JSONB column for the assignment record.
- BIGSERIAL for event IDs.
- Parameterised queries throughout (no string interpolation).
- Ordered transactional migrations under `pg_advisory_xact_lock` and a `schema_migrations` table.
- Connection error marks the store as broken; subsequent calls reject.

### Shared logic (`server/runtime/store-shared.ts`)

Assignment parsing, Zod schema validation, and memoisation are shared between both engines. A row that fails schema validation on read throws, preventing half-read records from propagating.

## Phase 4: scale-out control plane

Phase 4 is required only when multiple harness or executor replicas must own work concurrently. It is not a database-connection setting or a prerequisite for Kubernetes-managed computers.

The work includes:

- PostgreSQL-backed bot registry, messages, assignments, event log, and related persistent stores, with explicit schema migrations.
- Versioned/compare-and-swap assignment transitions and leased work claiming, such as `SKIP LOCKED`, so a turn cannot run twice.
- One elected scheduler/runtime owner, or explicit partitioning of that ownership.
- Durable event IDs and distributed fan-out for SSE reconnect/replay across processes.
- Stateless API/SSE gateways and, where required, namespace-per-tenant provisioning and quotas.
- Migration, backup, restore, rollback, restart-recovery, cancellation, and outward-action replay tests against isolated fixtures.

Exactly-once external side effects still cannot be assumed. Provider idempotency keys, durable delivery IDs, and outward-action receipts remain necessary. The existing rule that an interrupted turn with a known outward action is not blindly rerun must survive the migration.
