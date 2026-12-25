const E164 = /^\+[1-9]\d{7,14}$/;
const INDIAN_MOBILE = /^[6-9]\d{9}$/;

/**
 * Normalizes user input to an E.164 number. Indian numbers may be entered without the
 * country code ("98765 43210", "098765 43210", "919876543210"); other countries need a
 * leading "+" or "00" and the country code. Returns null when the number is not valid.
 */
export function normalizeWhatsAppNumber(input, { defaultCountry = 'IN' } = {}) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 32 || /[^\d\s()+.-]/.test(trimmed)) return null;
  let digits = trimmed.replace(/[\s().-]/g, '');
  if (digits.indexOf('+') > 0 || (digits.match(/\+/g) ?? []).length > 1) return null;
  let international = false;
  if (digits.startsWith('+')) {
    international = true;
    digits = digits.slice(1);
  } else if (digits.startsWith('00')) {
    international = true;
    digits = digits.slice(2);
  }
  if (!/^\d+$/.test(digits)) return null;

  if (!international) {
    if (defaultCountry !== 'IN') return null;
    if (INDIAN_MOBILE.test(digits)) digits = `91${digits}`;
    else if (digits.length === 11 && digits.startsWith('0') && INDIAN_MOBILE.test(digits.slice(1))) digits = `91${digits.slice(1)}`;
    else if (!(digits.length === 12 && digits.startsWith('91'))) return null;
  }
  const candidate = `+${digits}`;
  if (!E164.test(candidate)) return null;
  // Indian numbers: WhatsApp alerts go to mobiles, which are 10 digits starting 6-9.
  if (candidate.startsWith('+91') && !INDIAN_MOBILE.test(candidate.slice(3))) return null;
  return candidate;
}

/** Masks a phone number for logs and API responses: "+91******3210". */
export function maskPhone(phone) {
  if (typeof phone !== 'string' || phone.length < 6) return '[redacted]';
  const plus = phone.startsWith('+') ? '+' : '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 6) return '[redacted]';
  const countryLength = digits.startsWith('91') || digits.length > 11 ? 2 : 1;
  return `${plus}${digits.slice(0, countryLength)}${'*'.repeat(digits.length - countryLength - 4)}${digits.slice(-4)}`;
}
