-- 1. users.botadmin → users.admin: признак администратора нужен не только боту (общие воркеры на сайте).
--    Права на столбец (GRANT SELECT (…, botadmin) пользователю бота) привязаны к столбцу, а не к имени, и
--    переименование переживают. Код сайта и бота-компаньона (dsStalker-bot) обновляется вместе с миграцией:
--    старый код после неё читает несуществующий столбец.
--
-- 2. user_activity — последняя активность пользователей: по строке на пользователя, только последняя операция.
--    Нужна, чтобы видеть, кто сейчас работает на сайте: выбирать время обновления кода и предупреждать через
--    бота-компаньона тех, кто скорее всего в системе.
--
--    * UNLOGGED: таблица не пишется в WAL и не уходит на реплики — запись почти как в память. После аварийной
--      остановки PostgreSQL она пуста (при обычном перезапуске сохраняется); потеря не страшна — данные живут минуты.
--      Настоящей таблицы в памяти, видимой и сайту, и боту, в PostgreSQL нет.
--    * seen_at — последний запрос пользователя к сайту, любой, включая фоновые опросы открытой вкладки
--      («вкладка открыта»); at / operation — последнее действие самого пользователя (имя процедуры tRPC,
--      например dossiers.updateItem; опросы хода заданий сюда не попадают). at пуст, пока были только опросы.
--    * В operation только имя процедуры — никаких параметров запроса, искомых значений и названий объектов.
--    * Сайт пишет не на каждый запрос, а пачкой раз в несколько секунд (apps/server/src/activity.ts), поэтому
--      время — с точностью до этого шага.
--
-- Кто сейчас работает:
--   SELECT u.tg_id, u.display_name, a.at, a.operation, a.seen_at
--   FROM user_activity a JOIN users u ON u.id = a.user_id
--   WHERE a.seen_at > now() - interval '5 minutes' ORDER BY a.seen_at DESC;

-- Up Migration

ALTER TABLE users RENAME COLUMN botadmin TO admin;

CREATE UNLOGGED TABLE user_activity (
  user_id    uuid        PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  seen_at    timestamptz NOT NULL,
  at         timestamptz,
  operation  text        CHECK (length(operation) BETWEEN 1 AND 100),
  CONSTRAINT user_activity_operation CHECK ((at IS NULL) = (operation IS NULL))
);

CREATE INDEX user_activity_seen_idx ON user_activity (seen_at);


-- Down Migration

DROP TABLE user_activity;

ALTER TABLE users RENAME COLUMN admin TO botadmin;
