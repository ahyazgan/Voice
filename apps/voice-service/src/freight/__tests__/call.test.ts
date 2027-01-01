import { describe, expect, it, vi } from 'vitest';
import type { FreightFinalize, PlatformCallOptions } from '@voice/shared';
import { buildFreightOptions, openInboundFreight, startFreightCall } from '../call.js';
import { ScriptedFreightLLM } from '../llm.js';

const ctx = { callId: 'f1', scenario: 'CARRIER_OFFER' as const, phoneE164: '+905321112233' };

describe('freight call köprüsü', () => {
  it('arama bitince toplanan bilgiler finalize edilir', async () => {
    const finalize = vi.fn(async (_id: string, _b: FreightFinalize) => undefined);
    const onComplete = vi.fn();
    const o = buildFreightOptions({
      ctx, finalize, onComplete,
      llm: new ScriptedFreightLLM([{ say: 'ok', fields: { priceTRY: 170000 } }]),
    });
    await o.onTurn({ userText: '170 bin', turnIndex: 0 });
    o.onEnd?.({ reason: 'ws_closed', transcript: [] });
    expect(finalize).toHaveBeenCalledWith('f1', expect.objectContaining({
      outcome: 'INCOMPLETE', fields: { priceTRY: 170000 }, phoneE164: '+905321112233',
    }));
    expect(finalize.mock.calls[0]![1].transcript).toHaveLength(3);
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it('kayıt istemeyenin dökümü gönderilmez, iş bilgisi kalır', async () => {
    const finalize = vi.fn(async (_id: string, _b: FreightFinalize) => undefined);
    const o = buildFreightOptions({
      ctx, finalize,
      llm: new ScriptedFreightLLM([{ signal: 'RECORDING_DECLINED', fields: { priceTRY: 1000 } }]),
    });
    await o.onTurn({ userText: 'kaydetmeyin', turnIndex: 0 });
    o.onEnd?.({ reason: 'x', transcript: [] });
    expect(finalize.mock.calls[0]![1].transcript).toEqual([]);
    expect(finalize.mock.calls[0]![1].fields.priceTRY).toBe(1000);
  });

  it('müşteriye söylenen fiyat sonuca eklenir; diğer aramalarda fiyat gitmez', () => {
    const finalize = vi.fn(async (_id: string, _b: FreightFinalize) => undefined);
    const end = (c: Parameters<typeof buildFreightOptions>[0]['ctx']) =>
      buildFreightOptions({ ctx: c, finalize, llm: new ScriptedFreightLLM() }).onEnd?.({ reason: 'x', transcript: [] });
    end({ ...ctx, scenario: 'CUSTOMER_QUOTE', approvedPriceTRY: 195000, approvedPriceUnit: 'TOTAL', approvedVatIncluded: false });
    expect(finalize.mock.calls[0]![1].quoted).toEqual({ priceTRY: 195000, priceUnit: 'TOTAL', vatIncluded: false });
    end(ctx);
    expect(finalize.mock.calls[1]![1].quoted).toBeUndefined();
  });

  it('platforma aranacak kişi verilir; telefon yoksa başlatılmaz', async () => {
    let got: PlatformCallOptions | undefined;
    const platform = { name: 'x', startCall: async (o: PlatformCallOptions) => ((got = o), { callId: 'f1', end: async () => undefined }) };
    await startFreightCall({ platform, llm: new ScriptedFreightLLM(), ctx });
    expect(got?.callee?.phoneE164).toBe('+905321112233');
    expect(() => startFreightCall({ platform, llm: new ScriptedFreightLLM(), ctx: { callId: 'a', scenario: 'INBOUND' } })).toThrow();
  });

  it('API kapalıyken de gelen aramayı karşılar; gizli numara sorun olmaz', async () => {
    const o = await openInboundFreight({ retellCallId: 'r1', fromNumber: 'anonymous' }, new ScriptedFreightLLM());
    expect(o.callContext.callId).toBe('in_r1');
    expect(o.openingUtterance).toContain('nakliyeci olarak');
  });
});
