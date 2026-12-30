import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());
vi.mock('../../queue/index.js', async () => (await import('../../__tests__/mocks.js')).mockQueueModule());
vi.mock('../queue.js', () => ({ enqueueFreight: vi.fn(async () => undefined) }));

import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { issueToken } from '../../auth/token.js';
import { prisma } from '../../db/index.js';
import type { PrismaMock } from '../../__tests__/mocks.js';
import { blockReason, buildContext, offerTotalTRY } from '../context.js';
import { enqueueFreight } from '../queue.js';
import { processFreightCall } from '../service.js';

const db = prisma as unknown as PrismaMock;
const INTERNAL = { 'x-internal-secret': process.env.INTERNAL_API_SECRET! };
const PANEL = { authorization: `Bearer ${issueToken('panel', process.env.PANEL_AUTH_SECRET!, 1)}` };
let app: FastifyInstance;
beforeAll(async () => void (app = await buildApp()));
afterAll(async () => app.close());
beforeEach(() => vi.clearAllMocks());

const contact = {
  id: 'c1', name: 'Mehmet Kaya', companyName: null, phoneE164: '+905320000001', doNotCall: false, iysRejected: false,
};
const load = {
  id: 'l1', seq: 7, status: 'SOURCING', cargoType: 'motorin', vehicleType: 'tanker', tonnageTon: 25, pickup: 'Körfez',
  dropoff: 'Ankara', loadDate: 'yarın', notes: 'ADR şart', internalNotes: 'GİZLİ-NOT', customerPriceTRY: 195000,
  customerPriceUnit: 'TOTAL', customerVatIncluded: false, customerId: 'm1',
} as never;
const fin = (over: object) => ({ scenario: 'CARRIER_OFFER', outcome: 'COMPLETED', durationSec: 40, fields: {}, ...over });
const finalize = (body: object, id = 'fc1') =>
  app.inject({ method: 'POST', url: `/api/freight/calls/${id}/finalize`, headers: INTERNAL, payload: body });

describe('robota verilen bilgi (veri minimizasyonu)', () => {
  it('nakliyeci aramasına müşteri fiyatı ve iç not GİRMEZ', () => {
    const json = JSON.stringify(buildContext('x', 'CARRIER_OFFER', contact, load));
    expect(json).not.toContain('195000');
    expect(json).not.toContain('GİZLİ');
    expect(json).toContain('ADR şart');
  });
  it('müşteri teklifinde yalnızca onaylı fiyat vardır', () => {
    expect(buildContext('x', 'CUSTOMER_QUOTE', contact, load).approvedPriceTRY).toBe(195000);
  });
});

describe('arama engelleri', () => {
  it('aranmak istemeyen hiç aranmaz; İYS reddi yalnızca iş teklifini engeller', () => {
    expect(blockReason('LOAD_TRACKING', { doNotCall: true, iysRejected: false }, { status: 'IN_TRANSIT' })).toBeTruthy();
    expect(blockReason('CARRIER_OFFER', { doNotCall: false, iysRejected: true }, { status: 'SOURCING' })).toBeTruthy();
    expect(blockReason('LOAD_TRACKING', { doNotCall: false, iysRejected: true }, { status: 'IN_TRANSIT' })).toBeNull();
  });
  it('iş kapandıysa kuyruktaki arama yapılmaz', async () => {
    db.freightCall.findUnique.mockResolvedValueOnce({
      id: 'fc1', scenario: 'CARRIER_OFFER', status: 'QUEUED', contact, load: { status: 'CANCELLED' },
    });
    await processFreightCall('fc1');
    expect(db.freightCall.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'SKIPPED' }) }));
  });
  it('gece saatinde aramaz, sabaha zamanlar', async () => {
    db.freightCall.findUnique.mockResolvedValueOnce({
      id: 'fc1', scenario: 'CARRIER_OFFER', status: 'QUEUED', contact, load: { status: 'SOURCING' },
    });
    await processFreightCall('fc1', new Date('2026-12-30T20:00:00Z')); // 23:00 TR
    expect(enqueueFreight).toHaveBeenCalledWith('fc1', 9 * 3_600_000); // 08:00 TR
  });
  it('günlük sınır dolduysa arama atlanır', async () => {
    db.freightCall.findUnique.mockResolvedValueOnce({
      id: 'fc1', scenario: 'CARRIER_OFFER', status: 'QUEUED', contact, load: { status: 'SOURCING' },
    });
    db.freightCall.count.mockResolvedValueOnce(0).mockResolvedValueOnce(4);
    await processFreightCall('fc1', new Date('2026-12-30T09:00:00Z'));
    expect(db.freightCall.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'SKIPPED', reason: 'Günlük arama sınırı doldu' } }));
  });
});

describe('sonuç işleme', () => {
  const row = { id: 'fc1', scenario: 'CARRIER_OFFER', direction: 'OUTBOUND', contactId: 'c1', loadId: 'l1', attempt: 1 };

  it('şifresiz finalize → 401', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/freight/calls/x/finalize', payload: fin({}) });
    expect(r.statusCode).toBe(401);
  });
  it('teyitli fiyat verified=true, yarıda kesilen verified=false yazılır', async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValue(row);
    await finalize(fin({ fields: { priceTRY: 170000, priceUnit: 'TOTAL', vatIncluded: false } }));
    expect(db.carrierOffer.updateMany.mock.calls[0]![0].data).toMatchObject({ status: 'OFFERED', priceTRY: 170000, verified: true });
    await finalize(fin({ outcome: 'INCOMPLETE', fields: { priceTRY: 170000 } }));
    expect(db.carrierOffer.updateMany.mock.calls[1]![0].data.verified).toBe(false);
  });
  it('aynı sonuç ikinci kez gelirse hiçbir şey değişmez', async () => {
    db.freightCall.updateMany.mockResolvedValueOnce({ count: 0 });
    db.freightCall.findUnique.mockResolvedValueOnce({ id: 'fc1' });
    expect((await finalize(fin({}))).json()).toEqual({ applied: false });
    expect(db.carrierOffer.updateMany).not.toHaveBeenCalled();
  });
  it('müşteri karşı teklifi → iş kabul edilmiş SAYILMAZ, uyarı çıkar', async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce({ ...row, scenario: 'CUSTOMER_QUOTE' });
    await finalize(fin({ scenario: 'CUSTOMER_QUOTE', outcome: 'HUMAN_NEEDED', fields: { counterOfferTRY: 180000 } }));
    expect(db.load.updateMany).not.toHaveBeenCalled();
    expect(db.load.update.mock.calls[0]![0].data).toMatchObject({ counterOfferTRY: 180000 });
  });
  it('"beni aramayın" → kalıcı olarak listeden çıkar', async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce(row);
    await finalize(fin({ outcome: 'OPT_OUT' }));
    expect(db.freightContact.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { doNotCall: true } });
  });
  it('gizli numaradan gelen talep kaybolmaz, uyarıyla açılır', async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce({ ...row, contactId: null, loadId: null });
    db.load.create.mockResolvedValueOnce({ id: 'l9' });
    await finalize(fin({ scenario: 'INBOUND', fields: { callerRole: 'CUSTOMER', pickup: 'Gebze' } }));
    expect(db.load.create.mock.calls[0]![0].data).toMatchObject({ pickup: 'Gebze', source: 'PHONE', attention: expect.stringContaining('gizli') });
  });
});

describe('panel', () => {
  it('token olmadan yükler görülemez', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/freight/loads' })).statusCode).toBe(401);
  });
  it('müşteri onaylamadan iş nakliyeciye verilemez', async () => {
    db.load.findUniqueOrThrow.mockResolvedValueOnce({ id: 'l1', status: 'QUOTED' });
    const r = await app.inject({ method: 'POST', url: '/api/freight/loads/l1/confirm-carrier', headers: PANEL, payload: { offerId: 'o1' } });
    expect(r.statusCode).toBe(409);
  });
  it('web formu ucu şifre ayarlı değilken kapalıdır', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/freight/leads', payload: {} })).statusCode).toBe(503);
  });
  it('ton başı fiyat toplam tutara çevrilir', () => {
    expect(offerTotalTRY({ priceTRY: 1200, priceUnit: 'PER_TON' }, 25)).toBe(30000);
    expect(offerTotalTRY({ priceTRY: 1200, priceUnit: 'PER_TON' }, null)).toBeNull();
  });
});
