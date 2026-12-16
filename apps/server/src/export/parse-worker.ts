import { parentPort } from 'node:worker_threads';
import type { ParseRequest, ParseResponse } from './parse.ts';
import { ImportError, readPackage } from './read.ts';

// Поток разбора файла импорта (запускает parse.ts): один файл — один ответ.

const port = parentPort!;
port.once('message', async ({ bytes, password }: ParseRequest) => {
  try {
    const pkg = await readPackage(bytes, password);
    // Вложения передаются без копирования; каждому — свой буфер (маленькие Buffer делят общий).
    for (const [name, m] of pkg.media) pkg.media.set(name, { mime: m.mime, bytes: new Uint8Array(m.bytes) });
    port.postMessage({ pkg } satisfies ParseResponse, [...pkg.media.values()].map((m) => m.bytes.buffer as ArrayBuffer));
  } catch (e) {
    port.postMessage((e instanceof ImportError
      ? { code: e.code, ...(typeof e.cause === 'string' ? { detail: e.cause } : {}) }
      : { error: e instanceof Error ? e.message : String(e) }) satisfies ParseResponse);
  }
});
