import { beforeEach, describe, expect, it } from 'vitest';
import {
  FreightOutcomeSchema, FreightScenarioSchema, normalizePlate, speakTR, spokenRoute, withCase, type FreightCallContext,
} from '@voice/shared';
import { FreightTurnHandler } from '../engine.js';
import { ScriptedFreightLLM, samplingParams, type FreightLLMReply } from '../llm.js';
import { QUESTIONS, SCENARIOS } from '../scenarios.js';
import { polishSay, splitSentences } from '../speech.js';
import { checkFields } from '../validate.js';
import { resolveVoice } from '../retellAgent.js';

describe('Türkçe okunuş', () => {
  it.each([
    ['Plaka 41 ABC 123', 'Plaka kırk bir, a be ce, yüz yirmi üç'],
    ['06DEF45', 'sıfır altı, de e fe, kırk beş'],
    ['0532 111 22 33', 'sıfır beş yüz otuz iki, yüz on bir, yirmi iki, otuz üç'],
    ['+905320050007', 'sıfır beş yüz otuz iki, sıfır sıfır beş, sıfır sıfır, sıfır yedi'],
    ['170.000 TL artı KDV', 'yüz yetmiş bin lira artı ka de ve'],
    ["170.000 TL'ye", 'yüz yetmiş bin liraya'],
    ['1,5 milyon TL', 'bir buçuk milyon lira'],
    ['24,5 ton', 'yirmi dört buçuk ton'],
    ['25.000 lt', 'yirmi beş bin litre'],
    ['akşam 18:00 gibi', 'akşam altı gibi'],
    ["18:30'da", 'on sekiz buçukta'],
    ['31.12.2026', 'otuz bir Aralık'],
    ["4'üncü", 'dördüncü'],
    ["KDV'li", 'ka de veli'],
    ['E-80, 340 km', 'e seksen, üç yüz kırk kilometre'],
    ['GEBZE ORGANİZE', 'Gebze Organize'],
    ['Yazgan Ltd. Şti.', 'Yazgan Limited Şirketi'],
  ])('%s', (t, expected) => expect(speakTR(t)).toBe(expected));

  it('yer adlarına doğru ek gelir', () => {
    expect(spokenRoute('Körfez, Kocaeli', 'Ankara')).toBe("Kocaeli Körfez'den Ankara'ya");
    expect(spokenRoute('Uşak', 'Muş')).toBe("Uşak'tan Muş'a");
    expect(spokenRoute('Ambarlı Limanı', 'Aliağa Rafinerisi')).toBe("Ambarlı Limanı'ndan Aliağa Rafinerisi'ne");
    expect(withCase('Bolu', 'da')).toBe("Bolu'da");
  });

  it('robotun SABİT cümlelerinin hiçbirinde rakam, kısaltma, sembol kalmaz', async () => {
    const load = {
      id: 'l', refNo: 'YK-1001', cargoType: 'motorin', vehicleType: 'tanker', tonnageTon: 24.5,
      pickup: 'Körfez, Kocaeli', dropoff: 'Ankara', loadDate: '31.12.2026 09:30',
    };
    const f = {
      callerRole: 'CUSTOMER' as const, contactName: 'Ali Demir', cargoType: 'motorin', vehicleType: 'tanker', tonnageTon: 24.5,
      pickup: 'Körfez/Kocaeli', dropoff: 'Ankara', loadDate: '2 Ocak 09:30', priceTRY: 170000, priceUnit: 'PER_TON' as const,
      vatIncluded: false, availableAt: "yarın 08:00'de", plate: '41 ABC 123', driverName: 'Veli Can', driverPhone: '05321112233',
      regions: 'Marmara', trackingStatus: 'ON_ROAD' as const, locationText: 'Bolu', etaText: 'akşam 18:00', notes: 'KDV sorusu', accepted: true,
    };
    const lines: string[] = Object.values(QUESTIONS);
    for (const scenario of FreightScenarioSchema.options) {
      const ctx: FreightCallContext = {
        callId: 'x', scenario, contactName: 'Mehmet Kaya', load, approvedPriceTRY: 195000, approvedPriceUnit: 'TOTAL', approvedVatIncluded: true,
      };
      const d = SCENARIOS[scenario];
      lines.push(d.opening(ctx), d.readback(f, ctx), d.closing);
    }
    for (const signal of ['NOT_INTERESTED', 'CALLBACK', 'WRONG_PERSON', 'HUMAN', 'OPT_OUT'] as const) {
      const h = new FreightTurnHandler(
        { callId: 'x', scenario: 'CARRIER_OFFER', load }, new ScriptedFreightLLM([{ signal, fields: { callbackAt: 'yarın' } }]),
      );
      lines.push((await h.handle('...')).reply);
    }
    for (const l of lines) {
      const spoken = speakTR(l);
      expect(spoken, l).not.toMatch(/[\d–—/()*_%₺+&]|\bTL\b|KDV|undefined|null/);
      expect(spoken, l).toMatch(/[.?]$/);
      expect((spoken.match(/\?/g) ?? []).length, `tek soru: ${l}`).toBeLessThanOrEqual(1);
      // Soru varsa EN SONDA: robot sorduktan sonra susup dinler.
      if (spoken.includes('?')) expect(spoken.endsWith('?'), l).toBe(true);
    }
    expect(FreightOutcomeSchema.options).toHaveLength(8);
  });
});

describe('polishSay — cümle denetimi', () => {
  it('tek seferde tek soru', () => {
    expect(polishSay('Anladım. Fiyatınız ne olur? KDV dahil mi? Ne zaman hazırsınız?')).toBe('Anladım. Fiyatınız ne olur?');
  });
  it('liste, emoji, yıldız ve dolgu kelimeleri temizlenir', () => {
    expect(polishSay('**Harika** 😊\n- şey, fiyatınız nedir?')).toBe('Harika fiyatınız nedir?');
    expect(polishSay('Tamam abi, aracınız ne zaman hazır?')).toBe('Tamam aracınız ne zaman hazır?');
  });
  it('"bir şey" dolgu sanılıp silinmez', () => {
    for (const s of ['Başka bir şey var mı?', 'Her şey tamam.', 'Bir şey eklemek ister misiniz?']) expect(polishSay(s)).toBe(s);
    expect(polishSay('Peki, yani şey, ne zaman?')).not.toContain('şey');
  });
  it('uzun konuşma kısalır, soru korunur', () => {
    const long = `${'Bu işin detaylarını size uzun uzun anlatmak istiyorum çünkü önemli. '.repeat(6)}Fiyatınız ne olur?`;
    const out = polishSay(long);
    expect(out.length).toBeLessThan(300);
    expect(out.endsWith('Fiyatınız ne olur?')).toBe(true);
  });
  it('binlik nokta cümle sonu sanılmaz', () => {
    expect(splitSentences('Fiyat 170.000 TL. Uygun mu?')).toEqual(['Fiyat 170.000 TL.', 'Uygun mu?']);
  });
  it('aynı soruyu kelimesi kelimesine tekrarlamaz', () => {
    expect(polishSay('Fiyatınız ne olur?', 'Fiyatınız ne olur?')).toBe('Sizi tam anlayamadım. Fiyatınız ne olur?');
  });
});

describe('yanlış duyulan bilgiler', () => {
  it('plaka biçimi düzeltilir, geçersiz plaka reddedilir', () => {
    expect(normalizePlate('41abc123')).toBe('41 ABC 123');
    expect(normalizePlate('34 fb 1907')).toBe('34 FB 1907');
    expect(normalizePlate('99 ABC 123')).toBeNull();
    expect(normalizePlate('41 123')).toBeNull();
  });

  const offer: FreightCallContext = { callId: 'c', scenario: 'CARRIER_OFFER', load: null };
  const run = (ctx: FreightCallContext, script: Partial<FreightLLMReply>[]) => new FreightTurnHandler(ctx, new ScriptedFreightLLM(script));

  it('"yüz yetmiş" → 170 TL kaydedilmez, bin mi diye sorulur', async () => {
    const h = run(offer, [
      { fields: { priceTRY: 170, priceUnit: 'TOTAL' } },
      { say: 'KDV dahil mi?', fields: { priceTRY: 170000 } },
    ]);
    const d = await h.handle('toplam yüz yetmiş');
    expect(d.reply).toContain('170 bin TL mi demek istediniz?');
    expect(h.fields.priceTRY).toBeUndefined();
    await h.handle('evet');
    expect(h.fields.priceTRY).toBe(170000);
  });
  it('ton başı 170 TL makul → sorulmaz', async () => {
    const h = run(offer, [{ say: 'KDV dahil mi?', fields: { priceTRY: 170, priceUnit: 'PER_TON' } }]);
    await h.handle('tonu yüz yetmiş');
    expect(h.fields.priceTRY).toBe(170);
  });
  it('eksik telefon yeniden sorulur; iki denemeden sonra ısrar edilmez', () => {
    const rej = new Map();
    const bad = { driverPhone: '0532 11' };
    expect(checkFields(bad, bad, rej).question).toContain('Baştan');
    checkFields(bad, bad, rej);
    expect(checkFields(bad, bad, rej)).toEqual({ fields: bad });
  });
});

it('model ailesine göre doğru parametre', () => {
  expect(samplingParams('gpt-4o-mini')).toHaveProperty('max_tokens');
  expect(samplingParams('gpt-5-mini')).toMatchObject({ max_completion_tokens: 2000, reasoning_effort: 'low' });
});

it('Retell ayarı: Türkçe, wss zorunlu, token adreste', async () => {
  const { buildRetellAgentConfig } = await import('../retellAgent.js');
  const c = buildRetellAgentConfig({ voiceId: 'v', wsBase: 'wss://x.com/', wsToken: 'sır' });
  expect(c.language).toBe('tr-TR');
  expect(c.response_engine.llm_websocket_url).toBe('wss://x.com/llm-websocket/s%C4%B1r');
  expect(() => buildRetellAgentConfig({ voiceId: 'v', wsBase: 'http://x', wsToken: 't' })).toThrow(/wss/);
});

it('WhatsApp izni yalnızca özellik açıkken, en son sorulur', async () => {
  const quote = { callId: 'c', scenario: 'CUSTOMER_QUOTE' as const, approvedPriceTRY: 195000 };
  expect(new FreightTurnHandler(quote, new ScriptedFreightLLM()).missing()).toEqual(['accepted']);
  const h = new FreightTurnHandler({ ...quote, askWhatsapp: true }, new ScriptedFreightLLM([{ signal: 'COMPLETE', fields: { accepted: true } }]));
  expect((await h.handle('kabul')).reply).toBe(QUESTIONS.whatsappOk);
});

describe('robotun sesi', () => {
  const calls: [string, string, unknown][] = [];
  const api = (list: unknown[]) => async (m: string, p: string, b?: unknown) => {
    calls.push([m, p, b]);
    return m === 'GET' ? list : { voice_id: 'yeni-ses' };
  };
  beforeEach(() => { calls.length = 0; });

  it('varsayılan Leyla: hesapta yoksa bir kez eklenir', async () => {
    expect(await resolveVoice(api([]), {})).toEqual({ voiceId: 'yeni-ses', voiceModel: 'sonic-3.6' });
    expect(calls[1]).toEqual(['POST', '/add-community-voice', {
      provider_voice_id: 'fa7bfcdc-603c-4bf1-a600-a371400d2f8c', voice_name: 'Leyla (TR)', voice_provider: 'cartesia',
    }]);
  });
  it('hesapta varsa tekrar eklenmez', async () => {
    const r = await resolveVoice(api([{ voice_id: 'eski', voice_name: 'Leyla (TR)', provider: 'cartesia' }]), { voice: 'Leyla' });
    expect(r.voiceId).toBe('eski');
    expect(calls).toHaveLength(1);
  });
  it('RETELL_VOICE_ID önceliklidir; bilinmeyen isim reddedilir', async () => {
    expect(await resolveVoice(api([]), { voiceId: 'x', voice: 'leyla' })).toEqual({ voiceId: 'x' });
    expect(calls).toHaveLength(0);
    await expect(resolveVoice(api([]), { voice: 'ayse' })).rejects.toThrow('Seçenekler');
  });
});
