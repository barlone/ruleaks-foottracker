-- Up Migration
-- До подтверждения физического удаления файл остаётся в учёте и недоступен для привязки.
ALTER TABLE archive_store_files ADD COLUMN pending_delete boolean NOT NULL DEFAULT false;
CREATE INDEX archive_store_pending_delete_idx ON archive_store_files (id) WHERE pending_delete;

-- Down Migration
DROP INDEX archive_store_pending_delete_idx;
ALTER TABLE archive_store_files DROP COLUMN pending_delete;
