import {
  Award, BookUser, Briefcase, Building, CalendarPlus, Cake, Car, CarFront, CreditCard, Cross, FileText, Flag, Gauge, Globe, Hash, HardHat,
  IdCard, Image, Info, Link, List, Mail, MapPin, MapPinned, Medal, MessageCircle, Network, Palette, Phone, RectangleEllipsis,
  ScanLine, School, Send, Shield, ThumbsUp, Type, User, type LucideIcon,
} from 'lucide-react';
import { deepField } from '@ft/shared';

// Глифы атрибутов — как в HTML-отчётах бота (pyruleaks-bot, app/reports: Font Awesome 6 в template_rawsearch.html и
// _DEEP_ITEM_LABELS), в иконках lucide: fa-user → User, fa-birthday-cake → Cake, fa-id-card → IdCard и т. д.
// Отступления: у бота госномер, VIN и транспорт — один fa-car, дата регистрации — fa-link (как ссылка); здесь у них
// свои значки, иначе их не различить. Ключ — поле ответа шлюза / тип атрибута досье (ATTR_TYPES) / тип колонки списка.

export const ATTR_GLYPHS: Readonly<Record<string, LucideIcon>> = {
  names: User,
  bdays: Cake,
  ddays: Cross,
  pbnames: BookUser,
  addrs: MapPin,
  birthaddrs: MapPin,
  regaddrs: MapPin,
  liveaddrs: MapPin,
  inns: IdCard,
  snilss: IdCard,
  pasps: IdCard,
  forpasps: IdCard,
  ogrnips: IdCard,
  bsvids: FileText,
  phones: Phone,
  emails: Mail,
  niks: Hash,
  tgids: Send,
  skypes: MessageCircle,
  weblinks: Link,
  milpns: Shield,
  milranks: Medal,
  milposs: Award,
  milunits: Network,
  works: Briefcase,
  positions: HardHat,
  orgs: Building,
  educs: School,
  plates: RectangleEllipsis,
  vehicles: Car,
  vins: CarFront,
  bankcards: CreditCard,
  geolocs: MapPinned,
  ips: Globe,
  regdates: CalendarPlus,
  infos: Info,
  // Сканы документов и фотографии — не атрибут, но в фильтре и выборе второго шага стоят рядом с ними.
  scans: ScanLine,
  photos: Image,
  // Вспомогательные типы колонок списка.
  text: Type,
  textlist: List,
  flag: Flag,
  color: Palette,
  pindex: Gauge,
};

/** Вид поиска по атрибутам → поле, чей глиф у него (Facebook ID поля нет — свой значок). */
const KIND_FIELDS: Readonly<Record<string, string>> = {
  phone: 'phones', email: 'emails', name: 'names', tgid: 'tgids', inn: 'inns', snils: 'snilss', pasp: 'pasps', fpasp: 'forpasps',
  plate: 'plates', vin: 'vins', card: 'bankcards', link: 'weblinks', ip: 'ips', milpn: 'milpns', bsvid: 'bsvids', orgnn: 'orgs',
  addr: 'addrs',
};

/** Глиф атрибута по полю шлюза, типу атрибута досье или колонки (строки deep-поиска — через deepField). */
export function attrGlyph(field: string): LucideIcon | null {
  return ATTR_GLYPHS[field] ?? ATTR_GLYPHS[deepField(field)] ?? null;
}

/** Глиф вида поиска по атрибутам. */
export function kindGlyph(kind: string): LucideIcon | null {
  if (kind === 'fbid') return ThumbsUp;
  const field = KIND_FIELDS[kind];
  return field ? ATTR_GLYPHS[field] ?? null : null;
}
