-- Ручное применение миграции 20261215120000_funstat-tokens.
-- Сгенерировано: npm run db -- manual 20261215120000_funstat-tokens.sql
-- Выполнять в базе ruleaksfoottracker (\c ruleaksfoottracker) под ruleaksfoottracker или суперпользователем.
-- Всё в одной транзакции: при ошибке ничего не применится.

BEGIN;

-- Объекты должны принадлежать владельцу базы, даже если скрипт выполняет суперпользователь.
SET LOCAL ROLE ruleaksfoottracker;


-- Up Migration

CREATE TABLE funstat_tokens (
  id            uuid        PRIMARY KEY DEFAULT uuidv7(),
  token         text        NOT NULL UNIQUE CHECK (length(token) BETWEEN 20 AND 2048 AND token !~ '\s'),
  note          text        NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  enabled       boolean     NOT NULL DEFAULT true,
  rate_limit    integer     NOT NULL DEFAULT 20 CHECK (rate_limit BETWEEN 1 AND 1000),
  expires_on    date,
  check_state   text        CHECK (check_state IN ('ok', 'invalid', 'error')),
  check_code    integer,
  check_error   text        CHECK (length(check_error) <= 500),
  checked_at    timestamptz,
  created_by    uuid        REFERENCES users ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT funstat_tokens_checked CHECK ((check_state IS NULL) = (checked_at IS NULL))
);

CREATE TRIGGER funstat_tokens_updated_at BEFORE UPDATE ON funstat_tokens FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Отметка для node-pg-migrate: эта миграция считается применённой.
CREATE TABLE IF NOT EXISTS public.pgmigrations (id SERIAL PRIMARY KEY, name varchar(255) NOT NULL, run_on timestamp NOT NULL);
INSERT INTO public.pgmigrations (name, run_on) SELECT '20261215120000_funstat-tokens', now()
WHERE NOT EXISTS (SELECT FROM public.pgmigrations WHERE name = '20261215120000_funstat-tokens');

COMMIT;
