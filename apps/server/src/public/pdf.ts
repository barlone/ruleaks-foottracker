import { TtlCache } from '../ttl-cache.ts';
import { listPdf } from '../pdf/listReport.ts';
import { dossierPdf, investigationPdf } from '../pdf/report.ts';
import type { Deps } from '../ports.ts';
import { linkableFrom, publicDossier, publicInvestigation, publicList, type PublicObject } from './view.ts';

// PDF публичной страницы: то же урезанное содержимое, что видно на ней. Готовый отчёт немного живёт в памяти: по одной
// ссылке его просят многие, а вёрстка занимает единственный на процесс поток. Права к этому моменту уже проверены
// (findPublic), а правка объекта меняет ключ.

type Pdf = { fileName: string; data: string };
const TTL_MS = 2 * 60_000;
const cache = new TtlCache<Pdf>(TTL_MS, 8);
setInterval(() => cache.sweep(), TTL_MS).unref();

const REQ = { id: '', author: '', note: '', password: '', options: { photos: true, related: false, sources: true }, timeZone: 'UTC' };

/** watermark — водяной знак (копия гостя). */
export async function publicPdf(deps: Deps, found: PublicObject, watermark?: string): Promise<Pdf> {
  const { id, version, updatedAt, ownerId } = found.obj;
  const key = `${id}:${version}:${updatedAt}:${watermark ?? ''}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const readable = linkableFrom(ownerId);
  const pdf = found.kind === 'dossier' ? await dossierPdf(deps, null, publicDossier(found.obj), REQ, readable, watermark)
    : found.kind === 'investigation' ? await investigationPdf(deps, null, publicInvestigation(found.obj), REQ, readable, watermark)
    : await listPdf(deps, publicList(found.obj), REQ, watermark);
  cache.set(key, pdf);
  return pdf;
}
