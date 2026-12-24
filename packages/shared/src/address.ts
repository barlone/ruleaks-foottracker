// Повторы в перечне адресов одного человека: один адрес приходит из утечек в разной записи и разной полноте.
// Адрес разбирается на слова с видом (область, район, населённый пункт, улица) и части дома (дом, корпус, квартира…);
// лишним считается адрес, всё содержание которого есть в другом, более полном. Правила намеренно осторожные:
// оставить повтор лучше, чем потерять другой адрес, поэтому опечатки в словах не прощаются.
// i18n-ignore-file: слова для разбора адреса

type WordClass = 'region' | 'district' | 'place' | 'street' | '';

interface Word {
  text: string;
  cls: WordClass;
  /** Вид улицы (ул, пер, пр-кт…): «ул Садовая» и «пер Садовый» — разные; null — не известен. */
  street: string | null;
  latin: boolean;
  /** Стоит после предлога («5 км до Чебаркуля») — в косвенном падеже. */
  oblique: boolean;
}

interface Address {
  words: Word[];
  /** Часть адреса → значение: house, corp, flat, str, … ; прочие числа — other:<число>. */
  parts: Map<string, string>;
  index: string | null;
  russia: boolean;
}

const set = (s: string) => new Set(s.split(' '));

const LABELS = new Map<string, WordClass>();
for (const [cls, words] of [
  ['region', 'обл область край кр респ республика ао округ obl oblast kray krai'],
  ['district', 'р-н рн район raion rayon'],
  ['place', 'г гор город с село пос поселок посёлок пгт рп деревня дер ст-ца станица хутор х аул снт г-к g gorod'],
  ['street', 'ул улица пр-кт пр-т просп проспект пер переулок б-р бульвар бул ш шоссе пр-д проезд наб набережная пл площадь туп тупик мкр мкрн микрорайон кв-л квартал ul ulitsa ulica'],
] as const) for (const w of words.split(' ')) LABELS.set(w, cls);

/** Метка улицы → её вид в одной записи. */
const STREET_KINDS = new Map<string, string>();
for (const words of [
  'ул улица ul ulitsa ulica', 'пр-кт пр-т просп проспект', 'пер переулок', 'б-р бульвар бул', 'ш шоссе', 'пр-д проезд', 'наб набережная', 'пл площадь',
  'туп тупик', 'мкр мкрн микрорайон', 'кв-л квартал',
]) for (const w of words.split(' ')) STREET_KINDS.set(w, words);

/** Метка перед числом → часть адреса. */
const PART_LABELS = new Map<string, string>();
for (const [part, words] of [
  ['house', 'д дом вл владение dom d'], ['corp', 'к корп корпус'], ['str', 'стр строение'], ['flat', 'кв квартира kv'],
  ['office', 'оф офис'], ['room', 'ком комн комната'], ['entrance', 'под подъезд'], ['floor', 'эт этаж'], ['plot', 'уч участок'],
] as const) for (const w of words.split(' ')) PART_LABELS.set(w, part);

const RUSSIA = set('россия рф russia rossiya');
const NOISE = set('автономный авт российская федерация им имени');
const PREPOSITIONS = set('до от около близ возле');
const MONTHS = set('января февраля марта апреля мая июня июля августа сентября октября ноября декабря');
const ALIASES: Record<string, string> = {
  спб: 'санкт петербург', мск: 'москва', хмао: 'ханты мансийский', moscow: 'москва', spb: 'санкт петербург', petersburg: 'петербург', saint: 'санкт',
};
/** Латинские буквы номера дома, неотличимые на вид от русских. */
const LOOKALIKE: Record<string, string> = { a: 'а', c: 'с', e: 'е' };

const ORDINAL = /^(\d+)-(й|я|ый|ий|ой|ая|ое|го|летия|лет)$/;
const NUMBER = /^\d+[а-яa-z]?(?:\/\d+[а-яa-z]?)?$/;

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's',
  т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'iu', я: 'ia',
};

/** Слово в общем для кириллицы и транслита виде: «Краснодар» = «Krasnodar», «Ханты» = «Xanty». */
const fold = (s: string): string => [...s].map((c) => TRANSLIT[c] ?? c).join('')
  .replace(/shch/g, 'sch').replace(/kh|x/g, 'h').replace(/ts/g, 'c').replace(/[yj]/g, 'i').replace(/i+/g, 'i').replace(/^ie/, 'e');

/** Основа для косвенного падежа: «Чебаркуля» и «Чебаркуль» → «чебаркул». */
const stem = (s: string): string => (s.length > 4 ? s.replace(/[аяыиеуюьо]$/, '') : s);

const isAdjective = (s: string): boolean => /(?:ая|ий|ый|ой|ое)$/.test(s);

interface Token {
  text: string;
  /** Номер фрагмента между запятыми. */
  seg: number;
}

function tokenize(raw: string): Token[] {
  const s = raw.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/["'«»“”]/g, '');
  const out: Token[] = [];
  s.split(/[,;\n]/).forEach((part, seg) => {
    for (const chunk of part.split(/[^\p{L}\p{N}/-]+/u)) {
      const w = chunk.replace(/^[/-]+|[/-]+$/g, '');
      if (!w) continue;
      const ordinal = ORDINAL.exec(w);
      if (ordinal) out.push({ text: `${ordinal[1]}-${ordinal[2]}`, seg });
      else if (LABELS.has(w)) out.push({ text: w, seg });
      else {
        for (const piece of w.split('-').filter(Boolean)) {
          // «д10», «кв104», «10к2» — метка слитно с числом.
          const glued = /^(\d+[а-я]?)(к|корп|стр)(\d+)$/.exec(piece) ?? /^()(д|дом|к|корп|стр|кв|оф)(\d.*)$/.exec(piece);
          for (const x of glued ? glued.slice(1).filter(Boolean) : (ALIASES[piece] ?? piece).split(' ')) out.push({ text: x, seg });
        }
      }
    }
  });
  return out;
}

function parseAddress(raw: string): Address {
  const tokens = tokenize(raw);
  const a: Address = { words: [], parts: new Map(), index: null, russia: false };
  /** Числа без метки: значение и фрагмент. */
  const loose: Token[] = [];
  /** Фрагмент → слова и метки вида по порядку. */
  const segments = new Map<number, (Word | { label: WordClass; text: string })[]>();
  const put = (seg: number, item: Word | { label: WordClass; text: string }) => {
    const list = segments.get(seg);
    if (list) list.push(item);
    else segments.set(seg, [item]);
  };
  const setPart = (part: string, value: string) => {
    const had = a.parts.get(part);
    if (had === undefined) a.parts.set(part, value);
    else if (had !== value) a.parts.set(`${part}:${value}`, value);
  };

  for (let i = 0; i < tokens.length; i++) {
    const { text, seg } = tokens[i]!;
    const next = tokens[i + 1];
    const word = (t: string) => put(seg, { text: t, cls: '', street: null, latin: /^[a-z]{3,}$/.test(t), oblique: PREPOSITIONS.has(tokens[i - 1]?.text ?? '') });
    /** Число вместе с отдельно стоящей буквой дома («2 а»); сдвигает i. */
    const number = (at: number): string => {
      let value = tokens[at]!.text;
      const letter = tokens[at + 1];
      const after = tokens[at + 2];
      if (/^\d+$/.test(value) && letter?.seg === tokens[at]!.seg && /^[а-яa-z]$/.test(letter.text) && letter.text !== 'к'
        && (!after || after.seg !== letter.seg || NUMBER.test(after.text) || (PART_LABELS.has(after.text) && !LABELS.has(letter.text)))) {
        value += letter.text;
        i = at + 1;
      } else i = at;
      return value.replace(/[ace]/g, (c) => LOOKALIKE[c]!);
    };

    if (/^\d{6}$/.test(text)) {
      if (a.index === null) a.index = text;
      else if (a.index !== text) a.parts.set(`other:${text}`, text);
    } else if (NUMBER.test(text)) {
      if (next?.text === 'км') {
        a.parts.set('km', text);
        i++;
      } else if (/^\d+$/.test(text) && next?.seg === seg && (next.text === 'лет' || MONTHS.has(next.text))) word(text);
      else {
        loose.push({ text: number(i), seg });
      }
    } else if (PART_LABELS.has(text) && next && NUMBER.test(next.text) && !/^\d{6}$/.test(next.text)) {
      setPart(PART_LABELS.get(text)!, number(i + 1));
    } else if (LABELS.has(text)) put(seg, { label: LABELS.get(text)!, text });
    // «д Ивановка» — деревня, «п Мирный» — посёлок.
    else if ((text === 'д' || text === 'п') && next?.seg === seg) put(seg, { label: 'place', text });
    else if (RUSSIA.has(text)) a.russia = true;
    else if (!NOISE.has(text) && !PREPOSITIONS.has(text)) word(text);
  }

  for (const items of segments.values()) classify(items, a.words);

  // Числа без меток: дом, затем квартира, а если их три — дом, корпус, квартира. Уже известные («д. 10, кв. 104, 10, 104») — повтор.
  const known = new Set(a.parts.values());
  let rest = loose.filter((n) => !known.has(n.text));
  if (!a.parts.has('house') && rest.length) a.parts.set('house', rest.shift()!.text);
  // «2 а 9 5» — разорванный номер квартиры: у дома с буквой корпуса не бывает, а цифры разделены одним пробелом.
  if (rest.length === 2 && /\p{L}$/u.test(a.parts.get('house') ?? '') && rest[0]!.seg === rest[1]!.seg && rest.every((n) => /^\d$/.test(n.text))) {
    rest = [{ text: rest[0]!.text + rest[1]!.text, seg: rest[0]!.seg }];
  }
  if (rest.length === 2 && !a.parts.has('corp') && !a.parts.has('flat')) a.parts.set('corp', rest.shift()!.text);
  if (rest.length === 1 && !a.parts.has('flat')) a.parts.set('flat', rest.shift()!.text);
  for (const n of rest) a.parts.set(`other:${n.text}`, n.text);
  return a;
}

/** Вид слов фрагмента — по меткам: «г Миасс», «ул Гражданская» (метка впереди) или «ЕКАТЕРИНБУРГ Г ГРАЖДАНСКАЯ УЛ» (позади). */
function classify(items: readonly (Word | { label: WordClass; text: string })[], out: Word[]): void {
  const isWord = (x: (typeof items)[number] | undefined): x is Word => !!x && 'cls' in x;
  // Область, край, район: метка относится к прилагательному перед ней, иначе — к слову после («Республика Татарстан»).
  items.forEach((x, i) => {
    if (isWord(x) || (x.label !== 'region' && x.label !== 'district')) return;
    const before = items[i - 1];
    const after = items[i + 1];
    if (isWord(before)) before.cls = x.label;
    else if (isWord(after) && x.text.startsWith('респ')) after.cls = x.label;
  });
  const inner = items.filter((x) => (isWord(x) ? !x.cls : x.label === 'place' || x.label === 'street'));
  const prefix = isWord(inner.at(-1));
  let label: { label: WordClass; text: string } | null = null;
  const mark = (w: Word, by: { label: WordClass; text: string }) => {
    w.cls = by.label;
    w.street = STREET_KINDS.get(by.text) ?? null;
  };
  let pending: Word[] = [];
  for (const x of inner) {
    if (isWord(x)) {
      if (label) mark(x, label);
      else pending.push(x);
    } else if (prefix) label = x;
    else {
      for (const w of pending) mark(w, x);
      pending = [];
    }
  }
  out.push(...items.filter(isWord));
}

/** Слово w короткого адреса — то же, что слово x полного. */
function sameWord(w: Word, x: Word): boolean {
  // Вид должен совпадать или быть неизвестен; «Московская обл» и просто «Московская» — не обязательно одно и то же.
  if (w.cls !== x.cls && ((w.cls && x.cls) || (w.cls === 'region' && isAdjective(w.text)))) return false;
  if (w.street && x.street && w.street !== x.street) return false;
  if (w.text === x.text) return true;
  if ((w.oblique || x.oblique) && stem(w.text) === stem(x.text)) return true;
  return w.latin !== x.latin && fold(w.text) === fold(x.text);
}

/** Слитный транслит нескольких слов подряд, последнее — возможно, не целиком: «XantyMansi» — «Ханты-Мансийский». */
function gluedWords(w: Word, words: readonly Word[]): boolean {
  if (!w.latin || w.text.length < 6) return false;
  const key = fold(w.text);
  return words.some((_, from) => {
    let left = key;
    for (let i = from; i < words.length; i++) {
      const part = fold(words[i]!.text);
      if (part && left.startsWith(part)) left = left.slice(part.length);
      else return i > from && left.length >= 4 && part.startsWith(left);
      if (!left) return i > from;
    }
    return false;
  });
}

/** Всё, что сказано в адресе a, есть и в адресе b. */
function covers(b: Address, a: Address): boolean {
  for (const [part, value] of a.parts) if (b.parts.get(part) !== value) return false;
  // Индекс при известном доме ничего не добавляет, и в утечках он часто чужой.
  if (a.index && a.index !== b.index && !(a.parts.has('house') && a.words.length)) return false;
  if (!a.words.length) return a.index || a.parts.size ? !!a.index && !a.parts.size : a.russia && (b.russia || !!b.index || b.words.some((w) => w.cls === 'region'));
  // Одно слово, совпавшее лишь с улицей, — не тот же адрес: «Октябрьский» — это город, а не «ул Октябрьский …».
  let solid = a.parts.has('house');
  for (const w of a.words) {
    const same = b.words.filter((x) => sameWord(w, x));
    if (!same.length && !gluedWords(w, b.words)) return false;
    if (w.cls === 'street' || !same.length || same.some((x) => x.cls !== 'street')) solid = true;
  }
  return solid;
}

/** Насколько адрес подробен: при взаимном совпадении остаётся более подробный, а из равных — записанный кириллицей. */
function detail(a: Address): number {
  const words = new Set(a.words.map((w) => w.text)).size;
  return (words + a.parts.size) * 100 + (a.index ? 20 : 0) + a.words.filter((w) => w.cls).length - (a.words.some((w) => w.latin) ? 50 : 0);
}

/**
 * Перечень адресов без повторов: убираются адреса, содержание которых целиком есть в другом адресе перечня.
 * Порядок и написание оставшихся не меняются.
 */
export function uniqueAddresses(list: readonly string[]): string[] {
  if (list.length < 2) return [...list];
  const all = list.map((raw, at) => {
    const address = parseAddress(raw);
    return { at, address, detail: detail(address) };
  });
  const kept: typeof all = [];
  for (const x of [...all].sort((p, q) => q.detail - p.detail || p.at - q.at)) {
    if (!kept.some((k) => covers(k.address, x.address))) kept.push(x);
  }
  return kept.sort((p, q) => p.at - q.at).map((x) => list[x.at]!);
}
