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
