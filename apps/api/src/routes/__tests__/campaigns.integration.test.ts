// =============================================================================
// campaigns.integration.test.ts — kampanya state geçişleri (fastify inject)
// =============================================================================
// pause/resume/cancel yaşam döngüsü: kuyruk temizliği + Call status geçişleri +
// scheduleCall'un doğru aramalar için çağrılması. Zamanlama mantığının kendisi
// scheduler.test.ts'te; burada route → scheduler sözleşmesi test edilir.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());
vi.mock('../../queue/index.js', async () => (await import('../../__tests__/mocks.js')).mockQueueModule());
vi.mock('../../scheduling/scheduler.js', () => ({
  scheduleCall: vi.fn(async () => ({ scheduledFor: new Date(0), delayMs: 0, immediate: true })),
  isCallableNow: vi.fn(() => true),
  nextOpening: vi.fn(() => new Date(0)),
}));

import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { prisma } from '../../db/index.js';
import { removeCampaignJobs } from '../../queue/index.js';
import { scheduleCall } from '../../scheduling/scheduler.js';
import { issueToken } from '../../auth/token.js';
import type { PrismaMock } from '../../__tests__/mocks.js';

const db = prisma as unknown as PrismaMock;

let app: FastifyInstance;
let auth: Record<string, string>;

beforeAll(async () => {
  app = await buildApp();
  auth = { authorization: `Bearer ${issueToken('operator', process.env.PANEL_AUTH_SECRET!, 1)}` };
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /api/campaigns (entegrasyon)', () => {
  it('kampanya oluşturur ve HER aramayı zamanlayıcıdan geçirir', async () => {
    db.campaign.create.mockResolvedValue({
      id: 'camp1',
      name: 'Temmuz',
      status: 'ACTIVE',
      calls: [
        { id: 'k1', debtorId: 'd1', debtor: { timezone: 'Europe/Istanbul' } },
        { id: 'k2', debtorId: 'd2', debtor: { timezone: 'Europe/Istanbul' } },
      ],
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/campaigns',
      headers: auth,
      payload: { name: 'Temmuz', debtorIds: ['d1', 'd2'] },
    });

    expect(res.statusCode).toBe(201);
    expect(scheduleCall).toHaveBeenCalledTimes(2);
    expect(scheduleCall).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: 'camp1', callId: 'k1', debtorId: 'd1', attempt: 1 }),
    );
  });
});

describe('kampanya state geçişleri (entegrasyon)', () => {
  it('pause: bekleyen job\'lar kuyruktan çekilir, QUEUED/SCHEDULED → CANCELLED, kampanya PAUSED', async () => {
    db.campaign.findUnique.mockResolvedValue({ id: 'camp1', status: 'ACTIVE' });
    db.call.updateMany.mockResolvedValue({ count: 3 });

    const res = await app.inject({ method: 'POST', url: '/api/campaigns/camp1/pause', headers: auth });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, status: 'PAUSED', pausedCalls: 3 });
    expect(removeCampaignJobs).toHaveBeenCalledWith('camp1');
    expect(db.call.updateMany).toHaveBeenCalledWith({
      where: { campaignId: 'camp1', status: { in: ['QUEUED', 'SCHEDULED'] } },
      data: { status: 'CANCELLED' },
    });
    expect(db.campaign.update).toHaveBeenCalledWith({
      where: { id: 'camp1' },
      data: { status: 'PAUSED' },
    });
  });

  it('pause: iptal edilmiş kampanya → 409 (geri dönüşsüz durum korunur)', async () => {
    db.campaign.findUnique.mockResolvedValue({ id: 'camp1', status: 'CANCELLED' });
    const res = await app.inject({ method: 'POST', url: '/api/campaigns/camp1/pause', headers: auth });
    expect(res.statusCode).toBe(409);
    expect(db.campaign.update).not.toHaveBeenCalled();
  });

  it('pause: olmayan kampanya → 404', async () => {
    db.campaign.findUnique.mockResolvedValue(null);
    const res = await app.inject({ method: 'POST', url: '/api/campaigns/yok/pause', headers: auth });
    expect(res.statusCode).toBe(404);
  });

  it('resume: yalnızca PAUSED kampanyada çalışır → 409 aksi halde', async () => {
    db.campaign.findUnique.mockResolvedValue({ id: 'camp1', status: 'ACTIVE' });
    const res = await app.inject({ method: 'POST', url: '/api/campaigns/camp1/resume', headers: auth });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'not_paused' });
  });

  it('resume: duraklatmada iptal edilen aramalar yeniden zamanlanır, kampanya ACTIVE', async () => {
    db.campaign.findUnique.mockResolvedValue({ id: 'camp1', status: 'PAUSED' });
    db.call.findMany.mockResolvedValue([
      { id: 'k1', debtorId: 'd1', debtor: { timezone: 'Europe/Istanbul' } },
    ]);

    const res = await app.inject({ method: 'POST', url: '/api/campaigns/camp1/resume', headers: auth });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, status: 'ACTIVE', resumedCalls: 1 });
    expect(db.campaign.update).toHaveBeenCalledWith({
      where: { id: 'camp1' },
      data: { status: 'ACTIVE' },
    });
    expect(scheduleCall).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: 'camp1', callId: 'k1' }),
    );
  });

  it('cancel: bekleyenler düşürülür, kampanya CANCELLED', async () => {
    db.campaign.findUnique.mockResolvedValue({ id: 'camp1', status: 'ACTIVE' });
    db.call.updateMany.mockResolvedValue({ count: 2 });

    const res = await app.inject({ method: 'POST', url: '/api/campaigns/camp1/cancel', headers: auth });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, status: 'CANCELLED', cancelledCalls: 2 });
    expect(removeCampaignJobs).toHaveBeenCalledWith('camp1');
    expect(db.campaign.update).toHaveBeenCalledWith({
      where: { id: 'camp1' },
      data: { status: 'CANCELLED' },
    });
  });
});
