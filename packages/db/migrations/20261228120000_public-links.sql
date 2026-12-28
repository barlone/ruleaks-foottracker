-- Публичный доступ по ссылке: досье, расследование или список открыты в интернете без входа по адресу /p/<токен>.
--
-- public_token — случайный, выдаётся при включении публичного режима и стирается при выключении: прежняя ссылка
-- перестаёт работать навсегда, повторное включение даёт новую. Id объекта в ссылке не участвует. Есть токен — режим
-- публичный, и наоборот (CHECK). Сравнение — по тексту: значение enum, добавленное в этой же транзакции, ещё
-- нельзя использовать. dossier_visibility — тип и досье, и списков.

-- Up Migration

ALTER TYPE dossier_visibility ADD VALUE IF NOT EXISTS 'public';

ALTER TABLE dossiers       ADD COLUMN public_token text UNIQUE;
ALTER TABLE investigations ADD COLUMN public_token text UNIQUE;
ALTER TABLE lists          ADD COLUMN public_token text UNIQUE;

-- Уже публичные расследования получают ссылку (раньше они открывались по id).
UPDATE investigations SET public_token = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
WHERE visibility = 'public';

ALTER TABLE dossiers       ADD CONSTRAINT dossiers_public_token_check       CHECK ((visibility::text = 'public') = (public_token IS NOT NULL));
ALTER TABLE investigations ADD CONSTRAINT investigations_public_token_check CHECK ((visibility::text = 'public') = (public_token IS NOT NULL));
ALTER TABLE lists          ADD CONSTRAINT lists_public_token_check          CHECK ((visibility::text = 'public') = (public_token IS NOT NULL));


-- Down Migration
-- Публичные ссылки теряются. Публичные досье и списки становятся общими (открыты только своему списку доступа);
-- публичные расследования остаются публичными — этот режим был и раньше. Значение enum не удаляется: тип пересоздаётся.

ALTER TABLE dossiers       DROP COLUMN public_token;
ALTER TABLE investigations DROP COLUMN public_token;
ALTER TABLE lists          DROP COLUMN public_token;

ALTER TYPE dossier_visibility RENAME TO dossier_visibility_old;
CREATE TYPE dossier_visibility AS ENUM ('private', 'shared');
ALTER TABLE dossiers ALTER COLUMN visibility DROP DEFAULT;
ALTER TABLE dossiers ALTER COLUMN visibility TYPE dossier_visibility
  USING (CASE WHEN visibility::text = 'public' THEN 'shared' ELSE visibility::text END)::dossier_visibility;
ALTER TABLE dossiers ALTER COLUMN visibility SET DEFAULT 'private';
ALTER TABLE lists ALTER COLUMN visibility DROP DEFAULT;
ALTER TABLE lists ALTER COLUMN visibility TYPE dossier_visibility
  USING (CASE WHEN visibility::text = 'public' THEN 'shared' ELSE visibility::text END)::dossier_visibility;
ALTER TABLE lists ALTER COLUMN visibility SET DEFAULT 'private';
DROP TYPE dossier_visibility_old;
