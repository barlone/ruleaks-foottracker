-- Статистика запросов шлюза dsstalker-api-gate (D:\GoProjs\dsstalker-api-gate), для которого эта база — основная
-- база токенов ([tokens-db] его config.ini). После каждого запроса к API шлюз пишет строку (service/reqstat.go):
--
--   SELECT public.add_api_req_stat_v1($1::timestamptz, $2::int, $3::varchar, $4::varchar, $5::jsonb, $6::jsonb)
--
-- и ждёт в ответ номер вставленной строки или -1, если такого токена нет. Без функции каждая запись терялась
-- с ошибкой "function public.add_api_req_stat_v1(...) does not exist" (алерт шлюза reqstat_insert).
-- Сигнатуру не менять: шлюз приводит типы аргументов явно, и функция с другими типами для него не существует.
--
-- * Токен хранится номером tokens.row_id, а не самим uuid: токен — секрет, а статистику читают чаще, чем tokens.
--   Внешнего ключа нет намеренно: строки статистики не должны мешать удалить токен, а история запросов —
--   пропадать вместе с ним.
-- * Шлюз передаёт токен текстом, а tokens.token — uuid: параметр приводится к uuid, строка другой формы читается
--   как «нет такого токена» (-1), а не как ошибка.
-- * SECURITY DEFINER: пользователю шлюза хватает EXECUTE на функцию (у PUBLIC он есть по умолчанию), права на
--   INSERT в таблицу и на её последовательность ему не нужны. search_path зафиксирован, как положено такой функции.

-- Up Migration

CREATE TABLE api_req_stat (
  row_id         bigserial    PRIMARY KEY,
  at             timestamptz  NOT NULL,   -- когда запрос пришёл на эндпоинт
  duration_msec  integer      NOT NULL,   -- до ответа по существу (у долгого поиска — до конца задания)
  request        varchar      NOT NULL,   -- путь маршрута, например /ruleaks/v1/raw_search.byphone
  token_id       integer      NOT NULL,   -- tokens.row_id
  params         jsonb,                   -- параметры запроса (токен в них шлюз маскирует)
  result         jsonb                    -- {"result":"success"} | {"result":"error","error_code":N,"error_text":"…"}
);

-- Расход токена за период — главный вопрос к этой таблице.
CREATE INDEX api_req_stat_token_at_idx ON api_req_stat (token_id, at);

CREATE FUNCTION public.add_api_req_stat_v1(
  p_at timestamp with time zone,
  p_duration integer,
  p_request character varying,
  p_token character varying,
  p_params jsonb,
  p_result jsonb)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
DECLARE
  vToken   uuid;
  vTokenId integer;
  vRowId   bigint;
BEGIN
  BEGIN
    vToken = p_token::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN -1; -- не uuid: такого токена нет
  END;

  SELECT row_id INTO vTokenId FROM public.tokens WHERE token = vToken;

  IF vTokenId IS NULL THEN
    RETURN -1; -- такого токена нет
  END IF;

  INSERT INTO public.api_req_stat (at, duration_msec, request, token_id, params, result)
  VALUES (p_at, p_duration, p_request, vTokenId, p_params, p_result)
  RETURNING row_id INTO vRowId;

  RETURN vRowId;
END;
$function$;


-- Down Migration
-- Статистика запросов теряется; шлюз снова будет терять каждую запись с алертом reqstat_insert.

DROP FUNCTION public.add_api_req_stat_v1(timestamptz, integer, varchar, varchar, jsonb, jsonb);
DROP TABLE api_req_stat;
