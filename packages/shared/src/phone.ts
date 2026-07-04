// =============================================================================
// phone.ts — Telefon numarası normalizasyonu (E.164, TR varsayılan ülke)
// =============================================================================
// Tek telefon = tek borçlu kimliği. KVKK taciz limiti telefon numarasına
// bağlıdır: aynı numaranın "+90 555…", "0555…", "90555…" gibi biçimlerle iki
// ayrı Debtor kaydı oluşturması günlük/haftalık limiti kayıt-başına bölerdi
// (taciz açığı). Bu yüzden HER giriş yolu (API create/bulk + panel CSV)
// buradan geçer ve DB'de Debtor.phoneE164 UNIQUE'tir.

/** Nihai kabul biçimi: '+' + 8-15 hane, ülke kodu sıfırla başlamaz. */
const E164_RE = /^\+[1-9]\d{7,14}$/;

/**
 * Serbest biçimli telefon girdisini E.164'e çevirir; çeviremezse null.
 * Ayraçlar (boşluk, tire, parantez, nokta) atılır. TR varsayılan ülkedir:
 *  - "+905551112233", "+90 555 111 22 33"  → +905551112233
 *  - "00905551112233"                       → +905551112233
 *  - "05551112233" (0 + 10 hane, TR yerel)  → +905551112233
 *  - "5551112233" / "2121234567" (10 hane)  → +905551112233 / +902121234567
 *  - "905551112233" (90 + 10 hane)          → +905551112233
 * Bunların dışındaki çıplak hane dizileri BELİRSİZDİR (hangi ülke?) → null;
 * uluslararası numara '+' veya '00' ile verilmelidir.
 */
export function normalizePhoneE164(raw: string): string | null {
  let s = raw.trim().replace(/[\s\-().]/g, '');
  if (!s) return null;

  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  if (s.startsWith('+')) return E164_RE.test(s) ? s : null;

  if (!/^\d+$/.test(s)) return null;
  if (s.length === 11 && s.startsWith('0')) s = `90${s.slice(1)}`; // 0XXXXXXXXXX → TR
  else if (s.length === 10 && !s.startsWith('0')) s = `90${s}`; // XXXXXXXXXX → TR
  else if (!(s.length === 12 && s.startsWith('90'))) return null; // yalnızca 90XXXXXXXXXX kabul

  const candidate = `+${s}`;
  return E164_RE.test(candidate) ? candidate : null;
}
