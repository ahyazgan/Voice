// =============================================================================
// freight/callback.ts — "YARIN ÖĞLEDEN SONRA ARAYIN" → TARİH/SAAT. Saf.
// =============================================================================
// Emin olunmayan ifade (ör. "müsait olunca", "5'ten önce") null döner: yanlış saatte
// aramaktansa panelde uyarı çıkar. Arama saatleri sınırı planCall'da uygulanır.
// =============================================================================

import { atZonedTime, zonedParts } from '../scheduling/callWindow.js';

const NUMBERS: Record<string, number> = {
  bir: 1, iki: 2, üç: 3, dört: 4, beş: 5, altı: 6, yedi: 7, sekiz: 8, dokuz: 9, on: 10, 'on bir': 11, 'on iki': 12,
  'on beş': 15, yirmi: 20, otuz: 30, kırk: 40, 'kırk beş': 45,
};
const NUM = `(?:\\d{1,3}|${Object.keys(NUMBERS).sort((a, b) => b.length - a.length).join('|')})`;
const MONTHS = ['ocak', 'şubat', 'mart', 'nisan', 'mayıs', 'haziran', 'temmuz', 'ağustos', 'eylül', 'ekim', 'kasım', 'aralık'];
/** ISO gün no. Uzun adlar önce: "pazartesi" "pazar" sanılmasın. */
const WEEKDAYS: [string, number][] = [
  ['pazartesi', 1], ['cumartesi', 6], ['salı', 2], ['çarşamba', 3], ['perşembe', 4], ['cuma', 5], ['pazar', 7],
];
/** Yalnızca günün bölümü söylendiyse aranacak dakika. Sıra önemli. */
const PERIODS: [RegExp, number][] = [
  [/öğleden önce/, 10 * 60 + 30], [/öğleden sonra|ikindi/, 14 * 60], [/öğle/, 12 * 60 + 30], [/akşamüst|akşam üst/, 17 * 60],
  [/akşam/, 18 * 60], [/sabah/, 9 * 60 + 30],
];
const MAX_DAYS = 14;

const num = (s: string): number => NUMBERS[s] ?? Number(s);
/** Kelime sınırı: \b Türkçe harflerde çalışmaz. */
const re = (body: string): RegExp => new RegExp(`(?<![\\p{L}\\d])(?:${body})(?![\\p{L}\\d])`, 'u');

export function parseCallback(text: string | undefined, now: Date, timeZone: string): Date | null {
  if (!text) return null;
  const t = text.toLocaleLowerCase('tr-TR').replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim();
  if (re('kadar|hafta sonu|değil').test(t) || (re('önce').test(t) && !/öğleden önce/.test(t))) return null;
  const today = zonedParts(now, timeZone);

  // --- "2 saat sonra", "yarım saate", "birazdan" ---
  if (re('birazdan|biraz sonra|az sonra').test(t)) return new Date(now.getTime() + 30 * 60_000);
  const rel = t.match(re(`(yarım|${NUM})( buçuk)? (dakika|dk|saat|gün)(?: (?:sonra|içinde)|[ae])`));
  let day: number | null = null;
  if (rel) {
    const n = (rel[1] === 'yarım' ? 0.5 : num(rel[1]!)) + (rel[2] ? 0.5 : 0);
    if (rel[3] !== 'gün') return new Date(now.getTime() + n * (rel[3] === 'saat' ? 60 : 1) * 60_000);
    day = Math.round(n);
  }

  // --- Gün ---
  const iso = t.match(/(?<!\d)(\d{4})-(\d{2})-(\d{2})/);
  const monthDay = t.match(re(`(\\d{1,2}) (${MONTHS.join('|')})(?:'?[dt]?[aeıiuü]n?)?`));
  const weekday = WEEKDAYS.find(([name]) => re(`${name}(?:'?(?:y?[ae]|[dt][ae]n?)| günü)?`).test(t));
  const nextWeek = re('haftaya|(?:gelecek|önümüzdeki) hafta').test(t);
  const diffDays = (y: number, m: number, d: number): number =>
    Math.round((Date.UTC(y, m - 1, d) - Date.parse(today.isoDate)) / 86_400_000);
  if (iso) day = diffDays(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  else if (monthDay) {
    const year = Number(today.isoDate.slice(0, 4));
    const month = MONTHS.indexOf(monthDay[2]!) + 1;
    day = diffDays(year, month, Number(monthDay[1]));
    if (day < 0) day = diffDays(year + 1, month, Number(monthDay[1]));
  } else if (/\d[./]\d{1,2}[./]\d/.test(t)) return null;
  else if (re("yarından sonra|yarın değil|öbür gün|ertesi gün").test(t)) day = 2;
  else if (re("yarın(?:'?a)?").test(t)) day = 1;
  else if (re('bugün').test(t)) day = 0;
  else if (weekday) {
    day = (weekday[1] - today.isoWeekday + 7) % 7;
    if (nextWeek) day = weekday[1] - today.isoWeekday + 7;
    else if (day === 0) day = 7; // bugünün adını söyleyen "bugün" derdi
  } else if (nextWeek) day = 7;

  // --- Saat ---
  const rest = iso ? t.replace(iso[0], ' ') : monthDay ? t.replace(monthDay[0], ' ') : rel ? t.replace(rel[0], ' ') : t;
  const clock = rest.match(/(?<!\d)(\d{1,2})[:.](\d{2})(?!\d)/);
  const spoken =
    rest.match(re(`saat (${NUM})( buçuk)?(?:'?(?:[dt][ae]n?|y?[ae]))?`)) ??
    rest.match(re(`(${NUM})( buçuk)?(?:'?(?:[dt][ae]n?|y?[ae])| gibi| civarı| sularında)`)) ??
    rest.match(/(?<=\p{L} )(\d{1,2})()$/u); // "yarın sabah 8"
  const period = PERIODS.find(([p]) => p.test(rest));
  let minutes: number | null = null;
  if (clock || spoken) {
    let h = clock ? Number(clock[1]) : num(spoken![1]!);
    const m = clock ? Number(clock[2]) : spoken![2] ? 30 : 0;
    if (h > 23 || m > 59) return null;
    const morning = /sabah|öğleden önce/.test(rest);
    const evening = /akşam|öğleden sonra/.test(rest);
    // "Üçte arayın" 15:00'tir; gece üçte kimse aranmak istemez.
    if (h < 12 && !morning && (evening || (h >= 1 && h <= 7))) h += 12;
    minutes = h * 60 + m;
  } else if (period) minutes = period[1];

  if (day === null && minutes === null) return null;
  if (day !== null && (day < 0 || day > MAX_DAYS)) return null;
  if (day === 0 && minutes === null) return new Date(now.getTime() + 2 * 3_600_000);

  const at = atZonedTime(now, timeZone, day ?? 0, minutes ?? 10 * 60);
  if (at > now) return at;
  // "Saat 10'da" denmiş ama 10 geçmiş → yarın 10. Gün açıkça söylendiyse tahmin etme.
  return day === null ? atZonedTime(now, timeZone, 1, minutes!) : null;
}
