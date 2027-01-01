// =============================================================================
// freight/priceGuard.ts — ROBOT YETKİSİZ FİYAT SÖYLEYEMEZ
// =============================================================================
// Talimat ("fiyat verme") tek başına güvence değildir; yapay zekâ yine de rakam
// uydurabilir. Bu katman, söylenecek cümlede geçen HER para tutarını denetler:
// izinli kümede (onaylı fiyat / karşı tarafın kendi söylediği) yoksa cümle atılır.
// =============================================================================

const UNITS: Record<string, number> = {
  bir: 1, iki: 2, üç: 3, dört: 4, beş: 5, altı: 6, yedi: 7, sekiz: 8, dokuz: 9,
  on: 10, yirmi: 20, otuz: 30, kırk: 40, elli: 50, altmış: 60, yetmiş: 70, seksen: 80, doksan: 90,
};
const SCALES: Record<string, number> = { yüz: 100, bin: 1000, milyon: 1_000_000 };
const CURRENCY = /^(tl|lira|liraya|liradan|lirayı|liralık|₺|try)$/;
// "25 bin litre" para değildir.
const NOT_MONEY = /^(litre|lt|kilo|kg|kilogram|ton|km|kilometre|metre|metreküp|m3|adet|palet)/;

function parseDigits(token: string): number | null {
  if (!/^\d[\d.,]*$/.test(token)) return null;
  let s = token.replace(/[.,]$/, '');
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/** Metindeki para tutarlarını (tam TL) bulur: "170.000 TL", "170.000", "170 bin", "yüz yetmiş bin lira". */
export const moneyMentions = (text: string): number[] =>
  numberGroups(text).filter((g) => g.money).map((g) => g.value);

/** Birimsiz söylenen küçük sayıların "bin" karşılığı: "yüz yetmiş veririm" → 170000. */
export const bareThousands = (text: string): number[] =>
  numberGroups(text).filter((g) => g.bare && g.value >= 2 && g.value < 1000).map((g) => g.value * 1000);

function numberGroups(text: string): { value: number; money: boolean; bare: boolean }[] {
  const tokens = text
    .toLocaleLowerCase('tr-TR')
    .replace(/₺/g, ' ₺ ')
    .replace(/(\d)(tl|lira)/g, '$1 $2')
    .replace(/['’][a-zçğıöşü]+/g, '')
    .split(/[\s;:!?()"]+/)
    .map((t) => t.replace(/[.,]+$/, ''))
    .filter(Boolean);

  const found: { value: number; money: boolean; bare: boolean }[] = [];
  for (let i = 0; i < tokens.length; ) {
    let total = 0;
    let group = 0;
    let j = i;
    let sawBigScale = false;
    for (; j < tokens.length; j++) {
      const t = tokens[j]!;
      const digits = parseDigits(t);
      if (digits !== null) group += digits;
      else if (UNITS[t] !== undefined) group += UNITS[t]!;
      else if (t === 'yüz') group = group === 0 ? 100 : group * 100;
      else if (SCALES[t] !== undefined) {
        total += (group || 1) * SCALES[t]!;
        group = 0;
        sawBigScale = true;
      } else if (t === 'buçuk' && sawBigScale === false && group > 0) group += 0.5;
      else break;
    }
    if (j === i) {
      i++;
      continue;
    }
    const value = Math.round(total + group);
    const next = tokens[j] ?? '';
    // "₺170.000" yazımı: sembol önde olabilir.
    const prevCurrency = i > 0 && tokens[i - 1] === '₺';
    const unitless = !NOT_MONEY.test(next);
    // "170.000 olur mu" para birimi söylenmese de tutardır.
    const dotted = j === i + 1 && /^\d{1,3}(\.\d{3})+$/.test(tokens[i]!);
    const money = CURRENCY.test(next) || prevCurrency || ((sawBigScale || dotted) && unitless);
    if (value > 0) found.push({ value, money, bare: !money && unitless });
    i = j;
  }
  return found;
}

/** Cümledeki tüm tutarlar izinli mi? */
export function pricesAllowed(say: string, allowed: Iterable<number | null | undefined>): boolean {
  const set = new Set([...allowed].filter((n): n is number => typeof n === 'number'));
  return moneyMentions(say).every((n) => set.has(n));
}
