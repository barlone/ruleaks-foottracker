-- Нативные токены API VK (api.vk.com) — раздел администратора «Настройки». Пул токенов пользователей VK, с которыми
-- сервер будет ходить к API VK; ведёт их только администратор (users.admin).
--
--   token        — access_token пользователя VK. Секрет: в браузер уходит только в сокращённом виде (начало…конец),
--                  в журнал и в уведомления не попадает. Один токен — одна строка;
--   note         — пометка администратора (чей аккаунт, откуда токен);
--   enabled      — можно ли токен использовать: выключенный остаётся в таблице, но в работу не берётся;
--   check_state  — итог последней проверки (запрос users.get без параметров — он отвечает владельцем токена):
--                  ok — токен действует, invalid — VK отказал в авторизации (код 5: токен отозван, истёк, аккаунт
--                  заблокирован), error — проверить не удалось (нет связи с VK, другая ошибка API); NULL — не проверялся;
--   check_code   — код ошибки API VK при invalid / error, если ответ был от VK;
--   check_error  — её текст (error_msg VK) либо причина на нашей стороне: NET, TIMEOUT, PARSE, HTTP <статус>;
--   vk_user_id / vk_user_name — владелец токена по последней удачной проверке (у ключа сообщества или сервисного
--                  ключа владельца нет).

-- Up Migration

CREATE TABLE vk_tokens (
  id            uuid        PRIMARY KEY DEFAULT uuidv7(),
  token         text        NOT NULL UNIQUE CHECK (length(token) BETWEEN 20 AND 512 AND token !~ '\s'),
  note          text        NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  enabled       boolean     NOT NULL DEFAULT true,
  check_state   text        CHECK (check_state IN ('ok', 'invalid', 'error')),
  check_code    integer,
  check_error   text        CHECK (length(check_error) <= 500),
  checked_at    timestamptz,
  vk_user_id    bigint,
  vk_user_name  text        CHECK (length(vk_user_name) <= 200),
  created_by    uuid        REFERENCES users ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vk_tokens_checked CHECK ((check_state IS NULL) = (checked_at IS NULL))
);

CREATE TRIGGER vk_tokens_updated_at BEFORE UPDATE ON vk_tokens FOR EACH ROW EXECUTE FUNCTION set_updated_at();


-- Down Migration
-- Токены теряются: каждый придётся ввести заново.

DROP TABLE vk_tokens;
