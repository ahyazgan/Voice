// =============================================================================
// phoneNormalize.test.ts — normalizePhoneE164 (telefon = borçlu kimliği)
// =============================================================================
import { describe, it, expect } from 'vitest';
import { normalizePhoneE164 } from '@voice/shared';

describe('normalizePhoneE164', () => {
  it.each([
    ['+905551112233', '+905551112233'],
    ['+90 555 111 22 33', '+905551112233'],
    ['+90-555-111-22-33', '+905551112233'],
    ['00905551112233', '+905551112233'],
    ['0090 555 111 22 33', '+905551112233'],
    ['05551112233', '+905551112233'], // TR yerel: 0 + 10 hane
    ['0555 111 22 33', '+905551112233'],
    ['5551112233', '+905551112233'], // TR yerel: çıplak 10 hane (mobil)
    ['2121234567', '+902121234567'], // TR yerel: çıplak 10 hane (sabit hat)
    ['905551112233', '+905551112233'], // ülke kodlu, + eksik
    ['+14155552671', '+14155552671'], // uluslararası, + ile
  ])('%s → %s', (input, expected) => {
    expect(normalizePhoneE164(input)).toBe(expected);
  });

  it.each([
    [''],
    ['   '],
    ['telefon-değil'],
    ['+0555111223'], // ülke kodu 0 ile başlayamaz
    ['+1234567'], // çok kısa (7 hane)
    ['+1234567890123456'], // çok uzun (16 hane)
    ['123456789'], // çıplak 9 hane: hangi ülke? BELİRSİZ
    ['15551234567'], // çıplak 11 hane, 0'sız: belirsiz (ABD mi TR yazım hatası mı?)
    ['555 111 22'], // eksik hane
  ])('%s → null (reddedilir)', (input) => {
    expect(normalizePhoneE164(input)).toBeNull();
  });
});
