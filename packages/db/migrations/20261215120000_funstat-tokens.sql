-- JWT токены API FunStat (база комментариев Telegram, https://funstat.info) — раздел администратора «Настройки».
-- Пул токенов, с которыми сервер ходит к FunStat; ведёт их только администратор (users.admin).
--
--   token        — JWT. Секрет: в браузер уходит только его конец, в журнал и в уведомления не попадает;
--   note         — пометка администратора (чей токен, откуда);
--   enabled      — выключенный токен остаётся в таблице, но в работу не берётся;
--   rate_limit   — сколько запросов в секунду разрешено этим токеном;
--   expires_on   — дата окончания, включительно, по UTC; после неё токен в работу не берётся. NULL — не задана;
--   check_state  — итог последней проверки или отказа на обычный запрос: ok — действует, invalid — FunStat токен
--                  не принял (401), error — проверить не удалось; NULL — не проверялся;
--   check_code   — статус HTTP отказа FunStat;
--   check_error  — его текст либо причина на нашей стороне: NET, TIMEOUT, PARSE.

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


-- Down Migration
-- Токены теряются: каждый придётся ввести заново.

DROP TABLE funstat_tokens;
