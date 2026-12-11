-- Хранилище архивов страниц на сервере ([site-archive] store-dir): файлы лежат на диске сервера, здесь — их учёт
-- и квоты. Занятое место пользователя — сумма размеров его строк archive_store_files; квоту задаёт администратор
-- (раздел «Настройки» → «Хранилище архивов»).
--
-- archive_store_settings — одна строка общих настроек:
--   default_quota_bytes — квота пользователя без своей квоты; 0 — хранение на сервере запрещено, пока не разрешит
--                         администратор;
--   total_limit_bytes   — общий предел хранилища (сумма всех файлов); 0 — без предела;
--   min_free_bytes      — сколько свободного места должно оставаться на томе после сохранения.
-- archive_store_quotas — своя квота пользователя (0 — запрещено); нет строки — квота по умолчанию.
-- archive_store_files  — по строке на файл; имя файла на диске — <каталог>/<owner_id>/<id>.<pdf|wacz>:
--   owner_id   — кто снял архив: на него списывается место;
--   dossier_id / item_id / archive_id — досье, ссылка и запись LinkArchive (items.data), к которой относится файл.
--                Без внешних ключей: строка живёт, пока файл на диске, убирает её сервер вместе с файлом;
--   state      — reserved: место занято, файл пишется (оставшиеся после сбоя убираются при старте сервера);
--                stored: файл записан и сверен по sha256.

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


-- Down Migration
-- Учёт теряется: файлы остаются в каталоге хранилища без строк — их придётся убрать вручную.

DROP TABLE archive_store_files;
DROP TABLE archive_store_quotas;
DROP TABLE archive_store_settings;
