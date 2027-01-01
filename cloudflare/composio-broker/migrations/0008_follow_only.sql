-- A follow-only binding takes trigger messages of its followed conversations only. `hash` is an HMAC of the
-- installation and conversation ids: no conversation id is stored.
ALTER TABLE trigger_bindings ADD COLUMN follow_only INTEGER NOT NULL DEFAULT 0;

CREATE TABLE followed_conversations (
  installation_id TEXT NOT NULL,
  composio_trigger_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (installation_id, composio_trigger_id, hash),
  FOREIGN KEY (installation_id, composio_trigger_id)
    REFERENCES trigger_bindings (installation_id, composio_trigger_id) ON DELETE CASCADE
) WITHOUT ROWID;
