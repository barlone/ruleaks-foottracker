import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// Параметры задаёт версия формата. Строка из ini не управляет расходом памяти.
const prefix = 'scrypt:v1:131072:8:1:';
export const validPasswordHash = (hash: string) =>
  hash.startsWith(prefix) && /^[0-9a-f]{32}:[0-9a-f]{64}$/.test(hash.slice(prefix.length));

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, Buffer.from(salt, 'hex'), 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 ** 2 },
      (err, key) => err ? reject(err) : resolve(key));
  });
}

export async function hashPassword(password: string) {
  if (!password || password.length > 1024) throw new Error('Длина пароля от 1 до 1024 символов');
  const salt = randomBytes(16).toString('hex');
  return prefix + salt + ':' + (await derive(password, salt)).toString('hex');
}

export async function verifyPassword(password: string, hash: string) {
  if (!validPasswordHash(hash)) return false;
  const [salt, expected] = hash.slice(prefix.length).split(':');
  return timingSafeEqual(await derive(password, salt!), Buffer.from(expected!, 'hex'));
}
