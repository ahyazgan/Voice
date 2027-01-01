// freight/retellAgent.ts — Retell agent'ının Türkçe telefon ayarları.
// Alanlar: https://docs.retellai.com/api-references/create-agent

/** Ses tanımanın en çok karıştırdığı nakliye kelimeleri ve sık yükleme noktaları. */
export const BOOSTED_KEYWORDS = [
  'tanker', 'silobas', 'lowbed', 'tır', 'kırkayak', 'on teker', 'damper', 'tenteli', 'frigorifik', 'panelvan', 'parsiyel',
  'motorin', 'fuel oil', 'bitüm', 'çimento', 'klinker', 'kireç', 'kalsit', 'silis kumu', 'uçucu kül', 'mazot',
  'KDV dahil', 'artı KDV', 'ton başı', 'plaka', 'dorse', 'çekici', 'irsaliye', 'kantar', 'ADR', 'SRC', 'nakliyeci',
  'Körfez', 'Gebze', 'Dilovası', 'Derince', 'Ambarlı', 'Hadımköy', 'Tuzla', 'Çorlu', 'Çerkezköy', 'Gemlik', 'Bandırma',
  'Aliağa', 'Kırıkkale', 'Afşin', 'Elbistan', 'İskenderun', 'Dörtyol', 'Yumurtalık', 'Ceyhan', 'Mersin', 'Batman',
  'Karabük', 'Ereğli', 'Bozüyük', 'Polatlı', 'Kahramankazan', 'Eskişehir', 'Şanlıurfa', 'Kahramanmaraş',
];

/** Türkçe (İstanbul) kökenli hazır sesler — cartesia.ai/voices/library?language=tr */
export const TURKISH_VOICES = {
  leyla: { name: 'Leyla (TR)', provider: 'cartesia', providerVoiceId: 'fa7bfcdc-603c-4bf1-a600-a371400d2f8c', model: 'sonic-3.6' },
  elif: { name: 'Elif (TR)', provider: 'cartesia', providerVoiceId: '8036098f-cff4-401e-bfba-f0a6a6e5e49b', model: 'sonic-3.6' },
  kerem: { name: 'Kerem (TR)', provider: 'cartesia', providerVoiceId: 'c98c0a56-3371-4263-9aa5-abd5d5090c26', model: 'sonic-3.6' },
  taylan: { name: 'Taylan (TR)', provider: 'cartesia', providerVoiceId: 'c1cfee3d-532d-47f8-8dd2-8e5b2b66bf1d', model: 'sonic-3.6' },
} as const;

type Api = (method: string, path: string, body?: unknown) => Promise<unknown>;

/**
 * Robotun sesi. RETELL_VOICE_ID doluysa o kullanılır; değilse RETELL_VOICE (varsayılan leyla)
 * Retell hesabında aranır, yoksa bir kez eklenir.
 */
export async function resolveVoice(
  api: Api,
  o: { voiceId?: string | undefined; voice?: string | undefined; voiceModel?: string | undefined },
): Promise<{ voiceId: string; voiceModel?: string }> {
  if (o.voiceId) return { voiceId: o.voiceId, ...(o.voiceModel && { voiceModel: o.voiceModel }) };
  const v = pickVoice(o.voice);
  const voiceModel = o.voiceModel || v.model;
  const list = (await api('GET', '/list-voices')) as { voice_id: string; voice_name: string; provider: string }[];
  const have = list.find((x) => x.voice_name === v.name && x.provider === v.provider);
  if (have) return { voiceId: have.voice_id, voiceModel };
  const added = (await api('POST', '/add-community-voice', {
    provider_voice_id: v.providerVoiceId,
    voice_name: v.name,
    voice_provider: v.provider,
  })) as { voice_id: string };
  return { voiceId: added.voice_id, voiceModel };
}

export function pickVoice(voice?: string) {
  const key = (voice || 'leyla').trim().toLowerCase();
  if (!Object.hasOwn(TURKISH_VOICES, key)) {
    throw new Error(`RETELL_VOICE "${voice}" yok. Seçenekler: ${Object.keys(TURKISH_VOICES).join(', ')}`);
  }
  return TURKISH_VOICES[key as keyof typeof TURKISH_VOICES];
}

export function buildRetellAgentConfig(o: { voiceId: string; wsBase: string; wsToken: string; voiceModel?: string }) {
  const base = o.wsBase.replace(/\/$/, '');
  if (!base.startsWith('wss://')) throw new Error('RETELL_PUBLIC_WS wss:// ile başlamalı');
  return {
    agent_name: 'Nakliye Robotu (TR)',
    response_engine: { type: 'custom-llm', llm_websocket_url: `${base}/llm-websocket/${encodeURIComponent(o.wsToken)}` },
    // Çok dilli mod Türkçe tanımayı zayıflatabiliyor → yalnızca Türkçe.
    language: 'tr-TR',
    voice_id: o.voiceId,
    ...(o.voiceModel && { voice_model: o.voiceModel }),
    voice_temperature: 0.6, // düşük = her aramada aynı, dengeli ton
    voice_speed: 0.96, // rakamlar telefonda anlaşılsın
    responsiveness: 0.8, // karşı taraf düşünürken araya girme
    interruption_sensitivity: 0.7, // yol/motor gürültüsü robotu susturmasın
    enable_backchannel: false,
    begin_message_delay_ms: 500, // "Alo" denmesini bekle
    stt_mode: 'accurate',
    boosted_keywords: BOOSTED_KEYWORDS,
    denoising_mode: 'noise-cancellation',
    // Okunuşu speakTR yapıyor; ikinci bir dönüştürücü bozmasın.
    handbook_config: { speech_normalization: false },
    reminder_trigger_ms: 8000,
    reminder_max_count: 3,
    end_call_after_silence_ms: 45_000,
    max_call_duration_ms: 600_000,
    voicemail_option: { action: { type: 'hangup' } },
    data_storage_setting: 'everything_except_pii',
  };
}
