// freight/validate.ts — telefonda en çok yanlış duyulan bilgilerin kontrolü. Saf.

import { normalizePhoneE164, normalizePlate, type FreightFieldKey, type FreightFields } from '@voice/shared';

/** Aynı bilgi bu kadar reddedildiyse ısrar etme (yabancı plaka vb.); söyleneni olduğu gibi al. */
const MAX_REJECT = 2;

export function checkFields(
  merged: FreightFields,
  fresh: FreightFields,
  rejected: Map<FreightFieldKey, number>,
): { fields: FreightFields; question?: string } {
  const fields = { ...merged };
  let question: string | undefined;

  const reject = (key: FreightFieldKey, ask: string): void => {
    const n = rejected.get(key) ?? 0;
    if (n >= MAX_REJECT) return;
    rejected.set(key, n + 1);
    delete fields[key];
    question ??= ask;
  };

  if (fresh.plate) {
    const p = normalizePlate(fresh.plate);
    if (p) fields.plate = p;
    else reject('plate', 'Plakayı tam anlayamadım. İl kodundan başlayarak tekrar söyler misiniz?');
  }
  if (fresh.driverPhone) {
    const p = normalizePhoneE164(fresh.driverPhone);
    if (p?.startsWith('+90') && p.length === 13) fields.driverPhone = `0${p.slice(3)}`;
    else reject('driverPhone', 'Telefon numarasını eksik almış olabilirim. Baştan tekrar söyler misiniz?');
  }
  // "Yüz yetmiş veririm" = 170 bin. Toplam fiyat bin liranın altındaysa mutlaka sor.
  if (fields.priceTRY && fields.priceUnit === 'TOTAL' && fields.priceTRY < 1000) {
    reject('priceTRY', `Fiyatı doğru anlamak istiyorum. ${fields.priceTRY} bin TL mi demek istediniz?`);
  }
  return question ? { fields, question } : { fields };
}
