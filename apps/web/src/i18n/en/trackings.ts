// Английский перевод: раздел «Отслеживания». Ключ — русский текст из кода (lib/i18n.ts).
const en: Record<string, string> = {
  // AppShell.tsx
  'Отслеживания': 'Trackings',
  'новое · изменения': 'new · changes',
  // TrackButton.tsx
  'Отслеживать': 'Track',
  'Не отслеживать': 'Stop tracking',
  'Сообщать о новых комментариях и реакциях пользователя — раздел «Отслеживания»': 'Report the user’s new comments and reactions — the “Trackings” section',
  'Убрать пользователя из отслеживаний': 'Remove the user from trackings',
  'Нажмите, чтобы повторить': 'Click to retry',
  // trackings.ts
  'Комментарии пользователя {id} отслеживаются': 'Comments of user {id} are being tracked',
  'Пользователь {id} убран из отслеживаний': 'User {id} removed from trackings',
  // TrackingsPage.tsx
  'Комментарии в Telegram': 'Telegram comments',
  'Изменения в данных, которые вас интересуют: что появилось с последнего просмотра.': 'Changes in the data you care about: what has appeared since you last looked.',
  'Пока никто не отслеживается. Найдите пользователя в разделе «Поиск в Telegram» и нажмите «Отслеживать» над результатом.': 'Nobody is being tracked yet. Find a user in “Telegram search” and press “Track” above the result.',
  'Отслеживается: {n}': 'Tracked: {n}',
  'с изменениями: {n}': 'with changes: {n}',
  'Новое': 'New',
  'Комментарии просмотрены': 'Comments viewed',
  'Реакции просмотрены': 'Reactions viewed',
  'Отслеживается с': 'Tracked since',
  'Новое считается просмотренным, когда открыты комментарии или реакции пользователя. Время — по часам API-сервера.': 'New data counts as viewed once the user’s comments or reactions are opened. Times are by the API server’s clock.',
  'приостановлено': 'paused',
  'Об изменениях API-сервер сообщает через бота: {alias}': 'The API server reports changes through the bot: {alias}',
  'Последнее изменение: {at}': 'Last change: {at}',
  'комментарии': 'comments',
  'реакции': 'reactions',
  'имя, ник или телефон': 'name, nickname or phone',
  'Нажмите, чтобы отметить просмотренным': 'Click to mark as viewed',
  'Возобновить с текущего момента': 'Resume from now on',
  'Приостановить: изменения за время паузы не сообщаются': 'Pause: changes made while paused are not reported',
  'Убрать из отслеживаний': 'Remove from trackings',
  // DossiersButton.tsx
  'Открыть досье «{title}»': 'Open dossier “{title}”',
  'Досье с этим Telegram ID: {n}': 'Dossiers with this Telegram ID: {n}',
  // errors.ts
  'Отслеживаний уже 1000 — больше API-сервер не разрешает. Уберите ненужные': 'There are already 1000 trackings — the API server allows no more. Remove the ones you do not need',
};

export default en;
