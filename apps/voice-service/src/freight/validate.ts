// freight/validate.ts — telefonda en çok yanlış duyulan bilgilerin kontrolü. Saf.

import { normalizePhoneE164, normalizePlate, type FreightFieldKey, type FreightFields } from '@voice/shared';

/** Ton başı 50 bin TL'den fazla ya da koca yük 5 bin TL'den az olmaz: birim karışmıştır. */
const PER_TON_MAX = 50_000;
const TOTAL_MIN = 5_000;

/** Aynı bilgi bu kadar reddedildiyse ısrar etme (yabancı plaka vb.); söyleneni olduğu gibi al. */
const MAX_REJECT = 2;

export function checkFields(
  merged: FreightFields,
  fresh: FreightFields,
  rejected: Map<FreightFieldKey, number>,
): { fields: FreightFields; question?: string } {
  const fields = { ...merged };
  let question: string | undefined;

  const reject = (key: FreightFieldKey, ask: string, max = MAX_REJECT): void => {
    const n = rejected.get(key) ?? 0;
    if (n >= max) return;
    rejected.set(key, n + 1);
    delete fields[key];
    question ??= ask;
  };

  if (fresh.plate) {
    const p = normalizePlate(fresh.plate);
    if (p) fields.plate = p;
    else reject('plate', 'Plakayı tam anlayamadım. İl kodundan başlayarak tekrar söyler misiniz?');
  }
  for (const key of ['driverPhone', 'callbackPhone'] as const) {
    if (!fresh[key]) continue;
    const p = normalizePhoneE164(fresh[key]);
    if (p?.startsWith('+90') && p.length === 13) fields[key] = `0${p.slice(3)}`;
    else reject(key, 'Telefon numarasını eksik almış olabilirim. Baştan tekrar söyler misiniz?');
  }
  // "Yüz yetmiş veririm" = 170 bin. Toplam fiyat bin liranın altındaysa mutlaka sor.
  if (fields.priceTRY && fields.priceUnit === 'TOTAL' && fields.priceTRY < 1000) {
    reject('priceTRY', `Fiyatı doğru anlamak istiyorum. ${fields.priceTRY} bin TL mi demek istediniz?`);
  } else if (
    fields.priceTRY &&
    ((fields.priceUnit === 'PER_TON' && fields.priceTRY > PER_TON_MAX) ||
      (fields.priceUnit === 'TOTAL' && fields.priceTRY < TOTAL_MIN))
  ) {
    // Bir kez sor; aynı cevap gelirse kabul et (kısa mesafe işi olabilir).
    reject('priceUnit', `Yanlış not almayayım: ${fields.priceTRY.toLocaleString('tr-TR')} TL işin toplamı mı, yoksa ton başı mı?`, 1);
  }
  return question ? { fields, question } : { fields };
}
