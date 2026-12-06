-- Длительные задания (часы работы): очередь в базе сайта вместо памяти сервера. Первое — «Поиск списком».
--
-- Задание переживает перезапуск сервера: исполнитель берёт его в аренду (runner + lease_until), продлевает аренду,
-- пока работает, и пишет ход в progress; задание с истёкшей арендой подхватывает любой исполнитель и продолжает с
-- записанного места. Тот же порядок (захват, аренда, флаг отмены) — будущий протокол внешних воркеров.
--
--   kind      — вид задания ('list-search'); у владельца не больше одного незавершённого задания каждого вида;
--   params    — принятый запрос и всё, что зафиксировано на старте (вид знает свою схему);
--   plan      — снимок работы (у поиска списком — отобранные строки исходного списка и поиски по ним): до мегабайтов,
--               читается один раз при захвате и стирается при завершении — копия значений списка не остаётся;
--   progress  — счётчики для страницы, они же точка продолжения;
--   attempts  — сколько раз задание подхватывали после истёкшей аренды (падение исполнителя) без продвижения:
--               запись хода обнуляет счётчик, задание, раз за разом роняющее исполнитель, останавливается;
--   cancel_requested — отмена владельцем: исполнитель видит флаг при продлении аренды;
--   dismissed_at     — владелец убрал итог со страницы.

-- Up Migration

CREATE TYPE task_state AS ENUM ('queued', 'running', 'done', 'failed', 'cancelled');

CREATE TABLE tasks (
  id                uuid        PRIMARY KEY DEFAULT uuidv7(),
  kind              text        NOT NULL CHECK (kind ~ '^[a-z][a-z0-9-]{0,39}$'),
  owner_id          uuid        NOT NULL REFERENCES users ON DELETE CASCADE,
  state             task_state  NOT NULL DEFAULT 'queued',
  params            jsonb       NOT NULL,
  plan              jsonb,
  progress          jsonb       NOT NULL DEFAULT '{}',
  error             text,
  cancel_requested  boolean     NOT NULL DEFAULT false,
  runner            text,
  lease_until       timestamptz,
  attempts          smallint    NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  started_at        timestamptz,
  finished_at       timestamptz,
  dismissed_at      timestamptz,
  CONSTRAINT tasks_lease CHECK ((state = 'running') = (runner IS NOT NULL AND lease_until IS NOT NULL))
);

-- Одно незавершённое задание вида на владельца — правило держит база, а не проверка перед вставкой.
CREATE UNIQUE INDEX tasks_one_active_idx ON tasks (owner_id, kind) WHERE state IN ('queued', 'running');
-- Очередь исполнителя: только незавершённые, в порядке постановки.
CREATE INDEX tasks_queue_idx ON tasks (created_at) WHERE state IN ('queued', 'running');
-- Последнее задание владельца (страница показывает его ход или итог).
CREATE INDEX tasks_owner_idx ON tasks (owner_id, kind, created_at DESC);


-- Down Migration
-- Задания теряются: идущие обрываются, итоги завершённых пропадают.

DROP TABLE tasks;
DROP TYPE task_state;
