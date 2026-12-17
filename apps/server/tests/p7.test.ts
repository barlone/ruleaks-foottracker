import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { newId, serverMediaRef } from '@ft/shared';
import { initArchiveStore, openStoredMedia } from '../src/archive/store.ts';
import { domainDns, ipTargets, mailHostsUnknown, type DnsResolver } from '../src/email/dns.ts';
import { EmailError } from '../src/email/http.ts';
import { exportDossier } from '../src/export/build.ts';
import { applyPackage, previewPackage } from '../src/export/import.ts';
import { readPackage } from '../src/export/read.ts';
import { CHROME_APP } from '../src/google/knowledge.ts';
import { GoogleError } from '../src/google/net.ts';
import { GoogleSession, oauthForApp } from '../src/google/session.ts';
import type { Deps } from '../src/ports.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { dossiersRouter } = await import('../src/routers/dossiers.ts');
const { registerVkPhotoFiles } = await import('../src/vk-photo-files.ts');

const ctx = { timeoutMs: 1000, signal: new AbortController().signal };
function memory(t: TestContext) {
  const d = { ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null, bot: { getAccess: async () => ({ active: true }) } } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  return d;
}
const user = async (d: Deps, tgId: string) => (await d.users.upsertByTgId({ tgId, username: null, displayName: tgId })).id;

test('27: only an explicit refusal of Google means a revoked master token', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const answer = (...list: [number, string][]) => { globalThis.fetch = (async () => { const [status, body] = list.shift()!; return new Response(body, { status }); }) as typeof fetch; };
  const code = async (run: () => Promise<unknown>) => { try { await run(); return 'ok'; } catch (e) { assert.ok(e instanceof GoogleError, String(e)); return e.code; } };
  const cases: [number, string, string][] = [
    [403, 'Error=BadAuthentication', 'AUTH'], [200, 'Error=NeedsBrowser', 'AUTH'], [401, '', 'AUTH'],
    [503, 'Error=ServiceUnavailable', 'HTTP'], [403, 'Error=ServiceUnavailable', 'HTTP'], [502, '<html>', 'HTTP'], [200, '', 'HTTP'],
    [429, '', 'BLOCKED'], [200, `Auth=x\nExpiry=${Math.floor(Date.now() / 1000) + 3600}`, 'ok'],
  ];
  for (const [status, body, want] of cases) {
    answer([status, body]);
    assert.equal(await code(() => oauthForApp('aas_et/x', CHROME_APP, ctx)), want, `${status} ${body}`);
  }
  const good: [number, string] = [200, `Auth=x\nExpiry=${Math.floor(Date.now() / 1000) + 3600}`];
  for (const [list, want] of [
    [[[503, 'oops']], 'HTTP'], [[[429, '']], 'BLOCKED'], [[[403, 'Error=badauth']], 'AUTH'],
    [[[200, 'uber'], [500, '']], 'HTTP'], [[[200, 'uber'], [200, '']], 'AUTH'],
  ] as [[number, string][], string][]) {
    answer(good, ...list);
    assert.equal(await code(() => new GoogleSession('aas_et/x').sessionCookies(ctx)), want, JSON.stringify(list));
  }
});

const fail = (code: string) => async () => { throw Object.assign(new Error(code), { code }); };
const resolver = (over: Partial<DnsResolver>) => ({
  resolveMx: async () => [{ exchange: 'mx.example.org', priority: 10 }], resolve4: async (h: string) => [h === 'mx.example.org' ? '192.0.2.2' : '192.0.2.1'],
  resolve6: fail('ENODATA'), resolveNs: async () => ['ns.example.org'],
  resolveTxt: async (h: string) => [[h.startsWith('_dmarc') ? 'v=DMARC1; p=none' : 'v=spf1 ~all']], cancel: () => {}, ...over,
}) as unknown as DnsResolver;

test('28: one unanswered DNS record does not sink the others', async () => {
  const get = (over: Partial<DnsResolver>) => domainDns('example.org', ctx, resolver(over));
  const all = await get({});
  assert.deepEqual([all.failed, all.spoofable, all.exists], [[], true, true]);

  const part = await get({ resolve6: fail('ETIMEOUT') as never, resolveTxt: fail('ESERVFAIL') as never });
  assert.deepEqual([part.failed, part.spoofable, part.mx.length, part.a], [['AAAA', 'TXT', 'DMARC'], null, 1, ['192.0.2.1']]);
  assert.equal(mailHostsUnknown(part), false);
  assert.equal((await get({ resolveMx: fail('ENODATA') as never, resolve4: fail('ETIMEOUT') as never })).mx.length, 0);
  assert.equal(mailHostsUnknown(await get({ resolveMx: fail('ETIMEOUT') as never })), true);
  assert.equal(mailHostsUnknown(await get({ resolveMx: fail('ENODATA') as never, resolve4: fail('ETIMEOUT') as never })), true);

  const nx = fail('ENOTFOUND') as never;
  assert.equal((await get({ resolveMx: nx, resolve4: nx, resolve6: nx, resolveNs: nx, resolveTxt: nx })).exists, false);
  const down = fail('ETIMEOUT') as never;
  const dnsError = (e: unknown) => e instanceof EmailError && e.code === 'DNS';
  await assert.rejects(get({ resolveMx: down, resolve4: down, resolve6: down, resolveNs: down, resolveTxt: down }), dnsError);

  assert.deepEqual((await ipTargets('example.org', all, ctx, resolver({}))).map((x) => x.role), ['domain', 'mx']);
  assert.deepEqual((await ipTargets('example.org', all, ctx, resolver({ resolve4: down }))).map((x) => x.role), ['domain']);
  await assert.rejects(ipTargets('example.org', { ...all, a: [], failed: ['A'] }, ctx, resolver({ resolve4: down })), dnsError);
  assert.deepEqual(await ipTargets('example.org', { ...all, a: [], mx: [] }, ctx, resolver({})), []);
});

test('29: only the owner sees whom a dossier is shared with', async (t) => {
  const d = memory(t);
  const [owner, reader] = [await user(d, '7001'), await user(d, '7002')];
  const obj = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  await d.dossiers.setShares(obj.id, [{ userId: reader, role: 'editor', displayName: 'r' }], owner, obj.version, true);
  const api = (id: string) => dossiersRouter.createCaller({ deps: d, user: { id, settings: {} }, sessionId: 's', ip: 'test' } as never);
  assert.equal((await api(owner).get({ id: obj.id })).shares.length, 1);
  const seen = await api(reader).get({ id: obj.id });
  assert.deepEqual([seen.shares, seen.role], [[], 'editor']);
});

test('30: big files are stored before the import transaction and are removed when it fails', async (t) => {
  const d = memory(t);
  const root = await mkdtemp(join(tmpdir(), 'ft-p7-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initArchiveStore(d, root, () => {});
  const [owner, importer] = [await user(d, '7003'), await user(d, '7004')];
  await d.archiveStore.setQuota([importer], 16 * 1024 ** 2, owner);
  const bytes = Buffer.alloc(1024 ** 2 + 1);
  bytes.write('%PDF-1.7');
  const base = { mediaId: newId(), type: 'media' as const, createdAt: new Date().toISOString() };
  const src = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const full = await d.dossiers.addItems(src.id, [
    { ...base, id: newId(), position: 0, url: 'data:image/png;base64,iVBORw0KGgo=' },
    { ...base, id: newId(), position: 1, url: 'data:application/pdf;base64,' + bytes.toString('base64') },
  ], owner);
  const zip = await exportDossier(d, owner, full, { id: src.id, author: '', note: '', password: '', options: { editable: true } });
  const pkg = await readPackage(Buffer.from(zip.data, 'base64'), '');
  const plan = await previewPackage(d, importer, pkg);

  let reservedInside = 0;
  const watch = (broken: boolean): Deps => ({ ...d, atomic: (scope, work) => d.atomic(scope, async (tx) => {
    const reserve = tx.archiveStore.reserve.bind(tx.archiveStore);
    tx.archiveStore.reserve = (...a) => { reservedInside++; return reserve(...a); };
    const r = await work(tx);
    if (broken) throw new Error('rollback');
    return r;
  }) });
  await assert.rejects(applyPackage(watch(true), importer, pkg, plan), /rollback/);
  assert.deepEqual([(await d.archiveStore.usage(importer)).used, await readdir(join(root, importer))], [0, []]);

  const { id } = await applyPackage(watch(false), importer, pkg, plan);
  assert.equal(reservedInside, 0);
  const items = (await d.dossiers.get(id))!.items;
  const ref = items.map((i) => (i.type === 'media' ? serverMediaRef(i.url) : null));
  assert.equal(ref[0], null);
  assert.equal(ref[1]?.dossierId, id);
  const stored = await openStoredMedia(d, id, ref[1]!.fileId);
  assert.deepEqual([stored?.file.itemId, stored?.file.size], [items[1]!.id, bytes.length]);
  await assert.rejects(d.archiveStore.adopt(ref[1]!.fileId, importer, newId(), id), /MEDIA_FILE_GONE/);
});

test('31: VK avatars do not depend on the geo search', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie, { secret: 'x'.repeat(32) });
  registerVkPhotoFiles(app, memory(t));
  assert.equal((await app.inject('/geo/vk-photo/a/b')).statusCode, 401);
});
