import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());
vi.mock('../../queue/index.js', async () => (await import('../../__tests__/mocks.js')).mockQueueModule());
vi.mock('../queue.js', () => ({ enqueueFreight: vi.fn(async () => undefined), queuedFreightIds: vi.fn(async () => new Set()) }));

import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { issueToken } from '../../auth/token.js';
import { prisma } from '../../db/index.js';
import type { PrismaMock } from '../../__tests__/mocks.js';
import { blockReason, buildContext, offerTotalTRY } from '../context.js';
import { enqueueFreight, queuedFreightIds } from '../queue.js';
import { finalizeFreightCall, openInbound, processFreightCall, reapFreightCalls, recoverLostCalls } from '../service.js';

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
    db.load.findUnique.mockResolvedValueOnce(load);
    await finalize(fin({ scenario: 'CUSTOMER_QUOTE', outcome: 'HUMAN_NEEDED', fields: { counterOfferTRY: 180000 }, quoted: { priceTRY: 195000, priceUnit: 'TOTAL', vatIncluded: false } }));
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
  it('not bırakan arayan panelde "dönüş bekliyor" görünür, kayıtlı kişisi silinmez', async () => {
    db.freightCall.update.mockClear();
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce({ ...row, loadId: null });
    await finalize(fin({ scenario: 'INBOUND', fields: { callerRole: 'OTHER', notes: 'fatura', callbackPhone: '05321112233' } }));
    expect(db.freightCall.update.mock.calls[0]![0].data).toEqual({ phoneE164: '+905321112233', reason: 'Yetkili dönüşü bekliyor' });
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

describe('arama sürerken panelde karar değişirse', () => {
  const quoteRow = { id: 'fc1', scenario: 'CUSTOMER_QUOTE', direction: 'OUTBOUND', contactId: 'm1', loadId: 'l1', attempt: 1 };
  const confirmRow = { ...quoteRow, scenario: 'CARRIER_CONFIRM', contactId: 'A' };
  const quoted = { priceTRY: 195000, priceUnit: 'TOTAL', vatIncluded: false };
  const current = { ...(load as object), status: 'QUOTED', assignedOfferId: 'oB' };
  const vehicle = { plate: '41 ABC 123', driverName: 'Ali', driverPhone: '05320000009' };
  const quoteCall = (body: object) => finalize(fin({ scenario: 'CUSTOMER_QUOTE', ...body }));
  const confirmCall = (body: object) => finalize(fin({ scenario: 'CARRIER_CONFIRM', ...body }));
  const loadWrites = () => [...db.load.updateMany.mock.calls, ...db.load.update.mock.calls].map((c) => c[0].data);

  it('müşteri güncel fiyatı kabul ederse iş onaylanır', async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce(quoteRow);
    db.load.findUnique.mockResolvedValueOnce(current);
    await quoteCall({ quoted });
    expect(loadWrites()).toEqual([{ status: 'ACCEPTED', attention: null }]);
  });
  it.each([
    ['tutar', { ...quoted, priceTRY: 180000 }],
    ['birim', { ...quoted, priceUnit: 'PER_TON' }],
    ['KDV', { ...quoted, vatIncluded: true }],
    ['bilinmeyen fiyat', undefined],
  ])('müşteri eski fiyatı kabul ederse iş onaylanmaz, uyarı çıkar (%s)', async (_ad, old) => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce(quoteRow);
    db.load.findUnique.mockResolvedValueOnce(current);
    await quoteCall({ quoted: old });
    expect(loadWrites()).toEqual([{ attention: expect.stringContaining('kabul etti') }]);
  });
  it('yeni fiyat araması sıradayken açılmayan eski arama tekrar edilmez', async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce(quoteRow);
    db.load.findUnique.mockResolvedValueOnce(current);
    db.freightCall.count.mockResolvedValueOnce(1);
    expect((await quoteCall({ outcome: 'NO_ANSWER', quoted })).json()).toEqual({ applied: true });
    expect(db.freightCall.create).not.toHaveBeenCalled();
  });

  it('işin sahibi nakliyeci teyit ederse araç bilgisi yazılır', async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce({ ...confirmRow, contactId: 'B' });
    db.load.findUnique.mockResolvedValueOnce({ ...current, status: 'ACCEPTED' });
    db.carrierOffer.findUnique.mockResolvedValueOnce({ id: 'oB', contactId: 'B' });
    await confirmCall({ fields: vehicle });
    expect(loadWrites()).toEqual([expect.objectContaining({ status: 'ASSIGNED', plate: '41 ABC 123', attention: null })]);
  });
  it("iş B'ye geçtiyse A'nın plakası yazılmaz, A'yı arama uyarısı çıkar", async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce(confirmRow);
    db.load.findUnique.mockResolvedValueOnce({ ...current, status: 'ACCEPTED' });
    db.carrierOffer.findUnique.mockResolvedValueOnce({ id: 'oB', contactId: 'B' });
    db.freightCall.findMany.mockResolvedValueOnce([{ contact: { name: 'Ahmet' } }]);
    await confirmCall({ fields: vehicle });
    expect(loadWrites()).toEqual([{ attention: expect.stringContaining('Ahmet') }]);
  });
  it("A'nın bekleyen araması, iş B'ye geçtiyse yapılmaz", async () => {
    db.freightCall.findUnique.mockResolvedValueOnce({
      ...confirmRow, status: 'QUEUED', contact: { ...contact, id: 'A' }, load: { ...current, status: 'ACCEPTED' },
    });
    db.carrierOffer.findUnique.mockResolvedValueOnce({ id: 'oB', contactId: 'B' });
    await processFreightCall('fc1', new Date('2026-12-30T09:00:00Z'));
    expect(db.freightCall.update.mock.calls[0]?.[0].data).toEqual({ status: 'SKIPPED', reason: 'İş başka nakliyeciye verildi' });
  });
  it('iş başka nakliyeciye verilince öncekinin bekleyen araması iptal edilir', async () => {
    db.load.findUniqueOrThrow.mockResolvedValueOnce({ ...current, status: 'ACCEPTED' });
    db.carrierOffer.findFirst.mockResolvedValueOnce({ id: 'oB', contactId: 'B' });
    db.freightContact.findUniqueOrThrow.mockResolvedValueOnce({ ...contact, id: 'B' });
    db.load.findUnique.mockResolvedValueOnce({ ...current, status: 'ACCEPTED' });
    db.carrierOffer.findUnique.mockResolvedValueOnce({ id: 'oB', contactId: 'B' });
    db.freightCall.create.mockResolvedValueOnce({ id: 'fc2' });
    const r = await app.inject({ method: 'POST', url: '/api/freight/loads/l1/confirm-carrier', headers: PANEL, payload: { offerId: 'oB' } });
    expect(r.statusCode).toBe(200);
    expect(db.freightCall.updateMany).toHaveBeenCalledWith({
      where: { loadId: 'l1', scenario: 'CARRIER_CONFIRM', status: { in: ['QUEUED', 'SCHEDULED'] }, contactId: { not: 'B' } },
      data: expect.objectContaining({ status: 'CANCELLED' }),
    });
  });
  it('aynı arama zaten sıradaysa ikincisi açılmaz', async () => {
    db.freightCall.create.mockClear();
    vi.mocked(enqueueFreight).mockClear();
    db.load.findUniqueOrThrow.mockResolvedValueOnce({ ...current, status: 'ASSIGNED', assignedOfferId: 'oB' });
    db.carrierOffer.findUniqueOrThrow.mockResolvedValueOnce({ id: 'oB', contactId: 'B' });
    db.freightContact.findUniqueOrThrow.mockResolvedValueOnce({ ...contact, id: 'B' });
    db.load.findUnique.mockResolvedValueOnce({ ...current, status: 'ASSIGNED', assignedOfferId: 'oB' });
    db.carrierOffer.findUnique.mockResolvedValueOnce({ id: 'oB', contactId: 'B' });
    db.freightCall.findFirst.mockResolvedValueOnce({ id: 'fc1', status: 'RUNNING', scheduledFor: null });
    const r = await app.inject({ method: 'POST', url: '/api/freight/loads/l1/track', headers: PANEL });
    expect(r.json().call).toMatchObject({ id: 'fc1', status: 'RUNNING' });
    expect(db.freightCall.create).not.toHaveBeenCalled();
    expect(enqueueFreight).not.toHaveBeenCalled();
  });
});

describe('nakliyeciye aynı işi tekrar sorma', () => {
  const ask = async (status: string, activeCalls = 0) => {
    // Erken dönen dallar tek seferlik yanıtları tüketmez; her denemeden önce temizle.
    for (const m of [db.load.findUnique, db.load.findUniqueOrThrow, db.carrierOffer.findUnique, db.freightContact.findUniqueOrThrow, db.freightCall.create]) m.mockReset();
    const offer = { id: 'o1', contactId: 'c1', status, updatedAt: new Date(0) };
    db.load.findUniqueOrThrow.mockResolvedValue(load);
    db.load.findUnique.mockResolvedValue(load);
    db.freightContact.findMany.mockResolvedValueOnce([contact]);
    db.freightContact.findUniqueOrThrow.mockResolvedValue(contact);
    db.carrierOffer.createMany.mockResolvedValueOnce({ count: 0 }); // daha önce sorulmuş
    db.carrierOffer.findUnique.mockResolvedValue(offer);
    db.freightCall.count.mockResolvedValueOnce(activeCalls);
    db.freightCall.create.mockResolvedValue({ id: 'fc2' });
    const r = await app.inject({ method: 'POST', url: '/api/freight/loads/l1/ask-carriers', headers: PANEL, payload: { contactIds: ['c1'] } });
    return r.json().called as number;
  };

  it('açmayan veya araması yapılamayan nakliyeciye yeniden sorulur', async () => {
    expect(await ask('NO_ANSWER')).toBe(1);
    expect(await ask('ASKED')).toBe(1);
  });
  it('araması bekleyen, fiyat veren veya reddeden nakliyeci yeniden aranmaz', async () => {
    expect(await ask('NO_ANSWER', 1)).toBe(0);
    expect(await ask('OFFERED')).toBe(0);
    expect(await ask('DECLINED')).toBe(0);
  });
  it('ikinci arama açılmazsa daha önce alınan fiyat silinmez', async () => {
    db.freightCall.findUniqueOrThrow.mockResolvedValueOnce({
      id: 'fc1', scenario: 'CARRIER_OFFER', direction: 'OUTBOUND', contactId: 'c1', loadId: 'l1', attempt: 9,
    });
    await finalize(fin({ outcome: 'NO_ANSWER' }));
    expect(db.carrierOffer.updateMany.mock.calls[0]![0].where.status).toEqual({ notIn: ['OFFERED', 'DECLINED'] });
  });
});

describe('iş sessizce beklemesin', () => {
  const row = { id: 'fc1', scenario: 'CUSTOMER_QUOTE', direction: 'OUTBOUND', contactId: 'm1', loadId: 'l1', attempt: 1 };
  const quoted = { priceTRY: 195000, priceUnit: 'TOTAL' as const, vatIncluded: false };
  const body = (over: object) =>
    ({ scenario: 'CUSTOMER_QUOTE', outcome: 'NO_ANSWER', durationSec: 0, costTRY: 0, fields: {}, transcript: [], quoted, ...over }) as never;
  const now = new Date('2026-12-30T09:00:00Z'); // Çarşamba 12:00 TR
  const arrange = (over: object = {}) => {
    for (const m of [db.load.findUnique, db.freightCall.findUniqueOrThrow, db.freightContact.findUniqueOrThrow, db.freightCall.create, db.carrierOffer.findUnique]) m.mockReset();
    db.freightCall.findUniqueOrThrow.mockResolvedValue({ ...row, ...over });
    db.load.findUnique.mockResolvedValue({ ...(load as object), status: 'QUOTED' });
    db.freightContact.findUniqueOrThrow.mockResolvedValue({ ...contact, id: 'm1' });
    db.freightCall.create.mockResolvedValue({ id: 'fc2' });
  };

  it('açılmayan arama önce tekrar edilir, hak bitince panelde uyarı çıkar', async () => {
    arrange();
    await finalizeFreightCall('fc1', body({}), now);
    expect(db.freightCall.create.mock.calls[0]![0].data).toMatchObject({ attempt: 2, scheduledFor: new Date('2026-12-30T10:00:00Z') });
    expect(db.load.updateMany).not.toHaveBeenCalled();
    arrange({ attempt: 2 });
    await finalizeFreightCall('fc1', body({}), now);
    expect(db.freightCall.create).not.toHaveBeenCalled();
    expect(db.load.updateMany.mock.calls[0]![0].data.attention).toContain('ulaşılamadı');
  });
  it('"yarın 11\'de arayın" → robot o saatte arar, uyarı çıkmaz', async () => {
    arrange();
    await finalizeFreightCall('fc1', body({ outcome: 'CALLBACK', fields: { callbackAt: "yarın 11'de" } }), now);
    expect(db.freightCall.create.mock.calls[0]![0].data).toMatchObject({ status: 'SCHEDULED', scheduledFor: new Date('2026-12-31T08:00:00Z') });
    expect(JSON.stringify(db.load.update.mock.calls)).not.toContain('attention');
  });
  it('ne zaman aranacağı belirsizse veya çok ertelediyse iş yetkiliye kalır', async () => {
    for (const [attempt, callbackAt] of [[1, 'müsait olunca'], [4, 'yarın']] as const) {
      db.load.update.mockClear();
      arrange({ attempt });
      await finalizeFreightCall('fc1', body({ outcome: 'CALLBACK', fields: { callbackAt } }), now);
      expect(db.freightCall.create).not.toHaveBeenCalled();
      expect(db.load.update.mock.calls[0]![0].data.attention).toBe(`Geri aranmak istiyor: ${callbackAt}`);
    }
  });
  it('sonucu gelmeyen arama düşürülür ve uyarı çıkar', async () => {
    db.freightCall.findMany.mockResolvedValueOnce([{ id: 'fc1', scenario: 'CARRIER_CONFIRM', loadId: 'l1' }]);
    expect(await reapFreightCalls(600_000, now)).toBe(1);
    expect(db.load.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: 'l1', status: { in: ['ACCEPTED'] } } });
  });
  it('kuyruktan düşen arama geri konur; kuyruktakine dokunulmaz; bayatı aranmaz', async () => {
    const at = (h: number) => new Date(now.getTime() + h * 3_600_000);
    const c = (id: string, h: number) => ({ id, scenario: 'CUSTOMER_QUOTE', loadId: 'l1', scheduledFor: at(h), createdAt: at(-50) });
    db.freightCall.findMany.mockResolvedValueOnce([c('kayip', 2), c('kuyrukta', 2), c('bayat', -30)]);
    vi.mocked(queuedFreightIds).mockResolvedValueOnce(new Set(['kuyrukta']));
    expect(await recoverLostCalls(now)).toBe(1);
    expect(vi.mocked(enqueueFreight).mock.calls).toEqual([['kayip', 2 * 3_600_000]]);
    expect(db.freightCall.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: 'bayat' }, data: { status: 'SKIPPED' } });
  });
});

describe('cevapsız aramamıza geri dönen kişi', () => {
  const arrange = (last: object | null) => {
    db.load.findUnique.mockReset();
    db.carrierOffer.findUnique.mockReset();
    db.carrierOffer.findUnique.mockResolvedValue({ id: 'o1', contactId: 'c1', status: 'NO_ANSWER' });
    db.freightContact.findUnique.mockResolvedValueOnce(contact);
    db.freightCall.findFirst.mockResolvedValueOnce(last);
  };
  const missed = { scenario: 'CARRIER_OFFER', outcome: 'NO_ANSWER', load };

  it('aynı işten devam edilir, bekleyen tekrar araması iptal olur', async () => {
    arrange(missed);
    const ctx = await openInbound('in_1', '+905320000001');
    expect(ctx).toMatchObject({ scenario: 'CARRIER_OFFER', returnCall: true, load: { pickup: 'Körfez' } });
    expect(JSON.stringify(ctx)).not.toContain('195000');
    expect(db.freightCall.upsert.mock.calls[0]![0].create).toMatchObject({ scenario: 'CARRIER_OFFER', direction: 'INBOUND', loadId: 'l1' });
    expect(db.freightCall.updateMany.mock.calls[0]![0].data.status).toBe('CANCELLED');
  });
  it('iş kapandıysa veya son görüşme tamamlandıysa normal karşılanır', async () => {
    for (const last of [null, { ...missed, outcome: 'COMPLETED' }, { ...missed, load: { ...(load as object), status: 'CANCELLED' } }]) {
      arrange(last);
      expect(await openInbound('in_1', '+905320000001')).toMatchObject({ scenario: 'INBOUND', contactName: 'Mehmet Kaya' });
    }
  });
  it('adı bilinmeyen kişiye "İsim alınamadı" diye hitap edilmez', () => {
    expect(buildContext('x', 'CARRIER_OFFER', { ...contact, name: 'İsim alınamadı' }, load).contactName).toBeNull();
  });
});
