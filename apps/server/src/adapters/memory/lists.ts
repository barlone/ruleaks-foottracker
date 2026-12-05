import { applyListCells, newId, rowsForColumns, type DataList, type DataListSummary, type ListCellEdit, type ListColumn, type ListRow, type Share } from '@ft/shared';
import { roleOf } from '../../authz.ts';
import { VersionConflict, type DataListHead, type DataListPatch, type DataListRepo, type DataListStamp, type Scope } from '../../ports.ts';

// Списки в памяти. ПРОТОТИП раздела: это единственное хранилище списков (и при включённом [project-db]) —
// данные живут до перезапуска сервера. Чтобы раздел не был пустым после каждого перезапуска, пользователю при
// первом обращении заводится демо-список с вымышленными данными.

const now = () => new Date().toISOString();
const clone = <T,>(v: T): T => structuredClone(v);

function bump(l: DataList, version?: number): DataListStamp {
  if (version !== undefined && l.version !== version) throw new VersionConflict(l.version);
  l.version += 1;
  l.updatedAt = now();
  return { version: l.version, updatedAt: l.updatedAt };
}

export class MemoryLists implements DataListRepo {
  private map = new Map<string, DataList>();
  /** Кому демо-список уже заведён (удалённый заново не появляется). */
  private seeded = new Set<string>();

  private must(id: string): DataList {
    const l = this.map.get(id);
    if (!l) throw new Error('NOT_FOUND');
    return l;
  }

  async list(userId: string, scope: Exclude<Scope, 'public'>, filter: { title?: string; tagTexts?: string[] } = {}): Promise<DataListSummary[]> {
    if (!this.seeded.has(userId)) {
      this.seeded.add(userId);
      const demo = demoList(userId);
      this.map.set(demo.id, demo);
    }
    const q = filter.title?.trim().toLowerCase();
    return [...this.map.values()]
      .filter((l) => {
        if (scope === 'mine') return l.ownerId === userId;
        if (scope === 'shared') return l.ownerId !== userId && roleOf(userId, l) !== null;
        return roleOf(userId, l) !== null;
      })
      .filter((l) => (!q || l.title.toLowerCase().includes(q)) && (filter.tagTexts ?? []).every((text) => l.tags.some((t) => t.text === text)))
      .sort((a, b) => a.title.localeCompare(b.title, 'ru'))
      .map((l) => ({
        id: l.id, ownerId: l.ownerId, title: l.title, tags: clone(l.tags), visibility: l.visibility, updatedAt: l.updatedAt,
        columns: clone(l.columns), rowCount: l.rows.length, role: roleOf(userId, l) ?? 'viewer',
      }));
  }

  async get(id: string) {
    const l = this.map.get(id);
    return l ? clone(l) : null;
  }

  async head(id: string): Promise<DataListHead | null> {
    const l = this.map.get(id);
    if (!l) return null;
    const { rows, ...rest } = l;
    return { ...clone(rest), rowCount: rows.length };
  }

  async create(input: Pick<DataList, 'ownerId' | 'title' | 'descriptionMd'> & { columns?: ListColumn[]; rows?: ListRow[] }) {
    const l: DataList = {
      id: newId(), ownerId: input.ownerId, title: input.title, descriptionMd: input.descriptionMd, tags: [], visibility: 'private', shares: [],
      columns: clone(input.columns ?? []), rows: clone(input.rows ?? []), version: 1, updatedAt: now(),
    };
    this.map.set(l.id, l);
    return clone(l);
  }

  async update(id: string, version: number, patch: DataListPatch) {
    const l = this.must(id);
    bump(l, version);
    Object.assign(l, clone(patch));
    return clone(l);
  }

  async saveColumns(id: string, version: number, columns: ListColumn[]) {
    const l = this.must(id);
    bump(l, version);
    l.rows = rowsForColumns(l.rows, l.columns, columns);
    l.columns = clone(columns);
    return clone(l);
  }

  async addRows(id: string, rows: ListRow[], at?: number) {
    const l = this.must(id);
    const known = new Set(l.rows.map((r) => r.id));
    // Строка с уже занятым id — повтор запроса: второй раз не добавляется.
    const fresh = rows.filter((r) => !known.has(r.id)).map((r) => applyListCells({ id: r.id, cells: {} }, Object.entries(r.cells).map(([columnId, value]) => ({ columnId, value })), l.columns));
    l.rows.splice(at === undefined ? l.rows.length : Math.max(0, Math.min(at, l.rows.length)), 0, ...fresh);
    return bump(l);
  }

  async setCells(id: string, edits: ListCellEdit[]) {
    const l = this.must(id);
    const byRow = new Map<string, ListCellEdit[]>();
    for (const e of edits) byRow.set(e.rowId, [...(byRow.get(e.rowId) ?? []), e]);
    l.rows = l.rows.map((r) => (byRow.has(r.id) ? applyListCells(r, byRow.get(r.id)!, l.columns) : r));
    return bump(l);
  }

  async removeRows(id: string, rowIds: string[]) {
    const l = this.must(id);
    const ids = new Set(rowIds);
    l.rows = l.rows.filter((r) => !ids.has(r.id));
    return bump(l);
  }

  async setShares(id: string, shares: Share[]) {
    const l = this.must(id);
    l.shares = clone(shares);
    bump(l);
    return clone(l);
  }

  async remove(id: string) {
    this.map.delete(id);
  }
}

/** Демо-список: все лица и номера вымышлены. */
function demoList(ownerId: string): DataList {
  const col = (title: string, type: string): ListColumn => ({ id: newId(), title, type });
  const name = col('', 'names');
  const bday = col('', 'bdays');
  const phone = col('', 'phones');
  const inn = col('', 'inns');
  const checked = col('Проверен', 'flag');
  const mark = col('Метка', 'color');
  const note = col('Примечание', 'text');
  const data: [string, string, string, string, string, string, string][] = [
    ['Орлов Виктор Андреевич', '14.03.1978', '+7 900 555-01-01', '770000000011', '1', '#ff5c7a', 'директор, подписывает договоры'],
    ['Орлова Марина Сергеевна', '02.11.1981', '+7 900 555-01-02', '770000000029', '1', '', 'супруга директора'],
    ['Громов Пётр Ильич', '27.07.1969', '+7 900 555-01-03', '', '', '#ffc85c', 'главный бухгалтер'],
    ['Седых Анна Павловна', '', '+7 900 555-01-04', '540000000037', '', '', ''],
    ['Ким Артём Олегович', '09.01.1990', '', '', '1', '#6cb8ff', 'номер уточнить'],
    ['Лебедев Игорь Николаевич', '30.05.1975', '+7 900 555-01-06', '780000000045', '', '', 'учредитель подрядчика'],
    ['Яковлева Ольга Дмитриевна', '18.09.1988', '+7 900 555-01-07', '', '', '#a3e635', ''],
    ['Тарасов Денис Юрьевич', '', '+7 900 555-01-08', '', '', '', 'водитель'],
  ];
  const columns = [name, bday, phone, inn, checked, mark, note];
  return {
    id: newId(), ownerId, title: 'Пример: сотрудники ООО «Вектор-Энск»',
    descriptionMd: 'Демонстрационный список — все лица и номера вымышлены. Его можно править и удалить.',
    tags: [], visibility: 'private', shares: [], columns,
    rows: data.map((values) => ({
      id: newId(),
      cells: Object.fromEntries(values.flatMap((v, i) => (v ? [[columns[i]!.id, v]] : []))),
    })),
    version: 1, updatedAt: now(),
  };
}
