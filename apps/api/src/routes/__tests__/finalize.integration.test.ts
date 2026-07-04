// =============================================================================
// finalize.integration.test.ts — finalize transaction + idempotency (inject)
// =============================================================================
// Katman 0/4'ün en kritik yolu: sonuç TEK KEZ yazılır, takip TEK KEZ tetiklenir,
// transaction hatasında 500 döner (voice-service tekrar dener).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());
vi.mock('../../queue/index.js', async () => (await import('../../__tests__/mocks.js')).mockQueueModule());
vi.mock('../../scheduling/retryRunner.js', () => ({
  runRetryForFinalizedCall: vi.fn(async () => ({ scheduled: false, reason: 'test' })),
}));

import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../db/index.js';
import { runRetryForFinalizedCall } from '../../scheduling/retryRunner.js';
import type { PrismaMock } from '../../__tests__/mocks.js';

const db = prisma as unknown as PrismaMock;
const INTERNAL = { 'x-internal-secret': process.env.INTERNAL_API_SECRET! };

const payload = {
  outcome: 'PROMISE_TO_PAY',
  promisedAmount: 50000,
  promisedDate: '2026-07-10T00:00:00.000Z',
  durationSec: 62.4,
  bargeIns: 1,
  cost: {
    telephonySec: 62,
    sttSec: 60,
    llmTokensIn: 1200,
    llmTokensOut: 400,
    ttsChars: 900,
    totalTRY: 3.456,
  },
  transcript: [
    { speaker: 'agent', text: 'Merhaba', at: '2026-07-04T10:00:00.000Z' },
    { speaker: 'customer', text: 'Öderim', at: '2026-07-04T10:00:05.000Z', latencyMs: 700 },
  ],
};

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /api/calls/:id/finalize (entegrasyon)', () => {
  it('yanlış internal secret → 401, transaction hiç başlamaz', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/calls/c1/finalize',
      headers: { 'x-internal-secret': 'yanlis' },
      payload,
    });
    expect(res.statusCode).toBe(401);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('ilk finalize: koşullu claim + sonuç yazımı + takip tetiklenir', async () => {
    db.call.updateMany.mockResolvedValue({ count: 1 });

    const res = await app.inject({
      method: 'POST',
      url: '/api/calls/c1/finalize',
      headers: INTERNAL,
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    // Claim koşullu: yalnızca COMPLETED olmayan satır çevrilir.
    expect(db.call.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'c1', status: { not: 'COMPLETED' } } }),
    );
    // TRY → kuruş dönüşümü (3.456 TRY = 346 kuruş, yuvarlanır).
    expect(db.callResult.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { callId: 'c1' },
        create: expect.objectContaining({ outcome: 'PROMISE_TO_PAY', costTRY: 346 }),
      }),
    );
    // Transkript idempotent yazılır: önce sil, sonra bulk ekle.
    expect(db.transcriptTurn.deleteMany).toHaveBeenCalledWith({ where: { callId: 'c1' } });
    expect(db.transcriptTurn.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([expect.objectContaining({ speaker: 'customer', latencyMs: 700 })]),
      }),
    );
    // Takip yalnızca İLK finalize'da tetiklenir.
    expect(runRetryForFinalizedCall).toHaveBeenCalledTimes(1);
    expect(runRetryForFinalizedCall).toHaveBeenCalledWith('c1', 'PROMISE_TO_PAY', new Date(payload.promisedDate));
  });

  it('çift finalize: claim edilemez → alreadyFinalized, sonuç YENİDEN yazılmaz, takip tetiklenmez', async () => {
    db.call.updateMany.mockResolvedValue({ count: 0 });
    db.call.findUnique.mockResolvedValue({ id: 'c1' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/calls/c1/finalize',
      headers: INTERNAL,
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, alreadyFinalized: true });
    expect(db.callResult.upsert).not.toHaveBeenCalled();
    expect(db.transcriptTurn.createMany).not.toHaveBeenCalled();
    expect(runRetryForFinalizedCall).not.toHaveBeenCalled();
  });

  it('bilinmeyen arama → 404', async () => {
    db.call.updateMany.mockResolvedValue({ count: 0 });
    db.call.findUnique.mockResolvedValue(null);

    const res = await app.inject({
      method: 'POST',
      url: '/api/calls/yok/finalize',
      headers: INTERNAL,
      payload,
    });
    expect(res.statusCode).toBe(404);
  });

  it('transaction hatası → 500 (voice-service tekrar dener), takip tetiklenmez', async () => {
    db.$transaction.mockRejectedValueOnce(new Error('db down'));

    const res = await app.inject({
      method: 'POST',
      url: '/api/calls/c1/finalize',
      headers: INTERNAL,
      payload,
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'finalize_failed', callId: 'c1' });
    expect(runRetryForFinalizedCall).not.toHaveBeenCalled();
  });

  it('geçersiz gövde (zod) → 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/calls/c1/finalize',
      headers: INTERNAL,
      payload: { outcome: 'OLMAYAN_OUTCOME' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'validation' });
  });
});
