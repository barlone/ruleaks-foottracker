// Плеер веб-архивов WACZ сайта d.s. Stalker (поддомен waczplayer): страница открывается во фрейме досье или
// в отдельной вкладке со ссылкой вида
//   https://waczplayer.<домен>/#t=<подписанный токен>&url=<адрес страницы>[&ts=<время>]
// Токен — короткоживущий, подписан сервером сайта (apps/server/src/archive/player.ts): по нему /wacz/<токен>/archive.wacz
// отдаёт файл архива (с Range-запросами — ReplayWeb читает WACZ кусками). Cookie сайта сюда не приходят.
// Параметры — во фрагменте (#), а не в query: фрагмент не уходит на сервер и в журналы nginx.
// Сам плеер — ReplayWeb.page (ui.js + replay/sw.js, AGPL-3.0, без изменений).

(function () {
  'use strict';

  var params = new URLSearchParams(location.hash.slice(1));
  var token = params.get('t') || '';
  var url = params.get('url') || '';
  var ts = params.get('ts') || '';
  var root = document.getElementById('player');
  var message = document.getElementById('message');

  function fail(text) {
    root.hidden = true;
    message.hidden = false;
    message.textContent = text;
  }

  // Токен: base64url + точка + подпись; ничего другого в адрес файла не подставляется.
  if (!/^[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{20,100}$/.test(token)) {
    fail('Ссылка на архив неполная или устарела — откройте архив заново из досье.');
    return;
  }
  if (!customElements.get('replay-web-page')) {
    fail('Плеер не загрузился (ui.js).');
    return;
  }

  // Фрагмент больше не нужен: токен не остаётся в адресной строке, истории и закладках.
  history.replaceState(null, '', location.pathname);

  function mount() {
    var el = document.createElement('replay-web-page');
    el.setAttribute('source', new URL('./wacz/' + token + '/archive.wacz', location.href).href);
    if (/^https?:\/\//i.test(url)) el.setAttribute('url', url);
    if (/^\d{14}$/.test(ts)) el.setAttribute('ts', ts);
    el.setAttribute('replaybase', './replay/');
    // Строка адреса и список страниц архива — навигация «как в браузере» внутри записи.
    el.setAttribute('embed', 'default');
    root.appendChild(el);
  }

  // Первое открытие в браузере: ReplayWeb регистрирует service worker и сразу грузит фрейм /replay/ — если worker ещё
  // не активен, фрейм уходит на сервер и получает 404. Поэтому тот же worker (тот же адрес и scope, что у ReplayWeb)
  // регистрируется здесь, и плеер создаётся, когда worker активен.
  if (!('serviceWorker' in navigator)) {
    fail('Браузер не поддерживает service worker — плеер веб-архивов не работает (нужен https и не приватный режим).');
    return;
  }
  navigator.serviceWorker.register('./replay/sw.js?serveIndex=1', { scope: './replay/' }).then(function (reg) {
    var sw = reg.active || reg.waiting || reg.installing;
    if (!sw || sw.state === 'activated') return mount();
    sw.addEventListener('statechange', function onChange() {
      if (sw.state === 'activated') {
        sw.removeEventListener('statechange', onChange);
        mount();
      }
    });
  }, function (e) {
    fail('Плеер не запустился: ' + (e && e.message ? e.message : e));
  });
})();
