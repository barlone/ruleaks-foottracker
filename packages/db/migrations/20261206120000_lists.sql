-- Раздел «Списки» (пакетные операции): именованные таблицы с типизированными колонками.
--
--   lists       — сам список: название, описание, доступ и структура. Колонки — jsonb-массив
--                 [{ id, title, type }] в порядке показа: структура сохраняется только целиком, колонок не больше 50;
--   list_rows   — строки: cells — jsonb «id колонки → значение» (пустые значения не хранятся; флаг — '1',
--                 цветовая метка — '#rrggbb'). Порядок — дробная position: вставка в середину не сдвигает остальные
--                 строки. id строки даёт клиент (uuid v7), повтор запроса вторую строку не создаёт;
--   list_shares — список доступа (как у досье: личный или общий, публичных списков нет);
--   list_tags   — теги из словарей пользователей (как dossier_tags).
--
-- Удаление списка мягкое (deleted_at), строки остаются при нём.

-- Up Migration

CREATE TABLE lists (
  id              uuid               PRIMARY KEY DEFAULT uuidv7(),
  owner_id        uuid               NOT NULL REFERENCES users ON DELETE RESTRICT,
  title           text               NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
  description_md  text               NOT NULL DEFAULT '',
  visibility      dossier_visibility NOT NULL DEFAULT 'private',
  columns         jsonb              NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(columns) = 'array'),
  version         integer            NOT NULL DEFAULT 1,
  created_at      timestamptz        NOT NULL DEFAULT now(),
  updated_at      timestamptz        NOT NULL DEFAULT now(),
  deleted_at      timestamptz
);
CREATE INDEX lists_owner_idx ON lists (owner_id, updated_at DESC) WHERE deleted_at IS NULL;
CREATE TRIGGER lists_updated_at BEFORE UPDATE ON lists FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE list_shares (
  list_id     uuid        NOT NULL REFERENCES lists ON DELETE CASCADE,
  user_id     uuid        NOT NULL REFERENCES users ON DELETE CASCADE,
  role        share_role  NOT NULL,
  granted_by  uuid        NOT NULL REFERENCES users ON DELETE RESTRICT,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, user_id)
);
CREATE INDEX list_shares_user_idx ON list_shares (user_id);

-- Удаление тега из словаря снимает его со всех списков.
CREATE TABLE list_tags (
  list_id   uuid    NOT NULL REFERENCES lists ON DELETE CASCADE,
  tag_id    uuid    NOT NULL REFERENCES tags ON DELETE CASCADE,
  position  integer NOT NULL DEFAULT 0,
  PRIMARY KEY (list_id, tag_id)
);
CREATE INDEX list_tags_tag_idx ON list_tags (tag_id);

CREATE TABLE list_rows (
  id        uuid             PRIMARY KEY,
  list_id   uuid             NOT NULL REFERENCES lists ON DELETE CASCADE,
  position  double precision NOT NULL,
  cells     jsonb            NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(cells) = 'object')
);
-- Строки списка по порядку; по нему же считается их число (index-only).
CREATE INDEX list_rows_order_idx ON list_rows (list_id, position, id);


-- Down Migration
-- Списки и их строки теряются.

DROP TABLE list_rows, list_tags, list_shares, lists;
