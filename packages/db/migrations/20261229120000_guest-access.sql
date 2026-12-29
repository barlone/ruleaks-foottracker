-- Гостевой доступ: досье, расследование или список открыты на просмотр одному человеку без учётной записи — по его
-- Telegram ID. Гости намеренно не в users: пользователями сайта они не становятся.
--
--   guest_grants — кому, что и до какого времени открыто. Объект — ровно одна из трёх ссылок. code — случайный, входит в
--             ссылку на бота (t.me/<бот>?start=g_<code>) и в адрес страницы (/g/<code>); сам по себе ничего не
--             открывает: бот сверяет tg_id нажавшего. Отзыв — удаление строки, вместе с ней уходят сеансы.
--             guest_name — имя в Telegram, opened_at — последнее открытие страницы;
--   guest_sessions — браузер, в котором гость открыл одноразовую ссылку от бота. В cookie — случайная строка, здесь —
--             её sha256; одна cookie может открывать несколько объектов.
--
-- Бот читает guest_grants (code, tg_id, expires_at). Отдельной роли бота права выдаёт администратор базы:
--   GRANT SELECT (code, tg_id, expires_at) ON guest_grants TO dsstalker_bot;

-- Up Migration

CREATE TABLE guest_grants (
  id                uuid        PRIMARY KEY DEFAULT uuidv7(),
  dossier_id        uuid        REFERENCES dossiers ON DELETE CASCADE,
  investigation_id  uuid        REFERENCES investigations ON DELETE CASCADE,
  list_id           uuid        REFERENCES lists ON DELETE CASCADE,
  tg_id             bigint      NOT NULL CHECK (tg_id > 0),
  code              text        NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9_-]{32}$'),
  guest_name        text,
  created_by        uuid        NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  opened_at         timestamptz,
  CHECK (num_nonnulls(dossier_id, investigation_id, list_id) = 1),
  UNIQUE (dossier_id, tg_id),
  UNIQUE (investigation_id, tg_id),
  UNIQUE (list_id, tg_id)
);
CREATE INDEX guest_grants_created_by_idx ON guest_grants (created_by);

CREATE TABLE guest_sessions (
  id_hash     bytea       NOT NULL CHECK (octet_length(id_hash) = 32),
  grant_id    uuid        NOT NULL REFERENCES guest_grants ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  PRIMARY KEY (id_hash, grant_id)
);
CREATE INDEX guest_sessions_grant_idx   ON guest_sessions (grant_id);
CREATE INDEX guest_sessions_expires_idx ON guest_sessions (expires_at);


-- Down Migration
-- Весь гостевой доступ теряется: ссылки, выданные гостям, перестают работать.

DROP TABLE guest_sessions;
DROP TABLE guest_grants;
