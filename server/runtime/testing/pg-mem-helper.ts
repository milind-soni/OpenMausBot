// pg-mem in-memory PostgreSQL stand-in for testing.
// Limitations:
//   - No SAVEPOINT support (pg-mem parser does not recognise the syntax).
//     Nested transaction tests use the raw db API for savepoint operations.
//   - pg_advisory_xact_lock is registered as a no-op.
//   - BEGIN/COMMIT/ROLLBACK work correctly.
//   - JSONB, BIGSERIAL, RETURNING, parameterised queries all work.
import { DataType, newDb } from "pg-mem";
import pg from "pg";

export function createPgMem(): pg.Client {
  const db = newDb();

  // Register pg_advisory_xact_lock as a no-op (pg-mem does not implement it)
  db.public.registerFunction({
    name: "pg_advisory_xact_lock",
    args: [DataType.integer],
    implementation: () => {},
  });

  // Create a Pool adapter and return a client from it
  const adapter = db.adapters.createPg();
  const client = new adapter.Client();
  client.connect();
  return client;
}

// For savepoint tests, we need direct access to the raw db
export function createPgMemRaw() {
  const db = newDb();
  db.public.registerFunction({
    name: "pg_advisory_xact_lock",
    args: [DataType.integer],
    implementation: () => {},
  });
  return db;
}