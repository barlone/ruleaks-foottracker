// Английский перевод: раздел «Списки» (пакетные операции). Ключ — русский текст из кода (lib/i18n.ts).
const en: Record<string, string> = {
  // AppShell.tsx
  'пакетные операции': 'batch operations',
  // ObjectActions.tsx
  'Удалить список': 'Delete list',
  'Вы действительно хотите удалить список «{title}»? Это действие необратимо.': 'Do you really want to delete the list “{title}”? This cannot be undone.',
  'Экспорт в Excel': 'Export to Excel',
  // ListsPage.tsx
  'Таблицы из одной или нескольких колонок — ФИО, ИНН, телефоны и другие атрибуты — для пакетной обработки.': 'Tables of one or more columns — full names, INNs, phones and other attributes — for batch processing.',
  'Новый список': 'New list',
  'Нет списков': 'No lists',
  'Колонки': 'Columns',
  'Строк': 'Rows',
  'строка|строки|строк': 'row|rows',
  'колонка|колонки|колонок': 'column|columns',
  'структура не задана': 'no structure yet',
  'Что это за список, откуда данные…': 'What this list is, where the data comes from…',
  // ListPage.tsx
  'Структура': 'Structure',
  'Данные': 'Data',
  'все списки': 'all lists',
  'Описания нет': 'No description',
  // StructureTab.tsx
  'Колонка — это атрибут (ФИО, ИНН, телефон…) или вспомогательное поле: текст без типа, флаг, цветовая метка. Название можно не задавать — тогда колонка называется по типу.': 'A column is an attribute (full name, INN, phone…) or an auxiliary field: untyped text, a flag, a colour mark. The name is optional — without it the column is named after its type.',
  'В списке пока нет колонок — добавьте первую': 'The list has no columns yet — add the first one',
  'Структура списка не задана': 'The list has no structure yet',
  'Заполнено': 'Filled',
  'При сохранении будут стёрты значения колонок: {names}': 'Saving will erase the values of columns: {names}',
  'Добавить колонку': 'Add column',
  'Сохранить структуру': 'Save structure',
  'К данным': 'To data',
  'Вспомогательные': 'Auxiliary',
  'заполнена {n} строка|заполнены {n} строки|заполнено {n} строк': '{n} row filled|{n} rows filled',
  'Удалить колонку': 'Delete column',
  // DataTab.tsx
  'В списке не может быть больше 20 000 строк': 'A list cannot have more than 20,000 rows',
  'Значения правее последней колонки отброшены.': 'Values to the right of the last column were dropped.',
  'Вставлена {n} строка|Вставлены {n} строки|Вставлено {n} строк': '{n} row pasted|{n} rows pasted',
  'Скопирована {n} строка|Скопированы {n} строки|Скопировано {n} строк': '{n} row copied|{n} rows copied',
  'Браузер не дал прочитать буфер обмена — щёлкните по таблице и нажмите Ctrl+V': 'The browser did not allow reading the clipboard — click the table and press Ctrl+V',
  'У списка ещё нет колонок.': 'The list has no columns yet.',
  'Задать структуру': 'Set up structure',
  'Найти в списке…': 'Find in list…',
  '{n} из {total}': '{n} of {total}',
  '{n} строка|{n} строки|{n} строк': '{n} row|{n} rows',
  'Удалить {n} строку|Удалить {n} строки|Удалить {n} строк': 'Delete {n} row|Delete {n} rows',
  'Скопировать строки в буфер обмена — отмеченные или все показанные — таблицей, как в Excel': 'Copy rows to the clipboard — the checked ones or all shown — as a table, like in Excel',
  'Копировать отмеченные': 'Copy checked',
  'Копировать все': 'Copy all',
  'Добавить в конец списка строки из буфера обмена: колонка или таблица из Excel. Ctrl+V в таблице вставляет от выбранной ячейки': 'Append rows from the clipboard to the end of the list: a column or a table from Excel. Ctrl+V in the table pastes starting at the selected cell',
  'Вставить строки': 'Paste rows',
  'Строка': 'Row',
  'Отметить все строки': 'Check all rows',
  'Список пуст. Добавьте строку или вставьте данные из буфера обмена (Ctrl+V) — например, колонку из Excel.': 'The list is empty. Add a row or paste data from the clipboard (Ctrl+V) — for example, a column from Excel.',
  'Список пуст': 'The list is empty',
  // lists.ts
  'да': 'yes',
  // @ft/shared lists.ts — вспомогательные типы колонок
  'Флаг': 'Flag',
  'Цветовая метка': 'Colour mark',
};

export default en;
