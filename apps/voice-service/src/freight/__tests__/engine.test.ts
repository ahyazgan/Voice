import { describe, expect, it } from 'vitest';
import type { FreightCallContext } from '@voice/shared';
import { FREIGHT_FIELD_KEYS, FreightScenarioSchema, pickValidFreightFields } from '@voice/shared';
import { FreightTurnHandler } from '../engine.js';
import { ScriptedFreightLLM, buildFreightSchema, type FreightLLMReply } from '../llm.js';
import { moneyMentions, pricesAllowed } from '../priceGuard.js';
import { buildFreightPrompt } from '../prompt.js';
import { SCENARIOS } from '../scenarios.js';

const load = {
  id: 'l1', refNo: 'YK-1001', cargoType: 'motorin', vehicleType: 'tanker', tonnageTon: 25,
  pickup: 'Körfez', dropoff: 'Ankara', loadDate: '31 Aralık',
};
const ctx = (over: Partial<FreightCallContext>): FreightCallContext => ({
  callId: 'c1', scenario: 'CARRIER_OFFER', phoneE164: '+905321112233', contactName: 'Mehmet Kaya', load, ...over,
});
const handler = (c: FreightCallContext, script: (Partial<FreightLLMReply> | Error)[]) => {
  const llm = new ScriptedFreightLLM(script);
  return { llm, h: new FreightTurnHandler(c, llm) };
};

describe('CARRIER_OFFER — nakliyeciye iş sorma', () => {
  it('fiyat tam alınır, geri okunur, onaylanınca tamamlanır', async () => {
    const { h } = handler(ctx({}), [
      { say: 'Bu iş için fiyatınız ne olur?' },
      { say: 'KDV dahil mi?', fields: { priceTRY: 170000, priceUnit: 'TOTAL' } },
      { say: 'tamam', fields: { vatIncluded: false, availableAt: 'yarın sabah' } },
      { say: 'bye', signal: 'COMPLETE' },
    ]);
    expect(h.opening).toContain('yapay zekâ asistanı');
    expect(h.opening.endsWith('Mehmet Kaya ile mi görüşüyorum?')).toBe(true);
    expect(h.opening).not.toContain('Körfez'); // iş, doğru kişi anlaşılmadan söylenmez
    await h.handle('anlat');
    await h.handle('170 bine giderim');
    const rb = await h.handle('artı KDV, araç yarın sabah hazır');
    expect(rb.reply).toContain('toplam 170.000 TL artı KDV');
    expect(rb.shouldHangup).toBe(false);
    const end = await h.handle('doğru');
    expect(end.shouldHangup).toBe(true);
    expect(h.outcome).toBe('COMPLETED');
    expect(h.fields).toMatchObject({ priceTRY: 170000, vatIncluded: false });
  });

  it('eksik bilgiyle erken bitirme engellenir → eksik soru sorulur', async () => {
    const { h } = handler(ctx({}), [{ say: 'Teşekkürler, iyi günler.', signal: 'COMPLETE', fields: { priceTRY: 170000 } }]);
    const d = await h.handle('170 bin');
    expect(d.shouldHangup).toBe(false);
    expect(d.reply).toBe('Bu fiyat toplam mı, yoksa ton başı mı?');
  });

  it('teyitte fiyat değişirse YENİDEN okunur, eski fiyatla kapanmaz', async () => {
    const { h } = handler(ctx({}), [
      { fields: { priceTRY: 117000, priceUnit: 'TOTAL', vatIncluded: false, availableAt: 'yarın' } },
      { signal: 'COMPLETE', fields: { priceTRY: 170000 } },
      { signal: 'COMPLETE' },
    ]);
    await h.handle('170 bin artı KDV yarın');
    const again = await h.handle('hayır 170');
    expect(again.shouldHangup).toBe(false);
    expect(again.reply).toContain('170.000 TL');
    expect((await h.handle('evet')).shouldHangup).toBe(true);
  });

  it('gitmiyorsa NOT_INTERESTED', async () => {
    const { h } = handler(ctx({}), [{ signal: 'NOT_INTERESTED' }]);
    expect((await h.handle('yok ağabey')).shouldHangup).toBe(true);
    expect(h.outcome).toBe('NOT_INTERESTED');
  });

  it('robot kendi rakam uydurursa cümle engellenir', async () => {
    const { h } = handler(ctx({}), [{ say: 'Biz bu işe 150.000 TL veriyoruz.' }]);
    const d = await h.handle('siz kaç veriyorsunuz');
    expect(d.reply).not.toContain('150');
    expect(d.reply).toContain('rakam veremiyorum');
  });
});

describe('INBOUND — gelen arama', () => {
  it('müşteri: talep eksiksiz alınır', async () => {
    const { h } = handler(ctx({ scenario: 'INBOUND', contactName: null, load: null }), [
      { say: 'Nereden nereye?', fields: { callerRole: 'CUSTOMER' } },
      {
        fields: {
          cargoType: 'çimento', tonnageTon: 28, pickup: 'Gebze', dropoff: 'Bursa', loadDate: '2 Ocak', contactName: 'Ali Demir',
        },
      },
      { signal: 'COMPLETE' },
    ]);
    await h.handle('yük taşıtacağım');
    const rb = await h.handle('Gebze Bursa 28 ton çimento 2 Ocak, ben Ali Demir');
    expect(rb.reply).toContain("Gebze'den Bursa'ya");
    expect(rb.reply).toContain('28 ton');
    await h.handle('doğru');
    expect(h.outcome).toBe('COMPLETED');
  });

  it('nakliyeci: rolüne göre farklı bilgiler zorunlu', async () => {
    const { h } = handler(ctx({ scenario: 'INBOUND', contactName: null, load: null }), [{ fields: { callerRole: 'CARRIER' } }]);
    await h.handle('tankerim var iş arıyorum');
    expect(h.missing()).toEqual(['contactName', 'vehicleType', 'regions']);
  });

  it('"yetkiliyle görüşeceğim" → insana devir', async () => {
    const { h } = handler(ctx({ scenario: 'INBOUND', load: null }), [{ signal: 'HUMAN' }]);
    expect((await h.handle('yetkili')).shouldHangup).toBe(true);
    expect(h.outcome).toBe('HUMAN_NEEDED');
  });

  it('NOT_INTERESTED bu senaryoda yok → yok sayılır, arama kapanmaz', async () => {
    const { h } = handler(ctx({ scenario: 'INBOUND', load: null }), [{ say: 'Buyurun?', signal: 'NOT_INTERESTED' }]);
    expect((await h.handle('hmm')).shouldHangup).toBe(false);
  });
});

describe('CUSTOMER_QUOTE — teklif iletme', () => {
  const quote = ctx({
    scenario: 'CUSTOMER_QUOTE', approvedPriceTRY: 195000, approvedPriceUnit: 'TOTAL', approvedVatIncluded: false,
  });

  it('onaylı fiyat olmadan başlatılamaz', () => {
    expect(() => handler(ctx({ scenario: 'CUSTOMER_QUOTE' }), [])).toThrow(/onaylı fiyat/);
  });

  it('açılışta fiyat SÖYLENMEZ; onaylı fiyat söylenebilir, başkası söylenemez', async () => {
    const { h } = handler(quote, [
      { say: 'Teklifimiz 195.000 TL artı KDV. Uygun mu?' },
      { say: 'Sizin için 180.000 TL yapalım.' },
    ]);
    expect(moneyMentions(h.opening)).toEqual([]);
    expect((await h.handle('evet benim')).reply).toContain('195.000 TL');
    expect((await h.handle('biraz indirin')).reply).not.toContain('180');
  });

  it('karşı teklif → pazarlık yapmadan yetkiliye', async () => {
    const { h } = handler(quote, [{ say: 'olur', fields: { counterOfferTRY: 180000 } }]);
    await h.handle('180 olursa tamam');
    expect(h.outcome).toBe('HUMAN_NEEDED');
    expect(h.fields.counterOfferTRY).toBe(180000);
  });

  it('kabul → ikinci kez onay alınır, sonra tamamlanır', async () => {
    const { h } = handler(quote, [{ signal: 'COMPLETE', fields: { accepted: true } }, { signal: 'COMPLETE' }]);
    const d = await h.handle('tamam');
    expect(d.shouldHangup).toBe(false);
    expect(d.reply).toContain('onaylıyor musunuz');
    await h.handle('onaylıyorum');
    expect(h.outcome).toBe('COMPLETED');
  });
});

describe('ortak güvenlik', () => {
  it('"beni aramayın" → OPT_OUT', async () => {
    const { h } = handler(ctx({}), [{ signal: 'OPT_OUT' }]);
    await h.handle('bir daha aramayın');
    expect(h.outcome).toBe('OPT_OUT');
  });

  it('hiç ses yok → 3. sessizlikte kapanır, yapay zekâ hiç çağrılmaz', async () => {
    const { h, llm } = handler(ctx({}), []);
    await h.handle('(sessizlik)');
    await h.handle('(sessizlik)');
    expect((await h.handle('(sessizlik)')).shouldHangup).toBe(true);
    expect(h.outcome).toBe('NO_ANSWER');
    expect(llm.requests).toHaveLength(0);
  });

  it('yapay zekâ 3 kez üst üste hata verirse insana devreder', async () => {
    const { h } = handler(ctx({}), [new Error('x'), new Error('x'), new Error('x')]);
    expect((await h.handle('a')).shouldHangup).toBe(false);
    await h.handle('b');
    expect((await h.handle('c')).shouldHangup).toBe(true);
    expect(h.outcome).toBe('HUMAN_NEEDED');
  });

  it('hat yarıda kapanırsa alınan bilgi INCOMPLETE olarak kalır', async () => {
    const { h } = handler(ctx({}), [{ fields: { priceTRY: 170000 } }]);
    await h.handle('170 bin');
    expect(h.outcome).toBe('INCOMPLETE');
    expect(h.fields.priceTRY).toBe(170000);
  });

  it('nakliyeci promptunda onaylı müşteri fiyatı GEÇMEZ (yanlışlıkla verilse bile)', () => {
    const p = buildFreightPrompt(ctx({ approvedPriceTRY: 195000 }), {}, [], false);
    expect(p).not.toContain('195');
  });

  it('her senaryo: zorunlu alanlar şemada var, özet eksiksiz alanla patlamaz', () => {
    for (const s of FreightScenarioSchema.options) {
      for (const k of SCENARIOS[s].required({}, ctx({ scenario: s, askWhatsapp: true }))) expect(FREIGHT_FIELD_KEYS).toContain(k);
      expect(buildFreightSchema(SCENARIOS[s].signals).properties.fields.required).toEqual(FREIGHT_FIELD_KEYS);
    }
  });
});

describe('priceGuard', () => {
  it.each([
    ['170.000 TL', [170000]],
    ['170 bin olur', [170000]],
    ['yüz yetmiş bin lira', [170000]],
    ['1,5 milyon lira', [1500000]],
    ['₺195.000 artı KDV', [195000]],
    ['tonu 1.250 TL’den', [1250]],
    ['25 ton motorin, 25 bin litre', []],
    ['2 Ocak saat 9 gibi, 340 km', []],
    ['bir dakika, iki araç var', []],
    ['170.000 olur', [170000]],
    ['25.000 litre, 12.500 kg', []],
  ])('%s', (t, expected) => expect(moneyMentions(t)).toEqual(expected));

  it('izin kümesi', () => {
    expect(pricesAllowed('170.000 TL', [170000, undefined])).toBe(true);
    expect(pricesAllowed('170.000 TL mi 160 bin mi', [170000])).toBe(false);
  });
});

it('bozuk tek alan diğerlerini düşürmez', () => {
  expect(pickValidFreightFields({ priceTRY: -5, pickup: 'Gebze', plate: null, x: 1 })).toEqual({ pickup: 'Gebze' });
});

describe('özet ve kesilen konuşma', () => {
  const offer = { priceTRY: 170000, priceUnit: 'TOTAL' as const, vatIncluded: false, availableAt: 'yarın' };
  const intakeLoad = { ...load, pickup: 'Gebze', dropoff: 'Bursa' };

  it('özetten sonra yer değişirse yeni yer okunmadan kapanmaz', async () => {
    const { h } = handler(ctx({ scenario: 'CUSTOMER_INTAKE', load: intakeLoad }), [
      { say: 'Talebiniz için arıyorum.' }, {}, { signal: 'COMPLETE', fields: { pickup: 'Gerze' } }, { signal: 'COMPLETE' },
    ]);
    await h.handle('evet benim');
    expect((await h.handle('buyurun')).reply).toContain("Gebze'den");
    const again = await h.handle('hayır Gerze');
    expect(again.shouldHangup).toBe(false);
    expect(again.reply).toContain("Gerze'den");
    expect((await h.handle('doğru')).shouldHangup).toBe(true);
  });
  it('form eksiksiz olsa da ilk cümlede yük okunmaz, önce arama nedeni söylenir', async () => {
    const { h } = handler(ctx({ scenario: 'CUSTOMER_INTAKE', load: intakeLoad }), [{ say: 'Nakliye talebiniz için arıyorum.' }]);
    expect((await h.handle('kimsiniz')).reply).toBe('Nakliye talebiniz için arıyorum.');
  });
  it('duyulmayan özet okunmuş sayılmaz', async () => {
    const { h } = handler(ctx({}), [{ fields: offer }, { signal: 'COMPLETE' }, { signal: 'COMPLETE' }]);
    await h.handle('170 bin artı KDV yarın');
    expect(h.replyDropped()).toBe(true);
    expect(h.transcript.filter((t) => t.speaker === 'agent')).toHaveLength(0);
    const d = await h.handle('tamam mı');
    expect(d.shouldHangup).toBe(false);
    expect(d.reply).toContain('170.000 TL');
    expect((await h.handle('doğru')).shouldHangup).toBe(true);
  });
  it('duyulmayan veda geri alınır, "beni aramayın" alınmaz', async () => {
    const a = handler(ctx({}), [{ signal: 'NOT_INTERESTED' }, { say: 'Fiyatınız ne olur?' }]).h;
    await a.handle('gitmem');
    a.replyDropped();
    expect((await a.handle('gitmem, aslında dur giderim')).shouldHangup).toBe(false);
    const b = handler(ctx({}), [{ signal: 'OPT_OUT' }]).h;
    await b.handle('beni aramayın');
    expect(b.replyDropped()).toBe(false);
    expect(b.outcome).toBe('OPT_OUT');
  });
});

describe('fiyat netleştirme', () => {
  it('"yüz yetmiş" diyene "170 bin mi" sorulabilir; kendi uydurduğu yine engellenir', async () => {
    const { h } = handler(ctx({}), [{ say: '170.000 TL mi demek istediniz?' }, { say: '150.000 olur mu?' }]);
    expect((await h.handle('yüz yetmiş veririm')).reply).toContain('170.000 TL');
    expect((await h.handle('efendim')).reply).not.toContain('150');
  });
  it('müşteriye söylenen birimsiz sayı "bin" sayılıp serbest bırakılmaz', async () => {
    const { h } = handler(ctx({ scenario: 'CUSTOMER_INTAKE' }), [{ say: 'Evet, 100.000 TL olur.' }]);
    expect((await h.handle('yüz olur mu')).reply).not.toContain('100.000');
  });
  it.each([['PER_TON', 170000], ['TOTAL', 1250]] as const)('birim karışmış gibiyse bir kez sorulur (%s %d)', async (priceUnit, priceTRY) => {
    const f = { priceTRY, priceUnit, vatIncluded: false, availableAt: 'yarın' };
    const { h } = handler(ctx({}), [{ fields: f }, { fields: { priceUnit } }]);
    expect((await h.handle('x')).reply).toContain('toplamı mı, yoksa ton başı mı');
    expect((await h.handle('evet öyle')).reply).toContain('Teyit edeyim');
  });
  it('onaylı fiyatı tekrar eden müşteri karşı teklif vermiş sayılmaz', async () => {
    const { h } = handler(ctx({ scenario: 'CUSTOMER_QUOTE', approvedPriceTRY: 195000 }), [{ fields: { counterOfferTRY: 195000, accepted: true } }]);
    expect((await h.handle('195 mi, tamam')).reply).toContain('onaylıyor musunuz');
  });
});

it('geri dönen kişiye "biz aramıştık" denir', () => {
  const { h } = handler(ctx({ returnCall: true }), []);
  expect(h.opening).toContain('aramıştık');
  expect(h.opening.endsWith('Mehmet Kaya ile mi görüşüyorum?')).toBe(true);
});

describe('gelen arama: numara ve isim', () => {
  const inbound = (over: Partial<FreightCallContext> = {}): FreightCallContext => ({ callId: 'c1', scenario: 'INBOUND', ...over });
  const note = { callerRole: 'OTHER' as const, contactName: 'Ali', notes: 'fatura' };

  it('gizli numaradan arayana numarası sorulur ve geri okunur', async () => {
    const { h } = handler(inbound(), [{ signal: 'COMPLETE', fields: note }, { fields: { callbackPhone: '532 111 22 33' } }]);
    expect((await h.handle('fatura soracaktım')).reply).toBe('Numaranız görünmüyor. Size hangi numaradan ulaşalım?');
    expect((await h.handle('532 111 22 33')).reply).toContain('05321112233');
  });
  it('eksik söylenen numara kabul edilmez', async () => {
    const { h } = handler(inbound(), [{ fields: { ...note, callbackPhone: '532 111' } }]);
    expect((await h.handle('x')).reply).toContain('eksik almış olabilirim');
  });
  it('numarasını vermeyen arayan hatta tutulmaz', async () => {
    const { h } = handler(inbound(), [{ signal: 'COMPLETE', fields: note }, { signal: 'COMPLETE' }, { signal: 'COMPLETE' }, { signal: 'COMPLETE' }]);
    await h.handle('fatura');
    await h.handle('vermek istemiyorum');
    expect((await h.handle('hayır')).reply).toContain('Notunuzu şöyle aldım');
    expect((await h.handle('evet')).shouldHangup).toBe(true);
    expect(h.outcome).toBe('COMPLETED');
  });
  it('numarası görünen kayıtlı kişiye adı ve numarası sorulmaz', () => {
    const { h } = handler(inbound({ phoneE164: '+905321112233', contactName: 'Mehmet Kaya' }), []);
    expect(h.fields).toEqual({ contactName: 'Mehmet Kaya' });
    expect(SCENARIOS.INBOUND.required({ callerRole: 'OTHER' }, inbound({ phoneE164: '+905321112233' }))).not.toContain('callbackPhone');
  });
});
