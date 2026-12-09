# nginx для прода: заголовки безопасности

Аудит безопасности, пункты 7 (нет защиты от clickjacking, MIME-sniffing, нет CSP) и 8 (внешние картинки в общих
досье). Страницу и статику на проде отдаёт nginx, а не Fastify, поэтому заголовки ставятся здесь.

| Файл | Что это |
|---|---|
| `foottracker-security.conf` | Сниппет `add_header`: X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy, COOP, HSTS, CSP |
| `foottracker.conf.example` | Образец `server { }`: где подключать сниппет, real_ip от Cloudflare, кэш сборки |
| `waczplayer.conf.example` | Поддомен плеера веб-архивов WACZ: внешний nginx (TLS, отказ неизвестным именам) и nginx в LXC (свои заголовки, только файлы плеера и `/wacz/`) |

## Установка

1. Задеплоить код этого коммита (`git pull`, `npm run build`): inline-скрипт темы вынесен в `/theme-init.js`,
   без этого CSP заблокирует его, и светлая тема будет мигать тёмной при загрузке.
2. `sudo cp deploy/nginx/foottracker-security.conf /etc/nginx/snippets/`
3. В своём `server { }` добавить `include /etc/nginx/snippets/foottracker-security.conf;`
   - на уровне `server` — для `/trpc/`, `/geo/`, `/scans/`, `/site-archive/`, `/worker/`;
   - **и внутрь каждого `location` со своим `add_header`** (у нас `location /` с `Cache-Control`): nginx не наследует
     `add_header` с уровня выше, если в `location` есть хоть один свой. Это самая частая ошибка — проверить шагом 5.
4. `sudo nginx -t && sudo systemctl reload nginx`
5. Проверка:
   ```bash
   curl -sI https://<сайт>/ | grep -iE 'x-frame|nosniff|referrer|content-security|permissions|strict-transport|opener'
   curl -sI https://<сайт>/dossiers | grep -ci content-security      # SPA fallback — тоже 1
   curl -sI "https://<сайт>/trpc/auth.mode" | grep -ci x-frame       # ответы приложения — тоже 1
   ```

## CSP: в два шага

Сниппет ставит `Content-Security-Policy-Report-Only`: ничего не блокирует, нарушения пишутся в консоль браузера
(«[Report Only] Refused to …»). Пройтись по сайту под своим входом: досье с фото и видео с Диска, граф расследования,
поиск по геоданным (карта), поиск по Google с фото профиля, сканы документов, экспорт PDF/файла, импорт. Если в консоли
пусто — заменить в сниппете имя заголовка на `Content-Security-Policy` и снова `reload`.

Пока второй шаг не сделан, CSP ничего не защищает. Проверка, что он сделан (в ответе не должно быть `-Report-Only`):

```
curl -sI "https://<сайт>/" | grep -i content-security-policy
```

## Журнал доступа

Ввод query-процедур tRPC лежит в строке запроса (`/trpc/search.job?input=…`): поисковые запросы, id досье. Поэтому в
`location /trpc/` примера стоит `access_log off;`. Если журнал нужен — завести в `http { }` формат без параметров
(`log_format ft_noargs '$remote_addr [$time_local] "$request_method $uri" $status $body_bytes_sent';`) и указать его:
`access_log /var/log/nginx/foottracker.trpc.log ft_noargs;`. То же касается журналов Cloudflare, если они включены.

На сборке (локально, `apps/web/dist` с этими заголовками) уже проверено: список досье, досье с медиа, граф,
страницы поиска — без нарушений. Карта грузила растровые тайлы `tile.openstreetmap.org` (`[geo-search] tiles = raster`,
режим для разработки) — CSP их заблокировал. Если на проде в `[geo-search]` `tiles`/`assets` стоят https-адреса,
их хосты надо дописать в `connect-src`; локальные пути (`pmtiles` с сервера) работают как есть.

## Пункт 8: что закрыто, а что нет

- `Referrer-Policy: no-referrer` — чужой сервер не видит адрес страницы (id досье, запрос поиска с ФИО или телефоном).
- **IP и время просмотра** внешний сервер картинки по-прежнему видит: браузер зрителя грузит её напрямую. Закрыть
  это в nginx можно только строгим `img-src` (вариант описан в конце сниппета): внешние картинки перестанут
  показываться. На проде их 3 (dossier.center, archive.is, occrp.org) — перезалить файлами или положить на Диск.
  Без потери внешних картинок это решается только в коде: сервер скачивает картинку при сохранении в медиа.

## Плеер веб-архивов: waczplayer

Плеер WACZ исполняет JS архивных страниц, поэтому живёт на своём поддомене (`waczplayer.dsstalker.online`), а не на
origin сайта. `waczplayer.conf.example` — два блока:

1. **Внешний nginx** — свой сертификат (`certbot certonly --nginx -d waczplayer.dsstalker.online`), прокси на
   отдельный порт LXC (8081), cookie вырезаются в обе стороны, WACZ потоком. Плюс `default_server` с
   `ssl_reject_handshake`: без него имя без своего блока попало бы в основной сайт.
2. **nginx в LXC** — отдельный `server` на 8081: только файлы плеера и `/wacz/` → приложение; маршрутов
   приложения (`/trpc`, `/scans`, `/geo`, `/site-archive`) там нет. Сниппет `foottracker-security.conf` сюда **не**
   подключать: в нём `X-Frame-Options DENY`, а плеер встраивается во фрейм сайта. Своя CSP держит сеть закрытой
   (`connect-src`, `img-src`, `media-src` — только `'self'`): архивный JS не ходит на живые сайты.

Плеер — `apps/waczplayer/public` прямо из репозитория (сборки нет; ReplayWeb.page 2.5.6 лежит там готовым,
`apps/waczplayer/NOTICE`). Чтобы он заработал: в `config.ini` `[site-archive] player-url = https://waczplayer.dsstalker.online`,
`player-port = 0`; в `frame-src` сниппета — `https://waczplayer.dsstalker.online` (место отмечено в комментарии к CSP).
Исключать `/wacz/` из хука `same-origin.ts` не нужно: страница плеера и файл архива на одном origin.

Проверка после `nginx -t && reload`:
```bash
curl -sI https://waczplayer.dsstalker.online/ | grep -iE 'content-security|x-frame'   # своя CSP, без X-Frame-Options
curl -sI https://waczplayer.dsstalker.online/trpc/auth.mode | head -1                 # 404: маршрутов приложения нет
curl -sI https://waczplayer.dsstalker.online/replay/sw.js | grep -i service-worker     # Service-Worker-Allowed: /
curl -s  https://waczplayer.dsstalker.online/wacz/x.y/archive.wacz                     # «Ссылка на просмотр устарела…» (403)
curl -skI https://<внешний IP>/ -H 'Host: unknown.example' ; echo $?                  # TLS отвергнут
```

## Связанное

- `[server] trust-proxy = 127.0.0.1` в `config.ini` — вместе с блоком real_ip из образца (адрес клиента для лимита
  попыток пароля). Числа там быть не может: сервер не запустится.
- Если HSTS уже включён в Cloudflare (SSL/TLS → Edge Certificates), строку `Strict-Transport-Security` в сниппете
  можно убрать — заголовок придёт дважды, браузеру это не мешает.
