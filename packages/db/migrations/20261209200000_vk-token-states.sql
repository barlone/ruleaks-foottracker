-- Токены API VK: два новых итога в check_state — их ставит и проверка, и пул токенов (apps/server/src/vk/pool.ts),
-- когда VK отвечает на обычный запрос требованием, которое сервер выполнить не может:
--   captcha    — код 14 «Captcha needed»: владелец слишком часто выполнял действие, VK ждёт капчу;
--   validation — код 17 «Validation required»: VK ждёт валидации пользователя в браузере.
-- Токен с таким состоянием в работу не берётся, пока администратор не нажмёт «Проверить» и VK не ответит.

-- Up Migration

ALTER TABLE vk_tokens
  DROP CONSTRAINT vk_tokens_check_state_check,
  ADD CONSTRAINT vk_tokens_check_state_check CHECK (check_state IN ('ok', 'invalid', 'error', 'captcha', 'validation'));


-- Down Migration
-- Токены, ждущие капчи или валидации, становятся «проверить не удалось».

UPDATE vk_tokens SET check_state = 'error' WHERE check_state IN ('captcha', 'validation');

ALTER TABLE vk_tokens
  DROP CONSTRAINT vk_tokens_check_state_check,
  ADD CONSTRAINT vk_tokens_check_state_check CHECK (check_state IN ('ok', 'invalid', 'error'));
