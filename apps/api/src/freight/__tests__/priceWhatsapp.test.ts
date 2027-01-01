import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());

import { env } from '../../config.js';
import { prisma } from '../../db/index.js';
import type { PrismaMock } from '../../__tests__/mocks.js';
import { laneHistory, laneKey, type PastOffer } from '../priceMemory.js';
import { sendFreightMessage, templateParams } from '../whatsapp.js';

const db = prisma as unknown as PrismaMock;
const past = (over: Partial<PastOffer>): PastOffer => ({
  priceTRY: 170000, priceUnit: 'TOTAL', vatIncluded: false, pickup: 'Körfez, Kocaeli', dropoff: 'Ankara',
  vehicleType: 'tanker', tonnageTon: 25, carrier: 'M', createdAt: new Date('2026-12-01'), ...over,
});
const q = { pickup: 'Gebze', dropoff: 'Polatlı', vehicleType: 'Tanker', tonnageTon: 25 };

describe('fiyat hafızası', () => {
  it('ilçe ve il aynı hatta toplanır', () => {
    expect(laneKey('Gebze')).toBe('kocaeli');
    expect(laneKey('Dilovası / KOCAELİ')).toBe('kocaeli');
    expect(laneKey('ISPARTA')).toBe('ısparta');
    expect(laneKey('Hirschau')).toBe('hirschau');
  });
  it('KDV dahil, hariç ve ton başı fiyatlar aynı tabana çevrilir', () => {
    const h = laneHistory([past({}), past({ priceTRY: 180000, vatIncluded: true }), past({ priceTRY: 6400, priceUnit: 'PER_TON' })], q, 20);
    expect(h).toMatchObject({ count: 3, min: 150000, median: 160000, max: 170000, weak: true });
  });
  it('kıyaslanamayan teklifler dışarıda: başka hat, araç, tonaj, belirsiz KDV', () => {
    const h = laneHistory([
      past({ dropoff: 'Konya' }), past({ pickup: 'Ankara', dropoff: 'Kocaeli' }), past({ vehicleType: 'lowbed' }),
      past({ tonnageTon: 10 }), past({ vatIncluded: null }),
    ], q, 20);
    expect(h.count).toBe(0);
  });
});

const load = {
  id: 'l1', seq: 1, status: 'ASSIGNED', pickup: 'Körfez, Kocaeli', dropoff: 'Ankara', cargoType: 'motorin', tonnageTon: 24.5, loadDate: '2 Ocak',
  customerPriceTRY: 195000, customerPriceUnit: 'TOTAL', customerVatIncluded: false, plate: '41 ABC 123', driverName: 'Veli Can', driverPhone: '05321112233',
} as never;
const contact = { id: 'c1', name: 'Ali', phoneE164: '+905330000009', waOptIn: true, doNotCall: false };

describe('WhatsApp teyidi', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    env.WHATSAPP_TOKEN = 't';
    env.WHATSAPP_PHONE_NUMBER_ID = '123';
  });
  afterEach(() => vi.unstubAllGlobals());

  it('nakliyeciye giden mesajda müşteri fiyatı YOK', () => {
    expect(templateParams('CARRIER_JOB', load, contact)!.join()).not.toContain('195');
    expect(templateParams('QUOTE_ACCEPTED', load, contact)).toContain('195.000 TL + KDV');
  });
  it('izin yoksa gönderilmez', async () => {
    expect(await sendFreightMessage('QUOTE_ACCEPTED', load, { ...contact, waOptIn: false })).toEqual({ status: 'SKIPPED', error: 'WhatsApp izni yok' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('şablon doğru gönderilir ve kaydedilir', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ messages: [{ id: 'wamid' }] }) });
    expect((await sendFreightMessage('VEHICLE_INFO', load, contact)).status).toBe('SENT');
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body).toMatchObject({ to: '905330000009', type: 'template', template: { name: 'arac_bilgisi', language: { code: 'tr' } } });
    expect(body.template.components[0].parameters).toHaveLength(6);
    expect(db.freightMessage.create.mock.calls[0]![0].data).toMatchObject({ status: 'SENT', waMessageId: 'wamid' });
  });
  it('Meta hatası fırlatılmaz, sebebiyle kaydedilir', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: { message: 'template not found' } }) });
    expect(await sendFreightMessage('VEHICLE_INFO', load, contact)).toEqual({ status: 'FAILED', error: 'template not found' });
  });
  it('bilgi eksikse yarım teyit gitmez', async () => {
    expect((await sendFreightMessage('VEHICLE_INFO', { ...(load as object), plate: null } as never, contact)).status).toBe('SKIPPED');
  });
});
