-- A ring token (README "Phone push relay", "Rings"): an iPhone's PushKit VoIP
-- token, registered with purpose 'call' and sent only by the ring route. SQLite
-- cannot change a CHECK in place, so both push tables are rebuilt with every
-- row kept as it was.
CREATE TABLE installation_push_devices_next (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 64),
  platform TEXT NOT NULL DEFAULT 'apns' CHECK (platform IN ('apns', 'fcm')),
  token TEXT NOT NULL CHECK (length(token) BETWEEN 64 AND 4096),
  environment TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  purpose TEXT NOT NULL DEFAULT 'alert' CHECK (purpose IN ('alert', 'activity', 'activity-start', 'call')),
  PRIMARY KEY (installation_id, token_hash)
);

INSERT INTO installation_push_devices_next
  (installation_id, token_hash, platform, token, environment, created_at, updated_at, last_sent_at, purpose)
SELECT installation_id, token_hash, platform, token, environment, created_at, updated_at, last_sent_at, purpose
  FROM installation_push_devices;

DROP TABLE installation_push_devices;

ALTER TABLE installation_push_devices_next RENAME TO installation_push_devices;

CREATE INDEX installation_push_devices_token_idx
  ON installation_push_devices(token_hash);

CREATE TABLE machine_push_devices_next (
  machine_id TEXT NOT NULL CHECK (length(machine_id) BETWEEN 3 AND 128),
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 64),
  platform TEXT NOT NULL DEFAULT 'apns' CHECK (platform IN ('apns', 'fcm')),
  token TEXT NOT NULL CHECK (length(token) BETWEEN 64 AND 4096),
  environment TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  purpose TEXT NOT NULL DEFAULT 'alert' CHECK (purpose IN ('alert', 'activity', 'activity-start', 'call')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  PRIMARY KEY (machine_id, token_hash)
);

INSERT INTO machine_push_devices_next
  (machine_id, token_hash, platform, token, environment, purpose, created_at, updated_at, last_sent_at)
SELECT machine_id, token_hash, platform, token, environment, purpose, created_at, updated_at, last_sent_at
  FROM machine_push_devices;

DROP TABLE machine_push_devices;

ALTER TABLE machine_push_devices_next RENAME TO machine_push_devices;

CREATE INDEX machine_push_devices_token_idx
  ON machine_push_devices(token_hash);
