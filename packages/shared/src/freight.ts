// =============================================================================
// freight.ts — NAKLİYE ROBOTU ortak tipleri ve şemaları
// =============================================================================
// Tahsilat ajanından BAĞIMSIZ ikinci ürün. Aynı arama altyapısını (Retell/Vapi,
// arama penceresi, panel) kullanır; konuşma senaryoları ve veri modeli ayrıdır.
//
// PARA BİRİMİ: nakliye tarafında tutarlar TAM TL'dir (alan adı ...TRY). Tahsilat
// tarafındaki kuruş alanlarıyla karıştırma.
// =============================================================================

import { z } from 'zod';

export const FreightScenarioSchema = z.enum([
  'INBOUND', // bizi arayan: müşteri mi nakliyeci mi ayır, bilgisini al
  'CUSTOMER_INTAKE', // web formu bırakan müşteriyi arayıp eksikleri tamamla
  'CARRIER_OFFER', // nakliyeciye iş sor, fiyat al
  'CUSTOMER_QUOTE', // yetkilinin ONAYLADIĞI fiyatı müşteriye ilet
  'CARRIER_CONFIRM', // işi verilen nakliyeciden araç/şoför bilgisi al
  'LOAD_TRACKING', // yükleme/yol/teslim durumunu sor
]);
export type FreightScenario = z.infer<typeof FreightScenarioSchema>;

export const FreightOutcomeSchema = z.enum([
  'COMPLETED', // gereken bilgilerin hepsi alındı ve teyit edildi
  'NOT_INTERESTED', // nakliyeci gitmiyor / müşteri teklifi reddetti
  'CALLBACK', // sonra aranmak istiyor
  'WRONG_PERSON',
  'HUMAN_NEEDED', // yetkili devralmalı
  'OPT_OUT', // "beni aramayın" → bir daha aranmaz
  'INCOMPLETE', // konuşma yarıda kesildi (alınan bilgiler yine saklanır)
  'NO_ANSWER',
]);
export type FreightOutcome = z.infer<typeof FreightOutcomeSchema>;

/** Yapay zekânın bir turda verebileceği sinyaller (kapalı liste). */
export const FreightSignalSchema = z.enum([
  'CONTINUE',
  'COMPLETE',
  'NOT_INTERESTED',
  'CALLBACK',
  'WRONG_PERSON',
  'HUMAN',
  'OPT_OUT',
  'RECORDING_DECLINED',
]);
export type FreightSignal = z.infer<typeof FreightSignalSchema>;

const text = z.string().trim().min(1).max(500);
const priceTRY = z.number().int().positive().max(100_000_000);

/** Konuşmadan toplanan bilgiler. Hepsi opsiyonel; hangisinin ZORUNLU olduğu senaryoya bağlı. */
export const FreightFieldsSchema = z.object({
  callerRole: z.enum(['CUSTOMER', 'CARRIER', 'OTHER']).optional(),
  contactName: text.optional(),
  companyName: text.optional(),
  callbackPhone: text.optional(),
  cargoType: text.optional(),
  vehicleType: text.optional(),
  tonnageTon: z.number().positive().max(5000).optional(),
  pickup: text.optional(),
  dropoff: text.optional(),
  loadDate: text.optional(),
  priceTRY: priceTRY.optional(),
  /** Tanker/silobas işinde fiyat çoğu zaman TON BAŞIDIR; toplamla karışırsa büyük para hatası. */
  priceUnit: z.enum(['TOTAL', 'PER_TON']).optional(),
  vatIncluded: z.boolean().optional(),
  counterOfferTRY: priceTRY.optional(),
  availableAt: text.optional(),
  accepted: z.boolean().optional(),
  /** WhatsApp'tan yazılı teyit almayı kabul etti mi (yalnızca açıkça sorulup yanıtlanırsa). */
  whatsappOk: z.boolean().optional(),
  plate: text.optional(),
  driverName: text.optional(),
  driverPhone: text.optional(),
  regions: text.optional(),
  trackingStatus: z.enum(['NOT_LOADED', 'LOADED', 'ON_ROAD', 'DELIVERED', 'PROBLEM']).optional(),
  locationText: text.optional(),
  etaText: text.optional(),
  callbackAt: text.optional(),
  notes: text.optional(),
});
export type FreightFields = z.infer<typeof FreightFieldsSchema>;
export type FreightFieldKey = keyof FreightFields;
export const FREIGHT_FIELD_KEYS = Object.keys(FreightFieldsSchema.shape) as FreightFieldKey[];

/**
 * Yapay zekâ çıktısındaki alanları TEK TEK doğrular: bozuk bir alan (örn. negatif
 * fiyat) diğerlerini düşürmez, sadece kendisi atlanır.
 */
export function pickValidFreightFields(raw: unknown): FreightFields {
  const out: Record<string, unknown> = {};
  if (raw === null || typeof raw !== 'object') return out as FreightFields;
  for (const key of FREIGHT_FIELD_KEYS) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === null || value === undefined) continue;
    const parsed = FreightFieldsSchema.shape[key].safeParse(value);
    if (parsed.success && parsed.data !== undefined) out[key] = parsed.data;
  }
  return out as FreightFields;
}

/**
 * Robotun gördüğü yük bilgisi. KASITLI OLARAK DAR: nakliyeci aramasında müşterinin
 * adı/fiyatı, müşteri aramasında nakliyecinin adı/fiyatı buraya HİÇ konmaz →
 * robot bilmediği şeyi ağzından kaçıramaz.
 */
export const FreightLoadBriefSchema = z.object({
  id: z.string(),
  refNo: z.string(),
  cargoType: z.string().nullish(),
  vehicleType: z.string().nullish(),
  tonnageTon: z.number().nullish(),
  pickup: z.string().nullish(),
  dropoff: z.string().nullish(),
  loadDate: z.string().nullish(),
  notes: z.string().nullish(),
});
export type FreightLoadBrief = z.infer<typeof FreightLoadBriefSchema>;

export const FreightCallContextSchema = z.object({
  callId: z.string().min(1),
  scenario: FreightScenarioSchema,
  phoneE164: z.string().regex(/^\+\d{8,15}$/).optional(),
  contactName: z.string().nullish(),
  companyName: z.string().nullish(),
  load: FreightLoadBriefSchema.nullish(),
  /** Yalnızca CUSTOMER_QUOTE: yetkilinin panelde ONAYLADIĞI fiyat. */
  approvedPriceTRY: z.number().int().positive().nullish(),
  approvedPriceUnit: z.enum(['TOTAL', 'PER_TON']).nullish(),
  approvedVatIncluded: z.boolean().nullish(),
  /** true: robot yazılı teyit için WhatsApp izni sorar. Kapalıysa hiç söz etmez. */
  askWhatsapp: z.boolean().nullish(),
  /** true: cevapsız aramamıza kendisi geri döndü; açılış cümlesi buna göre kurulur. */
  returnCall: z.boolean().nullish(),
});
export type FreightCallContext = z.infer<typeof FreightCallContextSchema>;

/** voice-service → API: arama bitti özeti. */
export const FreightFinalizeSchema = z.object({
  scenario: FreightScenarioSchema,
  outcome: FreightOutcomeSchema,
  phoneE164: z.string().optional(),
  fields: FreightFieldsSchema.default({}),
  /** CUSTOMER_QUOTE: robotun müşteriye GERÇEKTEN söylediği fiyat. Panelde fiyat değişmiş olabilir. */
  quoted: z
    .object({
      priceTRY,
      priceUnit: z.enum(['TOTAL', 'PER_TON']),
      vatIncluded: z.boolean().nullable(),
    })
    .optional(),
  durationSec: z.number().nonnegative(),
  costTRY: z.number().nonnegative().default(0),
  transcript: z
    .array(
      z.object({
        speaker: z.enum(['agent', 'customer', 'system']),
        text: z.string(),
        at: z.string().datetime(),
        latencyMs: z.number().nonnegative().optional(),
      }),
    )
    .default([]),
});
export type FreightFinalize = z.infer<typeof FreightFinalizeSchema>;
