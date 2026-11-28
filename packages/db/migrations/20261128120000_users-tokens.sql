-- Пользователи и токены переезжают из базы бота pyruleaks-bot в базу сайта (поэтапное отделение от бота).
--
-- Таблица users уже есть (id uuid — на него ссылаются досье, сессии, расследования…), поэтому она расширяется,
-- а не создаётся заново: users.tg_id — Telegram ID пользователя (user_id в описании новой схемы).
-- tokens — токены шлюза dsstalker-api-gate: users.token_id → tokens.row_id.
--
-- Подписок нет: действующий токен — полный доступ к сайту. Действующий = есть, не disabled и valid_to пуст
-- (бессрочно) или не раньше сегодняшнего дня (UTC, включительно). subscribed_to, unlimited и forcefoottracker
-- бота не переносятся.
--
-- Промежуточный этап: пока включён [bot-db], сервер при входе по ссылке бота и при обновлении доступа переносит
-- сюда данные пользователя и его токена из базы бота (adapters/botdb/transition.ts). Затем останется только эта
-- база, и пользователей будет вести новый бот, работающий с ней.

-- Up Migration

CREATE TABLE tokens (
  row_id      serial      PRIMARY KEY,
  token       uuid        NOT NULL UNIQUE,              -- в заголовке Authorization шлюза; в браузер не уходит
  descr       varchar,
  disabled    boolean     NOT NULL DEFAULT false,       -- отключён администратором (бан)
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  valid_to    date                                       -- последний день доступа включительно; NULL — бессрочно
);
CREATE TRIGGER tokens_updated_at BEFORE UPDATE ON tokens FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE users
  ADD COLUMN token_id     integer  REFERENCES tokens (row_id) ON DELETE SET NULL,
  ADD COLUMN botadmin     boolean  NOT NULL DEFAULT false,
  ADD COLUMN tester_level smallint;

CREATE INDEX users_token_idx ON users (token_id);


-- Down Migration
-- Токены и перенесённые из бота поля пользователей теряются (при включённом [bot-db] перенос повторится при входе).

ALTER TABLE users
  DROP COLUMN tester_level,
  DROP COLUMN botadmin,
  DROP COLUMN token_id;

DROP TABLE tokens;
