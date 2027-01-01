import { describe, it, expect } from 'vitest';
import {
  requireProductionSecrets,
  requireProductionCostRates,
  requireProductionProviders,
  COST_RATE_ENV_KEYS,
} from '../config.js';

describe('requireProductionSecrets (prod fail-fast)', () => {
  it('production + eksik sır → fırlatır', () => {
    expect(() =>
      requireProductionSecrets({ NODE_ENV: 'production', INTERNAL_API_SECRET: undefined, INBOUND_WS_TOKEN: undefined }),
    ).toThrow(/INTERNAL_API_SECRET/);
  });

  it('production + tek eksik sır → o sırrı bildirir', () => {
    expect(() =>
      requireProductionSecrets({ NODE_ENV: 'production', INTERNAL_API_SECRET: 's', INBOUND_WS_TOKEN: undefined }),
    ).toThrow(/INBOUND_WS_TOKEN/);
  });

  it('production + tüm sırlar dolu → geçer', () => {
    expect(() =>
      requireProductionSecrets({ NODE_ENV: 'production', INTERNAL_API_SECRET: 's', INBOUND_WS_TOKEN: 't' }),
    ).not.toThrow();
  });

  it('development → boş sırlarla bile geçer (yerel dev)', () => {
    expect(() =>
      requireProductionSecrets({ NODE_ENV: 'development', INTERNAL_API_SECRET: undefined, INBOUND_WS_TOKEN: undefined }),
    ).not.toThrow();
  });
});

describe('requireProductionCostRates (prod fail-fast — yanlış maliyet raporu)', () => {
  const allSet = Object.fromEntries(COST_RATE_ENV_KEYS.map((k) => [k, '0.5']));

  it('production + hiç ayarlanmamış → tüm eksikleri bildirir', () => {
    expect(() => requireProductionCostRates('production', {})).toThrow(
      /COST_TELEPHONY_PER_MIN_TRY.*COST_LLM_OUT_PER_1K_TOK_TRY/s,
    );
  });

  it('production + tek eksik → o anahtarı bildirir', () => {
    const env = { ...allSet, COST_TTS_PER_CHAR_TRY: undefined };
    expect(() => requireProductionCostRates('production', env)).toThrow(/COST_TTS_PER_CHAR_TRY/);
  });

  it('production + boş string = ayarlanmamış sayılır', () => {
    const env = { ...allSet, COST_STT_PER_MIN_TRY: '' };
    expect(() => requireProductionCostRates('production', env)).toThrow(/COST_STT_PER_MIN_TRY/);
  });

  it('production + açıkça "0" → geçer (bilinçli ücretsiz)', () => {
    const env = Object.fromEntries(COST_RATE_ENV_KEYS.map((k) => [k, '0']));
    expect(() => requireProductionCostRates('production', env)).not.toThrow();
  });

  it('production + hepsi dolu → geçer', () => {
    expect(() => requireProductionCostRates('production', allSet)).not.toThrow();
  });

  it('development → hiç ayarlanmadan geçer (yerel dev)', () => {
    expect(() => requireProductionCostRates('development', {})).not.toThrow();
  });
});

describe('requireProductionProviders (canlıda sahte sağlayıcı yok)', () => {
  const real = { NODE_ENV: 'production', VOICE_MODE: 'platform', LLM_PROVIDER: 'openai', ORCHESTRATION_PROVIDER: 'retell' } as const;
  it('mock kalan sağlayıcıları bildirir', () => {
    expect(() => requireProductionProviders({ ...real, LLM_PROVIDER: 'mock', ORCHESTRATION_PROVIDER: 'mock' })).toThrow(
      /LLM_PROVIDER, ORCHESTRATION_PROVIDER/,
    );
  });
  it('gerçek sağlayıcılar ve geliştirme ortamı geçer', () => {
    expect(() => requireProductionProviders(real)).not.toThrow();
    expect(() => requireProductionProviders({ ...real, NODE_ENV: 'development', LLM_PROVIDER: 'mock' })).not.toThrow();
  });
});
