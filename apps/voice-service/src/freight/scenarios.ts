// =============================================================================
// freight/scenarios.ts — NAKLİYE SENARYOLARI (robotun işi burada tanımlı)
// =============================================================================
// Yeni bir iş öğretmek = buraya bir senaryo eklemek: açılış cümlesi, görev
// metni, ZORUNLU bilgiler ve izin verilen sinyaller. Motor (engine.ts) değişmez.
// =============================================================================

import type {
  FreightCallContext,
  FreightFieldKey,
  FreightFields,
  FreightLoadBrief,
  FreightScenario,
  FreightSignal,
} from '@voice/shared';
import { spokenPlace, spokenRoute, withCase } from '@voice/shared';
import { env } from '../config.js';

export interface ScenarioDef {
  opening: (ctx: FreightCallContext) => string;
  task: string;
  /** Bu bilgiler alınmadan arama "tamamlandı" sayılmaz (kodla zorlanır). */
  required: (f: FreightFields, ctx: FreightCallContext) => readonly FreightFieldKey[];
  signals: readonly FreightSignal[];
  /** Kapanıştan önce geri okunan özet. */
  readback: (f: FreightFields, ctx: FreightCallContext) => string;
  closing: string;
}

export const companyName = (): string => env.FREIGHT_COMPANY_NAME || env.COMPANY_NAME;

const RECORDING = 'Görüşmemiz kayıt altına alınabilir.';
/**
 * Giden aramada açılış: kendini tanıt, kaydı bildir, SON cümlede kişiyi sor ve SUS.
 * İşin konusu ve fiyat, doğru kişiyle görüşüldüğü anlaşıldıktan sonra söylenir.
 */
const outboundOpening = (ctx: FreightCallContext): string =>
  (ctx.returnCall
    ? `Merhaba, ${companyName()}. Ben yapay zekâ asistanı ${env.AGENT_NAME}. ${RECORDING} Sizi bir nakliye işi için aramıştık. `
    : `Merhaba, iyi günler. Ben ${companyName()} adına arayan yapay zekâ asistanı ${env.AGENT_NAME}. ${RECORDING} `) +
  (ctx.contactName ? `${ctx.contactName} ile mi görüşüyorum?` : 'Kısa bir konu için müsait misiniz?');

const ALWAYS: readonly FreightSignal[] = [
  'CONTINUE', 'COMPLETE', 'CALLBACK', 'WRONG_PERSON', 'HUMAN', 'OPT_OUT', 'RECORDING_DECLINED',
];

export function routeText(load?: FreightLoadBrief | null): string {
  if (load?.pickup && load.dropoff) return spokenRoute(load.pickup, load.dropoff);
  if (load?.pickup) return `${withCase(spokenPlace(load.pickup), 'dan')} yapılacak`;
  return load?.dropoff ? `${withCase(spokenPlace(load.dropoff), 'a')} yapılacak` : '';
}

export function formatTL(n: number): string {
  return `${n.toLocaleString('tr-TR')} TL`;
}

export function priceText(price: number, unit?: string | null, vatIncluded?: boolean | null): string {
  return (
    (unit === 'PER_TON' ? 'ton başına ' : unit === 'TOTAL' ? 'toplam ' : '') +
    formatTL(price) +
    (vatIncluded === true ? ', KDV dahil' : vatIncluded === false ? ' artı KDV' : '')
  );
}

const intakeRequired: readonly FreightFieldKey[] = [
  'pickup', 'dropoff', 'cargoType', 'tonnageTon', 'loadDate', 'contactName',
];
const intakeReadback = (f: FreightFields): string =>
  `Bilgileri teyit edeyim: ${spokenRoute(f.pickup!, f.dropoff!)}, ` +
  `${f.tonnageTon!.toLocaleString('tr-TR')} ton ${f.cargoType}, yükleme zamanı ${f.loadDate}. Doğru mudur?`;

/** İzin sorusu en sona kalır: önce iş konuşulur. */
const withWhatsapp = (keys: readonly FreightFieldKey[], ctx: FreightCallContext): readonly FreightFieldKey[] =>
  ctx.askWhatsapp ? [...keys, 'whatsappOk'] : keys;

const INTAKE_TASK = `Müşterinin taşıtacağı yükü öğren: yükleme yeri (il + ilçe/tesis), boşaltma yeri, yükün
cinsi, tonajı, yükleme tarihi ve arayanın adı. Söylerse araç tipi, firma adı ve özel şartları da al.
FİYAT VERME: fiyat sorulursa "Nakliyecilerimizden fiyat alıp size döneceğiz" de. Tahmini rakam bile söyleme.`;

export const SCENARIOS: Record<FreightScenario, ScenarioDef> = {
  INBOUND: {
    opening: () =>
      `Merhaba, ${companyName()}. Ben yapay zekâ asistanı ${env.AGENT_NAME}. ${RECORDING} ` +
      `Yük mü taşıtmak istiyorsunuz, yoksa nakliyeci olarak mı arıyorsunuz?`,
    task: `Arayan bizi aradı. ÖNCE kim olduğunu anla ve callerRole alanını doldur:
- CUSTOMER (yük taşıtmak istiyor): ${INTAKE_TASK}
- CARRIER (nakliyeci, araç sahibi, iş arıyor): adını, araç tipini (tanker, silobas, lowbed, tır...),
  çalıştığı bölgeleri al. İşi olduğunda arayacağımızı söyle; iş garantisi verme.
- OTHER (ödeme, şikâyet, mevcut iş, başka konu): adını ve notunu (notes) al, yetkilinin döneceğini söyle.
  Mevcut bir yük veya ödeme hakkında bilgi UYDURMA; bilmediğini söyle.`,
    required: (f, ctx) => {
      // Numara gizliyse geri dönemeyiz: numarasını da sor (en sonda).
      const phone: readonly FreightFieldKey[] = ctx.phoneE164 ? [] : ['callbackPhone'];
      return f.callerRole === 'CUSTOMER'
        ? ['callerRole', ...intakeRequired, ...phone]
        : f.callerRole === 'CARRIER'
          ? ['callerRole', 'contactName', 'vehicleType', 'regions', ...phone]
          : f.callerRole === 'OTHER'
            ? ['callerRole', 'contactName', 'notes', ...phone]
            : ['callerRole'];
    },
    signals: ALWAYS,
    readback: (f) =>
      (f.callbackPhone ? `Size ${f.callbackPhone} numarasından ulaşacağız. ` : '') +
      (f.callerRole === 'CUSTOMER'
        ? intakeReadback(f)
        : f.callerRole === 'CARRIER'
          ? `Sizi ${f.contactName}, ${f.vehicleType}, çalıştığınız bölge ${f.regions} olarak not aldım. Doğru mudur?`
          : `Notunuzu şöyle aldım: ${f.notes}. Yetkilimize bu şekilde ileteyim mi?`),
    closing: 'Teşekkür ederim, bilgileri aldım. Yetkili arkadaşımız en kısa sürede size dönecek. İyi günler.',
  },

  CUSTOMER_INTAKE: {
    opening: outboundOpening,
    task: `Önce "Nakliye talebiniz için arıyorum" de. YÜK bölümünde dolu olan bilgileri tekrar sorma, teyit et;
eksikleri tamamla. ${INTAKE_TASK}
Talepten vazgeçtiyse NOT_INTERESTED.`,
    required: () => intakeRequired,
    signals: [...ALWAYS, 'NOT_INTERESTED'],
    readback: intakeReadback,
    closing: 'Teşekkür ederim, talebinizi aldım. Fiyatımızı en kısa sürede size ileteceğiz. İyi günler.',
  },

  CARRIER_OFFER: {
    opening: outboundOpening,
    task: `Nakliyeciye YÜK bölümündeki işi kısaca anlat ve gidip gidemeyeceğini sor. Gidebiliyorsa:
- fiyatını al (priceTRY tam TL; "170 bin" = 170000),
- fiyat TOPLAM mı TON BAŞI mı (priceUnit), KDV dahil mi hariç mi (vatIncluded),
- aracı ne zaman yüklemeye hazır (availableAt).
"Siz kaç veriyorsunuz" derse: "Sizin fiyatınızı alıp yetkilimize ileteceğim" de. Rakam önerme, pazarlık yapma,
başka nakliyecinin fiyatını veya müşterinin adını söyleme (bilmiyorsun). İşi verdiğimizi SÖYLEME; "değerlendirip
döneceğiz" de. Fiyat belirsizse ("yüz yetmiş" → 170 bin mi?) mutlaka netleştir. Gitmiyorsa NOT_INTERESTED.`,
    required: () => ['priceTRY', 'priceUnit', 'vatIncluded', 'availableAt'],
    signals: [...ALWAYS, 'NOT_INTERESTED'],
    readback: (f) =>
      `Teyit edeyim: fiyatınız ${priceText(f.priceTRY!, f.priceUnit, f.vatIncluded)}. ` +
      `Aracınız için ${f.availableAt} dediniz. Doğru mudur?`,
    closing: 'Teşekkür ederim, fiyatınızı yetkilimize iletiyorum. Uygun olursa size döneceğiz. Hayırlı işler.',
  },

  CUSTOMER_QUOTE: {
    opening: outboundOpening,
    task: `Doğru kişiyle görüştüğünü anlayınca ONAYLI FİYAT bölümündeki teklifi AYNEN söyle ve kabul edip etmediğini sor.
Kabul ederse accepted=true. Reddederse accepted=false ve NOT_INTERESTED.
İndirim isterse: pazarlık YAPMA, indirim sözü verme; ne düşündüğünü sor, rakamı counterOfferTRY alanına yaz ve
yetkiliye ileteceğini söyle.`,
    required: (_f, ctx) => withWhatsapp(['accepted'], ctx),
    signals: [...ALWAYS, 'NOT_INTERESTED'],
    readback: (_f, ctx) =>
      `Teyit edeyim: teklifimiz ${priceText(ctx.approvedPriceTRY!, ctx.approvedPriceUnit, ctx.approvedVatIncluded)}. ` +
      `Bu fiyatla onaylıyor musunuz?`,
    closing: 'Teşekkür ederim, onayınızı aldım. Yazılı teyit ve araç bilgisi için yetkilimiz size dönecek. İyi günler.',
  },

  CARRIER_CONFIRM: {
    opening: outboundOpening,
    task: `Önce verdiği fiyatın uygun bulunduğunu söyle. İş bu nakliyeciye verilmek isteniyor. Hâlâ gidebileceğini doğrula (accepted=true) ve plaka, şoför adı,
şoför telefonunu al. Plakayı ve telefonu harf/rakam eksiksiz yaz. Artık gidemiyorsa accepted=false ve NOT_INTERESTED.
Fiyatı değiştirmek isterse HUMAN.`,
    required: (_f, ctx) => withWhatsapp(['accepted', 'plate', 'driverName', 'driverPhone'], ctx),
    signals: [...ALWAYS, 'NOT_INTERESTED'],
    readback: (f) =>
      `Teyit edeyim: plaka ${f.plate}, şoför ${f.driverName}, telefon ${f.driverPhone}. Doğru mudur?`,
    closing: 'Teşekkür ederim, bilgileri aldım. Yükleme detaylarını yetkilimiz iletecek. Hayırlı yolculuklar.',
  },

  LOAD_TRACKING: {
    opening: outboundOpening,
    task: `Yükün durumunu öğren (trackingStatus): NOT_LOADED (yüklenmedi), LOADED (yüklendi, çıkmadı),
ON_ROAD (yolda), DELIVERED (teslim edildi), PROBLEM (arıza, kaza, bekleme, evrak sorunu).
Teslim edilmediyse nerede olduğunu (locationText) ve tahmini varışını (etaText) al. Sorun varsa notes alanına yaz.
Şoför araç kullanıyorsa KISA kes: "Müsait olunca arayalım" de, CALLBACK.`,
    required: (f) =>
      f.trackingStatus === 'DELIVERED'
        ? ['trackingStatus']
        : f.trackingStatus === 'PROBLEM'
          ? ['trackingStatus', 'locationText', 'notes']
          : ['trackingStatus', 'locationText', 'etaText'],
    signals: ALWAYS,
    readback: (f) =>
      f.trackingStatus === 'DELIVERED'
        ? 'Yükün teslim edildiğini not alıyorum. Doğru mudur?'
        : `Bulunduğunuz yeri ${f.locationText}${f.etaText ? `, tahmini varışınızı ${f.etaText}` : ''} olarak not aldım.` +
          `${f.notes ? ` Notunuz: ${f.notes}.` : ''} Doğru mudur?`,
    closing: 'Teşekkür ederim, bilgileri ilettim. Hayırlı yolculuklar.',
  },
};

/** Eksik bilgi için sorulacak kısa soru (yapay zekâ erken bitirmek isterse). */
export const QUESTIONS: Partial<Record<FreightFieldKey, string>> = {
  callerRole: 'Yük mü taşıtmak istiyorsunuz, yoksa nakliyeci misiniz?',
  contactName: 'Adınızı alabilir miyim?',
  callbackPhone: 'Numaranız görünmüyor. Size hangi numaradan ulaşalım?',
  cargoType: 'Yükün cinsi nedir?',
  vehicleType: 'Aracınızın tipi nedir?',
  tonnageTon: 'Yük kaç ton?',
  pickup: 'Yükleme nereden yapılacak?',
  dropoff: 'Boşaltma nereye olacak?',
  loadDate: 'Yükleme ne zaman yapılacak?',
  priceTRY: 'Bu iş için fiyatınız ne kadar olur?',
  priceUnit: 'Bu fiyat toplam mı, yoksa ton başı mı?',
  vatIncluded: 'Fiyatınıza KDV dahil mi, hariç mi?',
  availableAt: 'Aracınız ne zaman yüklemeye hazır olur?',
  accepted: 'Bu işi onaylıyor musunuz?',
  whatsappOk: 'Yazılı teyidi WhatsApp üzerinden göndermemizi ister misiniz?',
  plate: 'Araç plakasını alabilir miyim?',
  driverName: 'Şoförün adı nedir?',
  driverPhone: 'Şoförün telefon numarası nedir?',
  regions: 'Hangi bölgelerde çalışıyorsunuz?',
  trackingStatus: 'Yük şu an ne durumda; yüklendi mi, yolda mı?',
  locationText: 'Şu an neredesiniz?',
  etaText: 'Tahmini ne zaman varırsınız?',
  notes: 'Konuyu kısaca anlatır mısınız?',
};
