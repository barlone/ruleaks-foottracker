-- Хранилище файлов пользователей на сервере ([userstorage] store-dir) принимает, кроме архивов страниц, медиафайлы
-- досье больше лимита встраивания (1 МБ). Таблицы остаются прежними (archive_store_*): квота у пользователя одна
-- на всё, что он хранит на сервере.
--
-- archive_store_files:
--   kind       — что это: archive — файл архива страницы (PDF, WACZ), media — медиафайл досье (картинка, PDF);
--   mime       — тип содержимого медиафайла (определён по сигнатуре при загрузке); у архивов NULL;
--   format     — расширение файла на диске: у архива pdf | wacz, у медиа jpg | png | gif | webp | pdf;
--   item_id    — у медиа NULL, пока файл загружен, но элемент досье ещё не создан (такие старше часа сервер убирает);
--   archive_id — у медиа NULL.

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


-- Down Migration
-- Медиафайлы в прежнюю схему не укладываются: их строки удаляются, сами файлы остаются в каталоге хранилища без
-- учёта (убрать вручную), а элементы досье, ссылавшиеся на них, перестают открываться.

DELETE FROM archive_store_files WHERE kind = 'media';

ALTER TABLE archive_store_files
  DROP CONSTRAINT archive_store_files_archive_check,
  DROP CONSTRAINT archive_store_files_format_check,
  ADD CONSTRAINT archive_store_files_format_check CHECK (format IN ('pdf', 'wacz')),
  ALTER COLUMN archive_id SET NOT NULL,
  ALTER COLUMN item_id SET NOT NULL,
  DROP COLUMN mime,
  DROP COLUMN kind;
