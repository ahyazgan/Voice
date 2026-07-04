// =============================================================================
// scheduler.test.ts — scheduleCall kapı zinciri (taciz → pencere → kuyruk)
// =============================================================================
// Sabit `now` enjekte edilir (2026-07-07 Salı). Varsayılan pencere: 08:00-19:00,
// Pzt-Cmt, Europe/Istanbul (UTC+3 yaz/kış farkı yok).

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());
vi.mock('../../queue/index.js', async () => (await import('../../__tests__/mocks.js')).mockQueueModule());

import { scheduleCall } from '../scheduler.js';
import { prisma } from '../../db/index.js';
import { enqueueCall } from '../../queue/index.js';
import type { PrismaMock } from '../../__tests__/mocks.js';

const db = prisma as unknown as PrismaMock;

const args = {
  campaignId: 'camp1',
  callId: 'k1',
  debtorId: 'd1',
  timezone: 'Europe/Istanbul',
  attempt: 1,
};

// Salı 10:00 İstanbul (pencere içi) ve Salı 21:00 İstanbul (pencere dışı).
const TUE_10_IST = new Date('2026-07-07T07:00:00.000Z');
const TUE_21_IST = new Date('2026-07-07T18:00:00.000Z');
// Çarşamba 08:00 İstanbul = sonraki pencere başlangıcı.
const WED_08_IST = new Date('2026-07-08T05:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  db.debtor.findUnique.mockResolvedValue({ doNotCall: false, phoneE164: '+905551112233' });
  db.debtor.count.mockResolvedValue(0);
  db.call.count.mockResolvedValue(0);
});

describe('scheduleCall', () => {
  it('pencere içi + limitler boş → anında kuyruğa (QUEUED, delay yok)', async () => {
    const result = await scheduleCall(args, TUE_10_IST);

    expect(result.immediate).toBe(true);
    expect(result.delayMs).toBe(0);
    expect(enqueueCall).toHaveBeenCalledWith(
      { campaignId: 'camp1', callId: 'k1', debtorId: 'd1', attempt: 1 },
      undefined,
    );
    expect(db.call.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'k1' }, data: expect.objectContaining({ status: 'QUEUED' }) }),
    );
  });

  it('pencere dışı → bir sonraki pencere başına delayed job (SCHEDULED)', async () => {
    const result = await scheduleCall(args, TUE_21_IST);

    expect(result.immediate).toBe(false);
    expect(result.scheduledFor).toEqual(WED_08_IST);
    expect(result.delayMs).toBe(WED_08_IST.getTime() - TUE_21_IST.getTime());
    expect(enqueueCall).toHaveBeenCalledWith(expect.anything(), { delay: result.delayMs });
    expect(db.call.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SCHEDULED', scheduledFor: WED_08_IST }) }),
    );
  });

  it('doNotCall → SKIPPED, kuyruğa hiç girmez (kalıcı engel)', async () => {
    db.debtor.findUnique.mockResolvedValue({ doNotCall: true, phoneE164: '+905551112233' });

    const result = await scheduleCall(args, TUE_10_IST);

    expect(result.skipped).toBe(true);
    expect(result.skipReason).toBe('do_not_call');
    expect(enqueueCall).not.toHaveBeenCalled();
    expect(db.call.update).toHaveBeenCalledWith({ where: { id: 'k1' }, data: { status: 'SKIPPED' } });
  });

  it('günlük taciz limiti dolu → yarınki pencere başına ertelenir (düşürülmez)', async () => {
    // Sayımlar (bugün, bu hafta, toplam) = 1: günlük limit (varsayılan 1) dolu.
    db.call.count.mockResolvedValue(1);

    const result = await scheduleCall(args, TUE_10_IST);

    expect(result.skipped).toBeUndefined();
    expect(result.immediate).toBe(false);
    // nextEligibleAt = Çarşamba 00:00 İstanbul → pencere onu 08:00'e iter.
    expect(result.scheduledFor).toEqual(WED_08_IST);
    expect(enqueueCall).toHaveBeenCalledWith(expect.anything(), { delay: result.delayMs });
  });

  it('notBefore (callback/takip) pencere ile AND\'lenir: geç olan kazanır', async () => {
    // Müşteri "Perşembe 14:00'te ara" dedi (pencere içi bir an) → aynen korunur.
    const thu14 = new Date('2026-07-09T11:00:00.000Z');
    const result = await scheduleCall({ ...args, notBefore: thu14 }, TUE_10_IST);

    expect(result.scheduledFor).toEqual(thu14);
    expect(result.immediate).toBe(false);
  });
});
