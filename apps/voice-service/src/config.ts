import { z } from 'zod';
import type { VoiceTone } from '@voice/shared';
import type { CostRates } from './telemetry.js';

const EnvSchema = z.object({
  VOICE_WS_PORT: z.coerce.number().default(8787),
  // Prod fail-fast için: production'da güvenlik sırları zorunlu (aşağıda kontrol).
  NODE_ENV: z.string().default('development'),
  /**
   * `platform` = Faz 1: orkestrasyon platformu (Retell/Vapi) ses akışını yürütür,
   *              voice-service yalnızca state machine + LLM turlarını çalıştırır.
   * `cascade`  = Faz 2: kendi STT/LLM/TTS cascade'imizi orkestre ederiz.
   */
  VOICE_MODE: z.enum(['platform', 'cascade']).default('platform'),
  ORCHESTRATION_PROVIDER: z.string().default('mock'),
  TELEPHONY_PROVIDER: z.string().default('mock'),
  STT_PROVIDER: z.string().default('mock'),
  TTS_PROVIDER: z.string().default('mock'),
  LLM_PROVIDER: z.string().default('mock'),

  // OpenAI (LLM_PROVIDER=openai ise OPENAI_API_KEY zorunlu).
  // Hız öncelikli: gpt-4o-mini (telefon konuşması için sweet spot).
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  // 0.3 çok düşüktü → her arama neredeyse aynı kelimelerle (robotik). 0.55 doğal
  // Türkçe çeşitliliği verir, yapılandırılmış çıktı (JSON schema) yine bağlar.
  OPENAI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.55),

  // Deepgram (STT_PROVIDER=deepgram ise DEEPGRAM_API_KEY zorunlu).
  // Türkçe telefon STT: nova-2 modeli, μ-law/8000. interim_results→barge-in,
  // utterance_end/speech_final→tur sonu.
  DEEPGRAM_MODEL: z.string().default('nova-2'),
  DEEPGRAM_LANGUAGE: z.string().default('tr'),
  // Endpointing: kaç ms sessizlik konuşma sonu sayılır. 300ms TR için erkendi —
  // müşteri cümle ortasında ("şey... yani...") duraksayınca AI araya giriyordu.
  // 550ms daha doğal: insan da konuşmacının bitirmesini bekler.
  DEEPGRAM_ENDPOINTING_MS: z.coerce.number().int().nonnegative().default(550),
  DEEPGRAM_UTTERANCE_END_MS: z.coerce.number().int().nonnegative().default(1000),
  // Müşteri hiç cevap vermezse: bu kadar ms sonra AI "Alo, orada mısınız?" der;
  // ikinci kez de sessizlikse aramayı kapatır (sonsuz bekleme önlenir).
  SILENCE_PROMPT_MS: z.coerce.number().int().positive().default(8000),

  // Retell (ORCHESTRATION_PROVIDER=retell ise RETELL_API_KEY + agent zorunlu).
  // Retell aramayı yürütür; her müşteri turunda Custom-LLM WS üzerinden bize bağlanır.
  // RETELL_AGENT_ID: Retell panelinde oluşturulmuş, llm_websocket_url'i bizim
  //   /llm-websocket/{call_id} adresimize işaret eden agent.
  // RETELL_FROM_NUMBER: Retell'e tanımlı giden arama numarası (TR yerel olmalı; bkz. telnyx notu).
  RETELL_AGENT_ID: z.string().optional(),
  RETELL_FROM_NUMBER: z.string().optional(),

  // Vapi (ORCHESTRATION_PROVIDER=vapi ise VAPI_API_KEY + assistant + numara zorunlu).
  // Vapi Custom-LLM modunda assistant, model.url'i bizim /vapi-llm/{callId}/chat/
  // completions adresimize işaret eder; OpenAI-uyumlu chat-completion bekler.
  VAPI_ASSISTANT_ID: z.string().optional(),
  VAPI_PHONE_NUMBER_ID: z.string().optional(),
  // Vapi server secret: assistant'ta server.secret olarak ayarlanır; Vapi her
  // istekte x-vapi-secret header'ı ile gönderir. Boşsa doğrulama KAPALI (dev).
  VAPI_SERVER_SECRET: z.string().optional(),

  // Gelen WS uçları (Retell /llm-websocket, Telnyx /telnyx-media) için paylaşılan
  // token. Provider URL'sine `?token=...` olarak eklenir; callId tahminiyle sahte
  // tur/medya enjeksiyonunu engeller. Boşsa doğrulama KAPALI (dev).
  INBOUND_WS_TOKEN: z.string().optional(),

  // ElevenLabs (TTS_PROVIDER=elevenlabs ise ELEVENLABS_API_KEY zorunlu).
  // ⚠️ VOICE ID: Varsayılan '21m00Tcm4TlvDq8ikWAM' (Rachel) İNGİLİZCE bir sestir —
  // Türkçe metni İngilizce sese okutmak doğallığı yok eder (#1 robotiklik kaynağı).
  // ÜRETİMDEN ÖNCE Türkçe-native bir ses seç ve ELEVENLABS_VOICE_ID'yi onunla doldur:
  // https://elevenlabs.io/app/voice-library → dil filtresi "Turkish" → telefonda yan yana dinle.
  ELEVENLABS_VOICE_ID: z.string().default('21m00Tcm4TlvDq8ikWAM'),
  // multilingual_v2 = Türkçe'de turbo'dan DAHA DOĞAL (fonem/prozodi), ~2x yavaş.
  // Doğallık ürünün farklılaştırıcısı olduğundan varsayılan bu; gecikme sorunsa
  // eleven_turbo_v2_5'e (hız ~300ms) düş ve telefon kalitesinde yan yana dinle.
  ELEVENLABS_MODEL: z.string().default('eleven_multilingual_v2'),
  // Telefon (8kHz) için biraz daha tutarlı/net: stability 0.5→0.6, similarity 0.75→0.7.
  ELEVENLABS_STABILITY: z.coerce.number().min(0).max(1).default(0.6),
  ELEVENLABS_SIMILARITY: z.coerce.number().min(0).max(1).default(0.7),
  // style: ifade gücü (0 = nötr/sabit, yüksek = duygulu vurgu). Taban 0; ton
  // durum-bazlı ayarlanır (empati/pazarlıkta artar, teyitte azalır). 8kHz hatta
  // yüksek style dalgalanma yapabilir → muhafazakâr taban.
  ELEVENLABS_STYLE: z.coerce.number().min(0).max(1).default(0.0),
  // speaker_boost: sesin orijinaline benzerliğini artırır; telefonda netlik için açık.
  ELEVENLABS_SPEAKER_BOOST: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // optimize_streaming_latency: 0 (en kaliteli) … 4 (en hızlı). Doğallık öncelikli
  // olduğundan taban 0; gecikme darboğazsa 2-3'e çek ve telefonda yan yana dinle.
  ELEVENLABS_OPTIMIZE_STREAMING_LATENCY: z.coerce.number().int().min(0).max(4).default(0),

  // --- İnsansılık (doğallık) ayarları ---
  // Müşteri zorluk belirtince (işsizim/hastayım/vefat) cevaptan ÖNCE bu kadar ms
  // dur — "seni aldım" beat'i. Anlık cevap en güçlü robotik tell'dir. Nötr girdide
  // gecikme YOK (KPI korunur). 0 = kapalı.
  NATURALNESS_EMPATHY_PAUSE_MS: z.coerce.number().int().nonnegative().default(600),
  // Düşünme dolgusu ("Tabii...", "Bir bakayım,") gecikme maskeler ama fazla
  // gevezelik ters teper. Gerçek hatta (8kHz) kalibre edilene dek KAPALI gelir.
  NATURALNESS_THINKING_FILLER: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  // Ajan kimliği (prompt + rıza anonsunda kullanılır). İnsan kendini tanıtır;
  // jenerik "Tahsilat Asistanı" yerine gerçek bir isim + işletme adı daha doğal.
  AGENT_NAME: z.string().default('Zeynep'),
  COMPANY_NAME: z.string().default('işletmemiz'),

  // Yalnızca gpt-5 ve sonrası: telefonda gecikmemesi için düşük tut (none|minimal|low; modele göre değişir).
  OPENAI_REASONING_EFFORT: z.string().default('low'),

  // --- Nakliye robotu ---
  // Robotun söylediği firma adı; boşsa COMPANY_NAME.
  FREIGHT_COMPANY_NAME: z.string().optional(),
  // Doluysa "yetkiliyle görüşmek istiyorum" diyen arayan bu numaraya aktarılır.
  FREIGHT_HUMAN_PHONE: z.string().regex(/^\+\d{8,15}$/).optional().or(z.literal('').transform(() => undefined)),
  // Retell'e gelen aramaları nakliye robotu karşılasın mı?
  FREIGHT_INBOUND_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  LOG_LEVEL: z.string().default('info'),

  // API base URL — finalize özetini buraya POST ederiz. Boşsa persist atlanır.
  API_BASE_URL: z.string().url().optional(),
  // API'nin finalize endpoint'ini koruyan paylaşılan sır (x-internal-secret).
  // API tarafındaki INTERNAL_API_SECRET ile AYNI olmalı.
  INTERNAL_API_SECRET: z.string().optional(),

  // --- Maliyet fiyatları (TRY/birim) ---
  // Hepsi 0 ise telemetri totalTRY=0 döner. Gerçek değerleri sağlayıcı faturalarından doldur.
  COST_TELEPHONY_PER_MIN_TRY: z.coerce.number().nonnegative().default(0),
  COST_STT_PER_MIN_TRY: z.coerce.number().nonnegative().default(0),
  COST_TTS_PER_CHAR_TRY: z.coerce.number().nonnegative().default(0),
  COST_LLM_IN_PER_1K_TOK_TRY: z.coerce.number().nonnegative().default(0),
  COST_LLM_OUT_PER_1K_TOK_TRY: z.coerce.number().nonnegative().default(0),
});

export type Env = z.infer<typeof EnvSchema>;

export const env: Env = EnvSchema.parse(process.env);

/**
 * Prod fail-fast (Katman 2 — güvenlik): production'da boş güvenlik sırrı = sessizce
 * korumasız uç. /control auth'u (INTERNAL_API_SECRET) ve gelen WS token'ı
 * (INBOUND_WS_TOKEN) olmadan voice-service internete açık olursa yetkisiz arama
 * başlatma / sahte medya enjeksiyonu (toll fraud) mümkün. Üretimde ZORUNLU →
 * eksikse başlatmada patla. Saf fonksiyon → test edilebilir.
 */
export function requireProductionSecrets(
  e: Pick<Env, 'NODE_ENV' | 'INTERNAL_API_SECRET' | 'INBOUND_WS_TOKEN'>,
): void {
  if (e.NODE_ENV !== 'production') return;
  const missing = (
    [
      ['INTERNAL_API_SECRET', e.INTERNAL_API_SECRET],
      ['INBOUND_WS_TOKEN', e.INBOUND_WS_TOKEN],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) {
    throw new Error(
      `Production'da zorunlu güvenlik env'leri eksik (voice-service): ${missing.join(', ')}`,
    );
  }
}

requireProductionSecrets(env);

/**
 * Prod fail-fast: sağlayıcı "mock" kalırsa servis hatasız açılır ama robot gerçek
 * aramada her söze "Anladım." der ya da hiç arama yapmaz. Canlıda buna izin verme.
 */
export function requireProductionProviders(
  e: Pick<Env, 'NODE_ENV' | 'VOICE_MODE' | 'LLM_PROVIDER' | 'ORCHESTRATION_PROVIDER'>,
): void {
  if (e.NODE_ENV !== 'production') return;
  const mock: string[] = [];
  if (e.LLM_PROVIDER === 'mock') mock.push('LLM_PROVIDER');
  if (e.VOICE_MODE === 'platform' && e.ORCHESTRATION_PROVIDER === 'mock') mock.push('ORCHESTRATION_PROVIDER');
  if (mock.length > 0) {
    throw new Error(`Production'da sahte (mock) sağlayıcı kullanılamaz, gerçek değeri yaz: ${mock.join(', ')}`);
  }
}

requireProductionProviders(env);

/** Prod'da açıkça ayarlanması zorunlu maliyet env'leri (telemetri fiyatları). */
export const COST_RATE_ENV_KEYS = [
  'COST_TELEPHONY_PER_MIN_TRY',
  'COST_STT_PER_MIN_TRY',
  'COST_TTS_PER_CHAR_TRY',
  'COST_LLM_IN_PER_1K_TOK_TRY',
  'COST_LLM_OUT_PER_1K_TOK_TRY',
] as const;

/**
 * Prod fail-fast (Katman 5 — gözlemlenebilirlik): COST_* varsayılanı 0'dır;
 * production'da unutulursa her arama maliyeti 0 TRY raporlanır ve sonuç-bazlı
 * fiyatlama/marj kararları yanlış veriye dayanır. Bu yüzden production'da tüm
 * COST_* env'leri AÇIKÇA ayarlanmalıdır — bilinçli "ücretsiz" için 0 yazılabilir,
 * ama boş bırakılamaz. Saf fonksiyon → test edilebilir.
 */
export function requireProductionCostRates(
  nodeEnv: string,
  rawEnv: Record<string, string | undefined>,
): void {
  if (nodeEnv !== 'production') return;
  const missing = COST_RATE_ENV_KEYS.filter((k) => rawEnv[k] === undefined || rawEnv[k] === '');
  if (missing.length > 0) {
    throw new Error(
      `Production'da maliyet fiyatları açıkça ayarlanmalı (boş = yanlış maliyet raporu; ` +
        `bilinçli ücretsizse 0 yaz): ${missing.join(', ')}`,
    );
  }
}

requireProductionCostRates(env.NODE_ENV, process.env);

/**
 * Telemetri için CostRates. Hepsi 0 ise `undefined` dönüp telemetry maliyet
 * hesabını atlar (toplam=0 log'lanır). En az biri 0'dan büyükse rates aktiftir.
 */
export function getCostRates(): CostRates | undefined {
  const rates: CostRates = {
    telephonyPerMinTRY: env.COST_TELEPHONY_PER_MIN_TRY,
    sttPerMinTRY: env.COST_STT_PER_MIN_TRY,
    ttsPerCharTRY: env.COST_TTS_PER_CHAR_TRY,
    llmInPer1kTokTRY: env.COST_LLM_IN_PER_1K_TOK_TRY,
    llmOutPer1kTokTRY: env.COST_LLM_OUT_PER_1K_TOK_TRY,
  };
  const anySet = Object.values(rates).some((v) => v > 0);
  return anySet ? rates : undefined;
}

/**
 * TTS ton TABANI: durum-bazlı ton (voiceToneForState) bunun üzerine delta uygular.
 * Sağlayıcıdan bağımsız tutmak için config'te toplanır (stability/style 0-1
 * semantiği TTS sağlayıcıları arasında ortak).
 */
export function getVoiceToneBase(): VoiceTone {
  return { stability: env.ELEVENLABS_STABILITY, style: env.ELEVENLABS_STYLE };
}
