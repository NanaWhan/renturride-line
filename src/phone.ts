export function toE164(raw: string): string | null {
  if (raw.trim() === '' || raw.startsWith('client:')) return null;
  const compact = raw.replace(/[\s\-.()]/g, '');
  const local = /^0(\d{9})$/.exec(compact);
  if (local) return `+233${local[1]}`;
  const noPlus = /^233(\d{9})$/.exec(compact);
  if (noPlus) return `+233${noPlus[1]}`;
  if (compact.startsWith('+233')) return /^\+233\d{9}$/.test(compact) ? compact : null;
  return /^\+\d{8,15}$/.test(compact) ? compact : null;
}

const KEEP_DIGITS = 3;
const MIN_DIGITS_TO_SHOW = 7;
const E164_IN_TEXT = /\+[1-9]\d{7,14}/g;

export function maskPhone(raw: string): string {
  if (raw.startsWith('client:')) return raw;
  const digits = raw.replace(/\D/g, '').length;
  const visibleFrom = digits >= MIN_DIGITS_TO_SHOW ? digits - KEEP_DIGITS : digits;
  let seen = 0;
  return raw.replace(/\d/g, (digit) => (seen++ < visibleFrom ? '*' : digit));
}

export function maskPhonesIn(text: string): string {
  return text.replace(E164_IN_TEXT, maskPhone);
}
