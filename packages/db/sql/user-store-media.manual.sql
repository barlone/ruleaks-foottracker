-- Ручное применение миграции 20261212120000_user-store-media.
-- Сгенерировано: npm run db -- manual 20261212120000_user-store-media.sql
-- Выполнять в базе ruleaksfoottracker (\c ruleaksfoottracker) под ruleaksfoottracker или суперпользователем.
-- Всё в одной транзакции: при ошибке ничего не применится.

BEGIN;

-- Объекты должны принадлежать владельцу базы, даже если скрипт выполняет суперпользователь.
SET LOCAL ROLE ruleaksfoottracker;


-- Up Migration

ALTER TABLE archive_store_files
  ADD COLUMN kind text NOT NULL DEFAULT 'archive' CHECK (kind IN ('archive', 'media')),
  ADD COLUMN mime text,
  ALTER COLUMN item_id DROP NOT NULL,
  ALTER COLUMN archive_id DROP NOT NULL,
  DROP CONSTRAINT archive_store_files_format_check,
  ADD CONSTRAINT archive_store_files_format_check CHECK (format ~ '^[a-z0-9]{1,8}$'),
  ADD CONSTRAINT archive_store_files_archive_check
    CHECK (kind <> 'archive' OR (item_id IS NOT NULL AND archive_id IS NOT NULL AND format IN ('pdf', 'wacz')));

-- Отметка для node-pg-migrate: эта миграция считается применённой.
CREATE TABLE IF NOT EXISTS public.pgmigrations (id SERIAL PRIMARY KEY, name varchar(255) NOT NULL, run_on timestamp NOT NULL);
INSERT INTO public.pgmigrations (name, run_on) SELECT '20261212120000_user-store-media', now()
WHERE NOT EXISTS (SELECT FROM public.pgmigrations WHERE name = '20261212120000_user-store-media');

COMMIT;
