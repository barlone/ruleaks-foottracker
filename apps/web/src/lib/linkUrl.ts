/** Адрес, набранный или вставленный в поле ссылки: без пробелов по краям, без схемы — https. Пустое поле — ''. */
export function linkUrl(value: string): string {
  const s = value.trim();
  return !s || /^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/\//, '')}`;
}
