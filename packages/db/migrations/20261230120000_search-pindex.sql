-- Расчёт PIndex по найденным комментариям (меню «⋯» результата поиска в Telegram): оценка каждого комментария и сумма.
-- NULL — не считали. Снимок ответа шлюза (result) не меняется; удаляется вместе со строкой поиска.

-- Up Migration

ALTER TABLE search_jobs ADD COLUMN pindex jsonb;
ALTER TABLE search_jobs ALTER COLUMN pindex SET COMPRESSION lz4;


-- Down Migration
-- Расчёты теряются, снимки остаются; рассчитать можно снова.

ALTER TABLE search_jobs DROP COLUMN pindex;
