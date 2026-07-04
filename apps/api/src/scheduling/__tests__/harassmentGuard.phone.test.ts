// =============================================================================
// harassmentGuard.phone.test.ts — taciz limiti TELEFON kimliğinde
// =============================================================================
// Limit matematiği harassmentMath.test.ts'te (saf). Burada DB sorgularının
// telefon kimliği üzerinden kurulduğu test edilir: sayım aynı numarayı taşıyan
// TÜM kayıtların aramalarını kapsar; opt-out numaranın herhangi bir kaydından
// gelir; advisory lock anahtarı telefondur.

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());
vi.mock('../../queue/index.js', async () => (await import('../../__tests__/mocks.js')).mockQueueModule());

import { canCallDebtor, claimCallSlot } from '../harassmentGuard.js';
import { prisma } from '../../db/index.js';
import type { PrismaMock } from '../../__tests__/mocks.js';

const db = prisma as unknown as PrismaMock;
const NOW = new Date('2026-07-07T07:00:00.000Z'); // Salı 10:00 İstanbul
const PHONE = '+905551112233';

beforeEach(() => {
  vi.clearAllMocks();
  db.debtor.findUnique.mockResolvedValue({ doNotCall: false, phoneE164: PHONE });
  db.debtor.count.mockResolvedValue(0);
  db.call.count.mockResolvedValue(0);
});

describe('canCallDebtor — telefon kimliği', () => {
  it('arama sayımı debtorId ile değil, telefonu paylaşan TÜM kayıtlarla yapılır', async () => {
    const result = await canCallDebtor('d1', 'Europe/Istanbul', NOW);

    expect(result.allowed).toBe(true);
    // Üç sayım da (gün/hafta/toplam) telefon üzerinden kurulmalı.
    expect(db.call.count).toHaveBeenCalledTimes(3);
    for (const call of db.call.count.mock.calls) {
      const where = (call[0] as { where: { debtor?: { phoneE164?: string }; debtorId?: string } }).where;
      expect(where.debtor).toEqual({ phoneE164: PHONE });
      expect(where.debtorId).toBeUndefined();
    }
  });

  it('aynı telefonun BAŞKA kaydı doNotCall ise bu kayıt da aranamaz', async () => {
    db.debtor.count.mockResolvedValue(1); // opt-out kardeş kayıt var

    const result = await canCallDebtor('d1', 'Europe/Istanbul', NOW);

    expect(result).toEqual({ allowed: false, reason: 'do_not_call' });
    expect(db.debtor.count).toHaveBeenCalledWith({
      where: { phoneE164: PHONE, doNotCall: true },
    });
    expect(db.call.count).not.toHaveBeenCalled();
  });

  it('günlük limit dolunca yarın için nextEligibleAt döner', async () => {
    db.call.count.mockResolvedValue(1); // varsayılan günlük limit 1

    const result = await canCallDebtor('d1', 'Europe/Istanbul', NOW);

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('daily');
    // Çarşamba 00:00 İstanbul = Salı 21:00 UTC.
    expect(result.nextEligibleAt).toEqual(new Date('2026-07-07T21:00:00.000Z'));
  });

  it('borçlu yoksa güvenli tarafta kalır: do_not_call', async () => {
    db.debtor.findUnique.mockResolvedValue(null);
    const result = await canCallDebtor('yok', 'Europe/Istanbul', NOW);
    expect(result).toEqual({ allowed: false, reason: 'do_not_call' });
  });
});

describe('claimCallSlot — atomik slot kapma', () => {
  it('advisory lock anahtarı TELEFON: aynı numaranın job\'ları serileşir', async () => {
    const result = await claimCallSlot('k1', 'd1', 'Europe/Istanbul', 1, NOW);

    expect(result).toEqual({ claimed: true });
    // Tagged template: değerler ikinci argümandan itibaren gelir.
    const [, lockKey] = db.$queryRaw.mock.calls[0] as unknown[];
    expect(lockKey).toBe(PHONE);
    expect(db.call.update).toHaveBeenCalledWith({
      where: { id: 'k1' },
      data: { status: 'RUNNING', startedAt: NOW, attempt: 1 },
    });
  });

  it('limit doluysa claim edilmez, Call RUNNING\'e çevrilmez', async () => {
    db.call.count.mockResolvedValue(1); // günlük limit dolu

    const result = await claimCallSlot('k1', 'd1', 'Europe/Istanbul', 1, NOW);

    expect(result).toEqual({ claimed: false, reason: 'daily' });
    expect(db.call.update).not.toHaveBeenCalled();
  });
});
