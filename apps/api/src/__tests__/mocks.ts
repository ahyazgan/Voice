// =============================================================================
// mocks.ts — entegrasyon testleri için db + queue modül mock'ları
// =============================================================================
// Kullanım (test dosyasının başında, import'lardan önce hoist edilir):
//   vi.mock('../db/index.js', async () => (await import('./mocks.js')).mockDbModule());
//   vi.mock('../queue/index.js', async () => (await import('./mocks.js')).mockQueueModule());
// Sonra `import { prisma } from '../db/index.js'` mock örneğini verir
// (PrismaMock olarak cast edilir).

import { vi, type Mock } from 'vitest';

// Gevşek imza: testler istediği argüman/yanıt şekliyle mock'layabilsin
// (Prisma'nın gerçek tiplerini burada taklit etmeye değmez).
type AnyFn = Mock<(...args: any[]) => any>;
const fn = (impl?: (...args: any[]) => any): AnyFn => vi.fn(impl) as AnyFn;

export function createPrismaMock() {
  const prisma = {
    debtor: {
      findUnique: fn(),
      findMany: fn(async () => []),
      create: fn(),
      createMany: fn(),
      update: fn(),
      count: fn(async () => 0),
    },
    call: {
      findUnique: fn(),
      findMany: fn(async () => []),
      create: fn(),
      update: fn(),
      updateMany: fn(),
      count: fn(async () => 0),
      groupBy: fn(async () => []),
    },
    callResult: { upsert: fn() },
    transcriptTurn: { deleteMany: fn(), createMany: fn() },
    campaign: {
      findUnique: fn(),
      findMany: fn(async () => []),
      create: fn(),
      update: fn(),
    },
    freightContact: { findUnique: fn(), findUniqueOrThrow: fn(), findMany: fn(async () => []), create: fn(), createMany: fn(), update: fn(), updateMany: fn(async () => ({ count: 1 })), upsert: fn() },
    load: { findUnique: fn(), findUniqueOrThrow: fn(), findMany: fn(async () => []), create: fn(), update: fn(), updateMany: fn(async () => ({ count: 1 })) },
    carrierOffer: { findFirst: fn(), findUnique: fn(), findUniqueOrThrow: fn(), createMany: fn(async () => ({ count: 1 })), updateMany: fn(async () => ({ count: 1 })) },
    freightCall: { findFirst: fn(async () => null), findUnique: fn(), findUniqueOrThrow: fn(), findMany: fn(async () => []), create: fn(), update: fn(), updateMany: fn(async () => ({ count: 1 })), upsert: fn(), count: fn(async () => 0) },
    freightMessage: { create: fn() },
    $executeRaw: fn(async () => 0),
    // $transaction(fn) → fn(mock) : route'lardaki interaktif transaction'lar
    // aynı mock üzerinde koşar; dizi biçimi de desteklenir.
    $transaction: fn(async (arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: unknown) => Promise<unknown>)(prisma)
        : Promise.all(arg as Promise<unknown>[]),
    ),
    $queryRaw: fn(async () => [{ ok: 1 }]),
    $disconnect: fn(async () => undefined),
  };
  return prisma;
}

export type PrismaMock = ReturnType<typeof createPrismaMock>;

export function mockDbModule(): { prisma: PrismaMock } {
  return { prisma: createPrismaMock() };
}

export function mockQueueModule() {
  return {
    CALL_QUEUE: 'calls',
    callQueue: { getJobCounts: vi.fn(async () => ({})) },
    enqueueCall: vi.fn(async () => undefined),
    removeCampaignJobs: vi.fn(async () => 0),
    closeQueue: vi.fn(async () => undefined),
    pingRedis: vi.fn(async () => undefined),
    createCallWorker: vi.fn(),
  };
}
