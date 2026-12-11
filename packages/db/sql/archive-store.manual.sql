-- Ручное применение миграции 20261211120000_archive-store.
-- Сгенерировано: npm run db -- manual 20261211120000_archive-store.sql
-- Выполнять в базе ruleaksfoottracker (\c ruleaksfoottracker) под ruleaksfoottracker или суперпользователем.
-- Всё в одной транзакции: при ошибке ничего не применится.

BEGIN;

-- Объекты должны принадлежать владельцу базы, даже если скрипт выполняет суперпользователь.
SET LOCAL ROLE ruleaksfoottracker;


-- Up Migration

CREATE TABLE archive_store_settings (
  id                   boolean     PRIMARY KEY DEFAULT true CHECK (id),
  default_quota_bytes  bigint      NOT NULL DEFAULT 0 CHECK (default_quota_bytes >= 0),
  total_limit_bytes    bigint      NOT NULL DEFAULT 0 CHECK (total_limit_bytes >= 0),
  min_free_bytes       bigint      NOT NULL DEFAULT 1073741824 CHECK (min_free_bytes >= 0),
  updated_by           uuid        REFERENCES users ON DELETE SET NULL,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

INSERT INTO archive_store_settings DEFAULT VALUES;

CREATE TABLE archive_store_quotas (
  user_id      uuid        PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  quota_bytes  bigint      NOT NULL CHECK (quota_bytes >= 0),
  set_by       uuid        REFERENCES users ON DELETE SET NULL,
  set_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE archive_store_files (
  id          uuid        PRIMARY KEY,
  owner_id    uuid        NOT NULL REFERENCES users,
  dossier_id  uuid        NOT NULL,
  item_id     uuid        NOT NULL,
  archive_id  uuid        NOT NULL,
  format      text        NOT NULL CHECK (format IN ('pdf', 'wacz')),
  size        bigint      NOT NULL CHECK (size >= 0),
  sha256      text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  state       text        NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'stored')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  stored_at   timestamptz,
  UNIQUE (archive_id, format)
);

CREATE INDEX archive_store_files_owner ON archive_store_files (owner_id);
CREATE INDEX archive_store_files_dossier ON archive_store_files (dossier_id, item_id);

-- Отметка для node-pg-migrate: эта миграция считается применённой.
CREATE TABLE IF NOT EXISTS public.pgmigrations (id SERIAL PRIMARY KEY, name varchar(255) NOT NULL, run_on timestamp NOT NULL);
INSERT INTO public.pgmigrations (name, run_on) SELECT '20261211120000_archive-store', now()
WHERE NOT EXISTS (SELECT FROM public.pgmigrations WHERE name = '20261211120000_archive-store');

COMMIT;
