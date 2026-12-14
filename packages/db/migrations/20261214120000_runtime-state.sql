-- Up Migration
ALTER TABLE archive_store_files ADD COLUMN temp_owner uuid;

CREATE TABLE worker_pairings (
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shared boolean NOT NULL,
  code_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (created_by, shared)
);

CREATE TABLE import_uploads (
  id text PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  size integer NOT NULL DEFAULT 0,
  parts integer NOT NULL DEFAULT 0,
  versions text,
  result jsonb,
  expires_at timestamptz NOT NULL
);
CREATE TABLE import_chunks (
  upload_id text NOT NULL REFERENCES import_uploads(id) ON DELETE CASCADE,
  part integer NOT NULL,
  data bytea NOT NULL,
  PRIMARY KEY (upload_id, part)
);

CREATE TABLE transient_searches (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  snapshot jsonb NOT NULL,
  summary jsonb NOT NULL
);
CREATE INDEX transient_searches_user ON transient_searches(user_id, kind, started_at DESC);
CREATE INDEX transient_searches_expiry ON transient_searches(expires_at);

-- Down Migration
DROP TABLE transient_searches, import_chunks, import_uploads, worker_pairings;
ALTER TABLE archive_store_files DROP COLUMN temp_owner;
