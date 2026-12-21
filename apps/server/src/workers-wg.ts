import { generateKeyPairSync, randomInt } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorkersWg } from '@ft/config';
import type { Deps, WgPeer } from './ports.ts';

// Воркеры через WireGuard ([workers] transport = wireguard; dsStalkerWorker, docs/wireguard.md):
//
//   воркер ──UDP──► ретранслятор (VDS: DNAT + MASQUERADE) ──► туннель wgr ──► wgw этого сервера (x.y.0.1)
//
// Сайт не знает адресов воркеров (у всех пиров wgw endpoint — ретранслятор), воркеры — адреса сайта. Шифрование —
// из конца в конец: ретранслятор ключей не имеет. Подсеть wgw /16: x.y.0.1 — сайт, x.y.1.0–x.y.254.255 — воркеры,
// x.y.255.1–254 — одноразовые ключи входа приглашений.
//
// Пиры wgw ведёт не Node (прав на сеть у него нет): сайт пишет файл пиров ([workers] wg-peers-file), root-юнит
// dsstalker-wgw-sync (deploy/workers-wireguard) проверяет каждую строку и применяет его через wg syncconf.

/** Пир отозванного воркера держится сутки: воркер получает 401 и останавливается, а не ищет сеть бесконечно. */
export const REVOKED_PEER_MS = 24 * 3600_000;
/** Как часто файл пиров пересобирается сам: истекают приглашения и сутки отозванных. */
const RESYNC_MS = 60_000;
/** MTU туннеля воркера: wgw идёт внутри wgr (WireGuard в WireGuard), ещё 60 байт заголовков. */
export const WORKER_MTU = 1280;
export const INVITE_PREFIX = 'dsw1.';

/** Пара ключей WireGuard (X25519) в base64, как у `wg genkey | wg pubkey`. */
export function wgKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const b64 = (s: string | undefined) => Buffer.from(s!, 'base64url').toString('base64');
  return { privateKey: b64(privateKey.export({ format: 'jwk' }).d), publicKey: b64(publicKey.export({ format: 'jwk' }).x) };
}

/** Открытый ключ WireGuard: 32 байта в base64. */
export const isWgPublicKey = (s: string) => /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(s);

/** Адрес воркера в туннеле — случайный: по нему не видно, сколько воркеров привязано и в каком порядке. */
export const randomWorkerIp = (wg: WorkersWg) => `${wg.prefix}.${randomInt(1, 255)}.${randomInt(0, 256)}`;

/** Адреса ключей входа x.y.255.1–254 в случайном порядке. */
export function entryCandidates(wg: WorkersWg): string[] {
  const all = Array.from({ length: 254 }, (_, i) => `${wg.prefix}.255.${i + 1}`);
  for (let i = all.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [all[i], all[j]] = [all[j]!, all[i]!];
  }
  return all;
}

export const isEntryIp = (wg: WorkersWg, ip: string) => new RegExp(`^${wg.prefix.replace('.', '\\.')}\\.255\\.(\\d{1,3})$`).test(ip);

/** Адрес собеседника без IPv4-mapped префикса (слушатель на IPv4 его и не даёт, но на всякий случай). */
export const peerIp = (remote: string | undefined) => (remote ?? '').replace(/^::ffff:/, '');

/**
 * Приглашение: `dsw1.` + base64url(JSON). Ключи коротки: строку вставляют руками и передают ссылкой.
 *   v — версия формы; n — имя сайта для подтверждения в воркере; r — ретрансляторы host:port; k — открытый ключ wgw;
 *   a — адрес API в туннеле (x.y.0.1:порт); e — закрытый ключ входа; i — его адрес; x — срок, секунды Unix;
 *   s — общий воркер; m — MTU туннеля; c — одноразовый код привязки (v ≥ 2): воркер шлёт его в pair.
 * Код нужен сверх ключа входа: сайт узнаёт приглашение по адресу в туннеле, а ядро связывает адрес с ключом лишь
 * после того, как root-юнит применил файл пиров. Пока прежний ключ ещё стоит на этом адресе, его владелец без кода
 * забрал бы чужое приглашение (в том числе общего воркера).
 */
export interface Invite {
  v: 2;
  n: string;
  r: string[];
  k: string;
  a: string;
  e: string;
  i: string;
  x: number;
  s: boolean;
  m: number;
  c: string;
}

export const encodeInvite = (i: Invite) => INVITE_PREFIX + Buffer.from(JSON.stringify(i)).toString('base64url');

export function decodeInvite(s: string): Invite | null {
  if (!s.startsWith(INVITE_PREFIX)) return null;
  try {
    return JSON.parse(Buffer.from(s.slice(INVITE_PREFIX.length), 'base64url').toString('utf8')) as Invite;
  } catch {
    return null;
  }
}

/** Файл пиров в формате wg syncconf: только [Peer] с ключом и одним адресом /32 — это и проверяет юнит. */
export function renderPeers(peers: WgPeer[]): string {
  const lines = ['# Пиры интерфейса wgw — пишет сайт d.s. Stalker, применяет dsstalker-wgw-sync. Не править руками.'];
  for (const p of [...peers].sort((a, b) => a.ip.localeCompare(b.ip))) lines.push('', '[Peer]', `PublicKey = ${p.publicKey}`, `AllowedIPs = ${p.ip}/32`);
  return `${lines.join('\n')}\n`;
}

/**
 * Пишет файл пиров wgw, когда меняется набор пиров (новое приглашение, привязка, сутки после отзыва). Запись
 * атомарна (временный файл + rename): юнит не прочтёт половину. Вызовы не пересекаются: идущий подхватывает следующий.
 */
export class WgPeersWriter {
  private last: string | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  /** Пиры погашенных приглашений, которым ещё идёт ответ на привязку: адрес → пир и крайний срок. */
  private lingering = new Map<string, WgPeer & { until: number }>();

  constructor(private deps: Deps, private wg: WorkersWg, private log: (m: string) => void) {}

  start() {
    this.timer = setInterval(() => void this.sync().catch((e: Error) => this.log(`wgw: файл пиров не записан: ${e.message}`)), RESYNC_MS);
    this.timer.unref();
    return this.sync();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Приглашение погашено, но ответ на привязку ещё идёт по туннелю его ключа входа: пир остаётся в файле, пока
   * вызвавший не отпустит его (или maxMs — если ответ так и не ушёл). Без этого любая запись файла между гашением и
   * доставкой ответа (минутный обход, чужое приглашение) убирала пир, и воркер оставался привязанным без секрета.
   */
  linger(peer: WgPeer, maxMs: number): () => void {
    const held = { ...peer, until: Date.now() + maxMs };
    this.lingering.set(peer.ip, held);
    return () => {
      if (this.lingering.get(peer.ip) === held) this.lingering.delete(peer.ip);
    };
  }

  /** Собрать пиры из базы и записать файл, если он изменился. Ошибку получает вызвавший. */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.write();
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async write() {
    const entries = await this.deps.pairings.entries();
    const now = Date.now();
    for (const [ip, p] of this.lingering) if (p.until <= now) this.lingering.delete(ip);
    // Адрес уже отдан новому приглашению — действует оно, а не уходящий пир.
    const taken = new Set(entries.map((e) => e.ip));
    const leaving = [...this.lingering.values()].filter((p) => !taken.has(p.ip)).map(({ publicKey, ip }) => ({ publicKey, ip }));
    const peers = [...await this.deps.workers.wgPeers(REVOKED_PEER_MS), ...entries, ...leaving];
    const text = renderPeers(peers);
    const file = this.wg.peersFile;
    // Тот же набор — не переписывать; но удалённый кем-то файл восстановить.
    if (text === this.last && (!file || (await stat(file).then(() => true, () => false)))) return;
    if (!file) {
      if (this.last === null) this.log('wgw: [workers] wg-peers-file не задан — пиры никуда не пишутся');
      this.last = text;
      return;
    }
    if (this.last === null && (await readFile(file, 'utf8').catch(() => null)) === text) {
      this.last = text;
      return;
    }
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    // 0644: файл читает root-юнит; ключи в нём открытые.
    await writeFile(tmp, text, { mode: 0o644 });
    await rename(tmp, file);
    this.last = text;
    this.log(`wgw: файл пиров обновлён — пиров ${peers.length}`);
  }
}

/** Писатель пиров процесса: задаётся при старте слушателя воркеров (transport = wireguard). */
let writer: WgPeersWriter | null = null;
export const setPeersWriter = (w: WgPeersWriter | null) => (writer = w);
/** Набор пиров изменился — переписать файл сейчас (не дожидаясь минутного обхода). */
export const peersChanged = () => writer?.sync() ?? Promise.resolve();
