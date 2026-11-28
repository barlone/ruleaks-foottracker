-- Очередь уведомлений пользователям в Telegram через бота-компаньона dsStalker-bot (D:\PyProjs\dsStalker-bot).
--
-- Сайт кладёт строку (например, об окончании длительной операции) и делает NOTIFY bot_notifications; бот слушает
-- канал и раз в несколько секунд опрашивает таблицу на случай пропущенного NOTIFY, забирает строки
-- FOR UPDATE SKIP LOCKED и отправляет. sent_at — доставлено; failed_at — отказ навсегда (бот заблокирован,
-- чат не найден, попытки кончились), причина в last_error. Повторы при ошибках сети и 429 — по next_attempt_at.
--
-- text — простой текст без разметки (≤ 4096 символов, лимит Telegram); button_url/button_text — необязательная
-- кнопка-ссылка под сообщением (только https). В text не класть содержимое досье и искомые значения:
-- сообщение уходит на серверы Telegram.

-- Up Migration

CREATE TABLE bot_notifications (
  id               bigserial   PRIMARY KEY,
  user_id          uuid        NOT NULL REFERENCES users ON DELETE CASCADE,
  text             text        NOT NULL CHECK (length(text) BETWEEN 1 AND 4096),
  button_text      text        CHECK (length(button_text) BETWEEN 1 AND 64),
  button_url       text        CHECK (button_url ~ '^https://'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  attempts         smallint    NOT NULL DEFAULT 0,
  sent_at          timestamptz,
  failed_at        timestamptz,
  last_error       text,
  CONSTRAINT bot_notifications_button CHECK ((button_text IS NULL) = (button_url IS NULL))
);

-- Очередь бота: только неотправленные.
CREATE INDEX bot_notifications_pending_idx ON bot_notifications (next_attempt_at)
  WHERE sent_at IS NULL AND failed_at IS NULL;
CREATE INDEX bot_notifications_user_idx ON bot_notifications (user_id, created_at);


-- Down Migration
-- Неотправленные уведомления теряются.

DROP TABLE bot_notifications;
