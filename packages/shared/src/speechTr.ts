// =============================================================================
// speechTr.ts — TELEFONDA DOĞRU TÜRKÇE OKUNUŞ (nakliye)
// =============================================================================
// Ses motoruna rakam, kısaltma veya sembol GİTMEZ: her şey söyleneceği gibi
// yazılır. Böylece okunuş ses sağlayıcısına göre değişmez ve test edilebilir.
//   "41 ABC 123"       → "kırk bir, a be ce, yüz yirmi üç"
//   "0532 111 22 33"   → "sıfır beş yüz otuz iki, yüz on bir, yirmi iki, otuz üç"
//   "170.000 TL'ye"    → "yüz yetmiş bin liraya"
//   "24,5 ton + KDV"   → "yirmi dört buçuk ton artı ka de ve"
// =============================================================================

import { normalizeForTTS, turkishNumber } from './ttsNormalize.js';

const VOWELS = 'aeıioöuü';
const BACK = 'aıou';
const VOICELESS = 'fstkçşhp';
const MONTHS = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
const LETTERS: Record<string, string> = {
  A: 'a', B: 'be', C: 'ce', Ç: 'çe', D: 'de', E: 'e', F: 'fe', G: 'ge', H: 'he', I: 'ı', İ: 'i', J: 'je', K: 'ke', L: 'le',
  M: 'me', N: 'ne', O: 'o', Ö: 'ö', P: 'pe', R: 're', S: 'se', Ş: 'şe', T: 'te', U: 'u', Ü: 'ü', V: 've', Y: 'ye', Z: 'ze',
};
const lower = (s: string): string => s.toLocaleLowerCase('tr-TR');

function lastVowel(word: string): string {
  const w = lower(word);
  for (let i = w.length - 1; i >= 0; i--) if (VOWELS.includes(w[i]!)) return w[i]!;
  return 'e';
}

// "Ambarlı Limanı'NDAN", "Aliağa Tesisi'NE": iyelik ekli yer adları araya n alır.
const POSSESSIVE = /(limanı|tesisi|tesisleri|fabrikası|sitesi|bölgesi|terminali|deposu|şantiyesi|merkezi|köyü|mahallesi|caddesi|yolu|rafinerisi|santrali|havalimanı|istasyonu|ocağı|madeni)$/;

export type TrCase = 'dan' | 'a' | 'da';

/** Ek getirir: ("Ankara","a") → "Ankara'ya", ("Körfez","dan") → "Körfez'den", ("Uşak","dan") → "Uşak'tan". */
export function withCase(word: string, kase: TrCase, apostrophe = "'"): string {
  const w = lower(word.trim());
  const last = w.at(-1) ?? '';
  const v = BACK.includes(lastVowel(w)) ? 'a' : 'e';
  const n = POSSESSIVE.test(w);
  if (kase === 'a') {
    const buffer = n ? 'n' : VOWELS.includes(last) ? 'y' : '';
    return `${word.trim()}${apostrophe}${buffer}${v}`;
  }
  const d = n ? 'nd' : VOICELESS.includes(last) ? 't' : 'd';
  return `${word.trim()}${apostrophe}${d}${v}${kase === 'dan' ? 'n' : ''}`;
}

/** "Körfez, Kocaeli" / "Körfez/Kocaeli" / "Körfez (Kocaeli)" → "Kocaeli Körfez" (Türkçe söyleniş sırası). */
export function spokenPlace(place: string): string {
  const parts = place.replace(/[()]/g, ',').split(/[,/]/).map((p) => p.trim()).filter(Boolean);
  return [...new Set(parts)].reverse().join(' ');
}

/** ("Körfez, Kocaeli","Ankara") → "Kocaeli Körfez'den Ankara'ya". */
export function spokenRoute(from: string, to: string): string {
  return `${withCase(spokenPlace(from), 'dan')} ${withCase(spokenPlace(to), 'a')}`;
}

/** Baştaki sıfırları yutmadan sayı grubu okur: "05" → "sıfır beş", "007" → "sıfır sıfır yedi". */
function readGroup(g: string): string {
  const zeros = g.match(/^0*/)![0].length;
  const rest = g.slice(zeros);
  return [...Array<string>(zeros).fill('sıfır'), ...(rest ? [turkishNumber(Number(rest))] : [])].join(' ');
}

export function spokenPhone(digits10: string): string {
  const g = [digits10.slice(0, 3), digits10.slice(3, 6), digits10.slice(6, 8), digits10.slice(8, 10)];
  return `sıfır ${g.map(readGroup).join(', ')}`;
}

export const PLATE_RE = /(?<![\p{L}\d])(0[1-9]|[1-7]\d|8[01])\s?([A-PR-VYZ]{1,3})\s?(\d{2,5})(?![\p{L}\d])/u;

/** Türk plakasını doğrular ve "41 ABC 123" biçimine getirir; geçersizse null. */
export function normalizePlate(raw: string): string | null {
  const s = raw.toLocaleUpperCase('tr-TR').replace(/İ/g, 'I').replace(/[\s.\-]/g, '');
  const m = s.match(/^(0[1-9]|[1-7]\d|8[01])([A-PR-VYZ]{1,3})(\d{2,5})$/);
  return m ? `${m[1]} ${m[2]} ${m[3]}` : null;
}

const spokenPlate = (il: string, harf: string, no: string): string =>
  `${readGroup(il)}, ${[...harf].map((h) => LETTERS[h] ?? h).join(' ')}, ${readGroup(no)}`;

function spokenClock(h: number, m: number, evening: boolean): string {
  const hour = evening && h > 12 ? h - 12 : h;
  const base = hour === 0 && m === 0 ? 'gece yarısı' : turkishNumber(hour);
  if (m === 0) return base;
  return m === 30 && hour !== 0 ? `${base} buçuk` : `${base} ${turkishNumber(m)}`;
}

/** Sayı/kısaltma sonundaki kesme işaretli eki, okunan kelimeye uydurarak bitiştirir. */
function attachSuffix(spoken: string, suffix: string): string {
  const s = lower(suffix);
  const word = spoken.split(' ').at(-1)!;
  if (/^[dt][ae]n$/.test(s)) return withCase(spoken, 'dan', '');
  if (/^[dt][ae]$/.test(s)) return withCase(spoken, 'da', '');
  if (/^y?[ae]$/.test(s)) return withCase(spoken === 'dört' ? 'dörd' : spoken, 'a', '');
  if (word === 'dört' && /^[üu]nc[üu]$/.test(s)) return `${spoken.slice(0, -1)}düncü`;
  // Diğer ekler: ünlüleri kelimenin kalınlığına uydur (TL'nin → liranın).
  const back = BACK.includes(lastVowel(spoken));
  const fixed = back ? s.replace(/e/g, 'a').replace(/i/g, 'ı').replace(/ü/g, 'u') : s;
  return spoken + fixed;
}

const ABBR: [RegExp, string][] = [
  [/KDV/g, 'ka de ve'], [/ADR/g, 'a de re'], [/SRC/g, 'se re ce'], [/İYS/g, 'i ye se'], [/GPS/g, 'ci pi es'],
  [/TIR/g, 'tır'], [/OSB/g, 'organize sanayi bölgesi'], [/TEM/g, 'tem'],
];
const UNITS: [RegExp, string][] = [
  [/(?<=\d)\s?km\b/gi, ' kilometre'], [/(?<=\d)\s?kg\b/gi, ' kilo'], [/(?<=\d)\s?(?:m³|m3)(?![\p{L}\d])/giu, ' metreküp'],
  [/(?<=\d)\s?(?:lt|L)\b\.?/g, ' litre'], [/(?<=\d)\s?tn\b/gi, ' ton'],
  [/Ltd\.?\s*Şti\.?/g, 'Limited Şirketi'], [/A\.\s?Ş\.?(?=\s|$|,)/g, 'Anonim Şirketi'],
  [/\bMah\.(?=\s|$)/g, 'Mahallesi'], [/\bCad\.(?=\s|$)/g, 'Caddesi'], [/\bSok\.(?=\s|$)/g, 'Sokak'], [/\bNo\s?:\s?(?=\d)/gi, 'numara '],
];
const SFX = "(?:['’]([a-zçğıöşü]+))?";

/** Metni telefonda söyleneceği hale getirir. Çıktıda rakam ve kısaltma kalmaz. */
export function speakTR(text: string): string {
  let s = text
    .replace(/[*_#`~>|]|\p{Extended_Pictographic}|\uFE0F/gu, '')
    .replace(/\s*&\s*/g, ' ve ')
    .replace(/\s*\+\s*(?=KDV)/g, ' artı ');

  // Telefon: +90/0 ile başlayan, arada boşluk/tire/parantez olabilen 10 hane.
  s = s.replace(/(?<!\d)(?:\+?90[\s-]?|0)\(?([2-5]\d{2})\)?[\s-]?(\d{3})[\s-]?(\d{2})[\s-]?(\d{2})(?!\d)/g,
    (_m, a, b, c, d) => spokenPhone(`${a}${b}${c}${d}`));
  s = s.replace(new RegExp(PLATE_RE.source, 'gu'), (_m, il, harf, no) => spokenPlate(il, harf, no));

  // Tarih: 31.12.2026, 31/12/2026, 2026-12-31
  s = s.replace(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g, '$3.$2.$1');
  s = s.replace(/(?<!\d)([0-2]?\d|3[01])[./](0?[1-9]|1[0-2])[./](?:20)?\d{2}(?!\d)/g,
    (_m, d, mo) => `${turkishNumber(Number(d))} ${MONTHS[Number(mo) - 1]}`);

  // Saat: "akşam 18:00" → "akşam altı", "09:30" → "dokuz buçuk"; "saat 07.30" da kabul.
  s = s.replace(new RegExp(`(akşam |öğleden sonra |gece )?(saat )?(?<![\\d.])([01]?\\d|2[0-3])([:.])([0-5]\\d)(?![\\d:]|\\s?(?:TL|₺|lira|ton|bin))${SFX}`, 'gi'),
    (m, eve, saat, h, sep, mi, sfx) => {
      if (sep === '.' && !saat && !sfx) return m; // "12.50" para/ölçü olabilir
      const spoken = spokenClock(Number(h), Number(mi), !!eve);
      return `${eve ?? ''}${saat ?? ''}${sfx ? attachSuffix(spoken, sfx) : spoken}`;
    });

  // "170 bin TL'ye", "170.000 TL"
  s = s.replace(new RegExp(`(\\d[\\d.]*(?:,\\d+)?)\\s*(bin|milyon)?\\s*(?:TL|₺)(?![\\p{L}])${SFX}`, 'gu'), (_m, n, scale, sfx) => {
    const lira = sfx ? attachSuffix('lira', sfx) : 'lira';
    if (scale) return `${n} ${scale} ${lira}`;
    return normalizeForTTS(`${n} TL`).replace(/lira(?=$)/, lira);
  });

  s = s.replace(/%\s?(\d+)/g, (_m, n) => `yüzde ${turkishNumber(Number(n))}`);
  s = s.replace(/\b([EDO])-?(\d{1,3})\b(?!\s?(?:TL|₺))/g, (_m, l, n) => `${LETTERS[l]} ${turkishNumber(Number(n))}`);
  for (const [re, to] of UNITS) s = s.replace(re, to);
  for (const [re, to] of ABBR) {
    s = s.replace(new RegExp(`(?<![\\p{L}])${re.source}(?![\\p{L}])${SFX}`, 'gu'), (_m, sfx) => (sfx ? attachSuffix(to, sfx) : to));
  }

  // Kalan sayılar: "25.000", "24,5", "3'üncü", "007"
  s = s.replace(new RegExp(`(?<![\\d])(\\d{1,3}(?:\\.\\d{3})+|\\d+)(?:,(\\d+))?${SFX}`, 'g'), (_m, int, dec, sfx) => {
    const raw = int.replace(/\./g, '');
    const whole = raw.length > 1 && raw.startsWith('0') ? readGroup(raw) : turkishNumber(Number(raw));
    const spoken = dec === undefined || /^0+$/.test(dec) ? whole : dec === '5' ? (raw === '0' ? 'yarım' : `${whole} buçuk`) : `${whole} virgül ${readGroup(dec)}`;
    return sfx ? attachSuffix(spoken, sfx) : spoken;
  });

  // Formdan BÜYÜK HARF gelen isim/yer: ses motoru harf harf okumasın.
  s = s.replace(/(?<!\p{L})\p{Lu}{4,}(?!\p{L})/gu, (w) => w[0] + lower(w.slice(1)));
  return s
    .replace(/\s*[–—]\s*|\s+-\s+/g, ', ')
    .replace(/\s*\(([^)]*)\)/g, ', $1')
    .replace(/(\p{L})\/(\p{L})/gu, '$1 $2')
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/([,.!?])\1+/g, '$1')
    .replace(/,([.!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
