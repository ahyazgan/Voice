// =============================================================================
// retryRunner.test.ts — outcome-bazlı takip/tekrarın DB+queue uygulaması
// =============================================================================
// Karar mantığı retryPolicy.test.ts'te (saf). Burada DB yan etkileri test
// edilir: parentCallId zinciri, P2002 idempotency, doNotCall işaretleme,
// kampanya durumu kapısı.

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());
vi.mock('../../queue/index.js', async () => (await import('../../__tests__/mocks.js')).mockQueueModule());
vi.mock('../scheduler.js', () => ({
  scheduleCall: vi.fn(async () => ({ scheduledFor: new Date(0), delayMs: 0, immediate: true })),
}));

import { Prisma } from '@prisma/client';
import { runRetryForFinalizedCall } from '../retryRunner.js';
import { prisma } from '../../db/index.js';
import { scheduleCall } from '../scheduler.js';
import type { PrismaMock } from '../../__tests__/mocks.js';

const db = prisma as unknown as PrismaMock;
const NOW = new Date('2026-07-07T07:00:00.000Z');

const baseCall = {
  campaignId: 'camp1',
  debtorId: 'd1',
  debtor: { timezone: 'Europe/Istanbul' },
  campaign: { status: 'ACTIVE' },
};

beforeEach(() => {
  vi.clearAllMocks();
  db.call.findUnique.mockResolvedValue(baseCall);
});

describe('runRetryForFinalizedCall', () => {
  it('NO_ANSWER (limit dolmadı) → parentCallId zincirli takip + 4 saat notBefore', async () => {
    db.call.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1); // attemptsSoFar, sameOutcome
    db.call.create.mockResolvedValue({ id: 'f1' });

    const result = await runRetryForFinalizedCall('c1', 'NO_ANSWER', null, NOW);

    expect(result).toEqual({ scheduled: true, reason: 'no_answer_retry' });
    expect(db.call.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ campaignId: 'camp1', debtorId: 'd1', parentCallId: 'c1' }),
      }),
    );
    expect(scheduleCall).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'f1',
        notBefore: new Date(NOW.getTime() + 4 * 3_600_000), // RETRY_NO_ANSWER_DELAY_HOURS=4
      }),
      NOW,
    );
  });

  it('NO_ANSWER (deneme limiti dolu) → takip planlanmaz', async () => {
    db.call.count.mockResolvedValueOnce(3).mockResolvedValueOnce(3); // MAX_NO_ANSWER_ATTEMPTS=3
    const result = await runRetryForFinalizedCall('c1', 'NO_ANSWER', null, NOW);
    expect(result).toEqual({ scheduled: false, reason: 'no_answer_attempts_exhausted' });
    expect(db.call.create).not.toHaveBeenCalled();
  });

  it('çift finalize yarışı: parentCallId unique ihlali (P2002) → idempotent followup_exists', async () => {
    db.call.count.mockResolvedValue(1);
    db.call.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.18.0',
      }),
    );

    const result = await runRetryForFinalizedCall('c1', 'NO_ANSWER', null, NOW);

    expect(result).toEqual({ scheduled: false, reason: 'followup_exists' });
    expect(scheduleCall).not.toHaveBeenCalled();
  });

  it('WRONG_NUMBER → borçlu kalıcı opt-out (doNotCall), takip yok', async () => {
    const result = await runRetryForFinalizedCall('c1', 'WRONG_NUMBER', null, NOW);

    expect(result).toEqual({ scheduled: false, reason: 'wrong_number_opt_out' });
    expect(db.debtor.update).toHaveBeenCalledWith({
      where: { id: 'd1' },
      data: { doNotCall: true },
    });
    expect(db.call.create).not.toHaveBeenCalled();
  });

  it('PROMISE_TO_PAY → söz tarihinden offset gün sonra teyit araması', async () => {
    db.call.count.mockResolvedValue(1);
    db.call.create.mockResolvedValue({ id: 'f2' });
    const promised = new Date('2026-07-10T00:00:00.000Z');

    const result = await runRetryForFinalizedCall('c1', 'PROMISE_TO_PAY', promised, NOW);

    expect(result).toEqual({ scheduled: true, reason: 'promise_followup' });
    expect(scheduleCall).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'f2',
        notBefore: new Date(promised.getTime() + 86_400_000), // PROMISE_FOLLOWUP_OFFSET_DAYS=1
      }),
      NOW,
    );
  });

  it('kampanya PAUSED/CANCELLED → takip planlanmaz (duraklatma ile yarışmaz)', async () => {
    db.call.findUnique.mockResolvedValue({ ...baseCall, campaign: { status: 'PAUSED' } });
    const result = await runRetryForFinalizedCall('c1', 'NO_ANSWER', null, NOW);
    expect(result).toEqual({ scheduled: false, reason: 'campaign_not_active' });
    expect(db.call.create).not.toHaveBeenCalled();
  });

  it('arama bulunamazsa null döner (best-effort)', async () => {
    db.call.findUnique.mockResolvedValue(null);
    const result = await runRetryForFinalizedCall('yok', 'NO_ANSWER', null, NOW);
    expect(result).toBeNull();
  });
});
