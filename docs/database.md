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
