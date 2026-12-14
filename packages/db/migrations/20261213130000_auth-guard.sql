-- Up Migration
CREATE TABLE auth_guard (
  kind text NOT NULL,
  key_hash text NOT NULL,
  actor text NOT NULL,
  expires_at bigint NOT NULL,
  PRIMARY KEY (kind, key_hash)
);
CREATE INDEX auth_guard_expiry ON auth_guard(expires_at);

-- Down Migration
DROP TABLE auth_guard;
