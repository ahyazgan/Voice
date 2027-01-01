import { describe, expect, it } from 'vitest';
import { parseCallback } from '../callback.js';

const TZ = 'Europe/Istanbul';
const NOW = new Date('2026-12-30T09:00:00Z'); // Çarşamba 12:00 (TR)
const tr = (d: Date | null): string | null =>
  d && new Date(d.getTime() + 3 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');

describe('"ne zaman arayalım" cevabı', () => {
  it.each([
    ['2 saat sonra', '2026-12-30 14:00'],
    ['yarım saate', '2026-12-30 12:30'],
    ['bir buçuk saat sonra arayın', '2026-12-30 13:30'],
    ['birazdan', '2026-12-30 12:30'],
    ['bugün 15:30', '2026-12-30 15:30'],
    ['saat üçte', '2026-12-30 15:00'],
    ['üç buçukta', '2026-12-30 15:30'],
    ["saat 4'te", '2026-12-30 16:00'],
    ['saat 5 gibi', '2026-12-30 17:00'],
    ["3'ten sonra", '2026-12-30 15:00'],
    ['öğleden sonra', '2026-12-30 14:00'],
    ['akşam altıda', '2026-12-30 18:00'],
    ['yarın', '2026-12-31 10:00'],
    ['yarın sabah', '2026-12-31 09:30'],
    ['yarın sabah 8', '2026-12-31 08:00'],
    ['yarın 14', '2026-12-31 14:00'],
    ['yarın sabah saat sekizde', '2026-12-31 08:00'],
    ['yarın öğleden sonra saat 2', '2026-12-31 14:00'],
    ['saat 10:00', '2026-12-31 10:00'], // bugün 10 geçti
    ['sabah', '2026-12-31 09:30'],
    ['cuma 11:00', '2027-01-01 11:00'],
    ['cumaya', '2027-01-01 10:00'],
    ['cumartesi', '2027-01-02 10:00'],
    ['pazartesi günü öğleden önce', '2027-01-04 10:30'],
    ['haftaya salı', '2027-01-05 10:00'],
    ['iki gün sonra', '2027-01-01 10:00'],
    ["5 Ocak saat 10'da", '2027-01-05 10:00'],
    ['2027-01-04 10:00', '2027-01-04 10:00'],
  ])('%s → %s', (text, want) => expect(tr(parseCallback(text, NOW, TZ))).toBe(want));

  it.each([
    'müsait olunca', 'bir ara', 'sonra', '', "5'e kadar", "3'ten önce", 'hafta sonu', 'bugün 10:00', '31.12.2026', '20 Mart',
  ])('emin olunmayan ifade tahmin edilmez: %s', (text) => expect(parseCallback(text, NOW, TZ)).toBeNull());
});
