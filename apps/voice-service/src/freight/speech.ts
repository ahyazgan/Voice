// =============================================================================
// freight/speech.ts — ROBOTUN AĞZINDAN ÇIKAN CÜMLENİN SON DENETİMİ
// =============================================================================
// Yapay zekâ bazen uzun konuşur, iki soruyu üst üste sorar, liste/emoji yazar ya
// da aynı cümleyi tekrarlar. Telefonda bunların hepsi amatör duyulur.
// =============================================================================

const MAX_CHARS = 260;
/** Kurumsal görüşmede yeri olmayan dolgu ve hitaplar. */
/** "bir şey", "her şey" dolgu değildir: silinirse cümle bozulur ("Başka bir var mı?"). */
const FILLERS =
  /(^|[\s,])(?:hı+m+|ı+ı+|yani şey|(?<!(?:^|[^\p{L}])(?:bir|her|hiçbir|başka|çok|aynı|bu|şu|o)\s)şey|abi|abicim|ağabey|canım|dostum|kanka|hocam|patron)(?=[\s,.!?]|$),?/giu;

export function splitSentences(text: string): string[] {
  // "170.000", "Şti." gibi noktalarda bölme: noktadan sonra boşluk + büyük harf ara.
  return text.split(/(?<=[.!?…])\s+(?=[\p{Lu}\d"“])/u).map((s) => s.trim()).filter(Boolean);
}

export function polishSay(raw: string, previousAgentLine?: string): string {
  let s = raw
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/[*_#`]|\p{Extended_Pictographic}|\uFE0F/gu, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(FILLERS, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/^[,.\s]+/, '')
    .trim();
  if (!s) return '';

  const all = splitSentences(s);
  // Tek seferde TEK soru: ilk sorudan sonrası bir sonraki tura kalır.
  const q = all.findIndex((x) => x.endsWith('?'));
  let kept = q >= 0 ? all.slice(0, q + 1) : all;
  // Uzunsa soruyu (veya son cümleyi) koru, öndekilerden sığanı al.
  const tail = kept.at(-1)!;
  const head: string[] = [];
  let len = tail.length;
  for (const x of kept.slice(0, -1)) {
    if (head.length >= 2 || len + x.length + 1 > MAX_CHARS) break;
    head.push(x);
    len += x.length + 1;
  }
  kept = [...head, tail];
  s = kept.join(' ');

  s = s[0]!.toLocaleUpperCase('tr-TR') + s.slice(1);
  if (!/[.!?…]$/.test(s)) s += '.';
  // Aynı cümleyi kelimesi kelimesine tekrarlamak "takılmış robot" hissi verir.
  if (previousAgentLine && s === previousAgentLine.trim() && s.endsWith('?')) return `Sizi tam anlayamadım. ${s}`;
  return s;
}
