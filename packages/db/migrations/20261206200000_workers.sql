-- Внешние воркеры длительных заданий — служба dsStalkerWorker (D:\PyProjs\dsStalkerWorker) на серверах и
-- компьютерах пользователей. Воркер ничего не слушает: сам ходит на сайт (/worker/v1) за заданиями из очереди tasks.
--
--   workers — привязанный воркер. owner_id — чей он: исполняет задания только этого пользователя; NULL — общий
--             (исполняет задания любого пользователя, привязывает только администратор бота — через него проходят
--             токены шлюза и данные всех). secret_hash — sha256 секрета, выданного при привязке (сам секрет есть
--             только у воркера). capabilities / slots / version / platform сообщает воркер при подключении;
--             last_seen_at — когда он последний раз обращался («на связи» — меньше минуты назад);
--             revoked_at — привязка отозвана: воркеру отвечают 401, строка остаётся для истории;
--   tasks.site_after — с какого времени задание из очереди может взять сам сайт. Когда у владельца на связи есть
--             подходящий воркер, сайт даёт ему фору; никто не взял — исполняет сайт.

-- Up Migration

CREATE TABLE workers (
  id            uuid        PRIMARY KEY DEFAULT uuidv7(),
  owner_id      uuid        REFERENCES users ON DELETE CASCADE,
  name          text        NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  secret_hash   text        NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  capabilities  jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(capabilities) = 'array'),
  slots         smallint    NOT NULL DEFAULT 1 CHECK (slots BETWEEN 1 AND 64),
  version       text,
  platform      text,
  created_by    uuid        NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz,
  revoked_at    timestamptz
);
-- Воркеры пользователя и общие (owner_id IS NULL) — только действующие.
CREATE INDEX workers_owner_idx ON workers (owner_id) WHERE revoked_at IS NULL;

ALTER TABLE tasks ADD COLUMN site_after timestamptz NOT NULL DEFAULT now();


-- Down Migration
-- Привязки воркеров теряются: каждый придётся привязать заново.

ALTER TABLE tasks DROP COLUMN site_after;
DROP TABLE workers;
