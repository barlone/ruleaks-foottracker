-- Воркеры через WireGuard ([workers] transport = wireguard): воркер ↔ UDP-ретранслятор ↔ интерфейс wgw сервера.
-- Сайт не знает адресов воркеров, воркеры — адреса сайта (dsStalkerWorker, docs/wireguard.md).
--
--   workers.wg_public_key  — открытый ключ WireGuard воркера (закрытый есть только у воркера). NULL — привязан по
--                            https, без туннеля;
--   workers.tunnel_ip      — его адрес в туннеле: запросы API воркеров принимаются только с него, а WireGuard
--                            гарантирует, что пакет с этого адреса пришёл от владельца ключа. Адрес не переиспользуется
--                            и после отзыва — пир отозванного воркера ещё сутки остаётся, чтобы тот получил 401;
--   worker_pairings.entry_ip — адрес одноразового ключа входа из приглашения (вместо кода: приглашение несёт закрытый
--                            ключ входа, в базе — только открытый, в code_hash его sha256); entry_key — открытый ключ
--                            входа для пира wgw. NULL у обоих — привязка по коду (transport = https).

-- Up Migration

ALTER TABLE workers
  ADD COLUMN wg_public_key text CHECK (wg_public_key ~ '^[A-Za-z0-9+/]{43}=$'),
  ADD COLUMN tunnel_ip inet UNIQUE CHECK (masklen(tunnel_ip) = 32);
-- Ключ одного действующего воркера не годится другому.
CREATE UNIQUE INDEX workers_wg_key_idx ON workers (wg_public_key) WHERE revoked_at IS NULL;

ALTER TABLE worker_pairings
  ADD COLUMN entry_key text CHECK (entry_key ~ '^[A-Za-z0-9+/]{43}=$'),
  ADD COLUMN entry_ip inet UNIQUE CHECK (masklen(entry_ip) = 32),
  ADD CONSTRAINT worker_pairings_entry_check CHECK ((entry_key IS NULL) = (entry_ip IS NULL));


-- Down Migration
-- Воркеры, привязанные через WireGuard, остаются без ключа и адреса — их придётся привязать заново.

ALTER TABLE worker_pairings DROP CONSTRAINT worker_pairings_entry_check, DROP COLUMN entry_ip, DROP COLUMN entry_key;
DROP INDEX workers_wg_key_idx;
ALTER TABLE workers DROP COLUMN tunnel_ip, DROP COLUMN wg_public_key;
