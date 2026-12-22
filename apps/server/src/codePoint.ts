/** Символ по числовому коду из HTML-сущности (&#…;). Код из чужого текста: непригодный — «�», а не исключение. */
export const codePoint = (code: number): string =>
  (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd');
