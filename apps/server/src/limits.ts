import { TRPCError } from '@trpc/server';

export const MAX_BATCH = 16;

/** Резерв до первого await. Перегрузка не создаёт очередь из документов в памяти. */
export class Slots {
  private used = 0;
  private owners = new Map<string, number>();

  constructor(private total: number, private perOwner: number) {}

  async run<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const count = this.owners.get(owner) ?? 0;
    if (this.used >= this.total || count >= this.perOwner) {
      throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'SERVER_BUSY' });
    }
    this.owners.set(owner, count + 1);
    this.used++;
    try {
      return await work();
    } finally {
      this.used--;
      const left = this.owners.get(owner)! - 1;
      if (left) this.owners.set(owner, left);
      else this.owners.delete(owner);
    }
  }
}

export class DocumentBudget {
  constructor(private left = 64 * 1024 * 1024) {}

  take(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.left) {
      throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'FILE_TOO_LARGE' });
    }
    this.left -= bytes;
  }

  include(value: unknown) {
    this.take(Buffer.byteLength(JSON.stringify(value)));
  }
}
