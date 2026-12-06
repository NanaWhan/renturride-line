export function toE164(raw: string): string | null {
  if (raw.trim() === '' || raw.startsWith('client:')) return null;
  const compact = raw.replace(/[\s\-.()]/g, '');
  const local = /^0(\d{9})$/.exec(compact);
  if (local) return `+233${local[1]}`;
  const noPlus = /^233(\d{9})$/.exec(compact);
  if (noPlus) return `+233${noPlus[1]}`;
  return /^\+\d{8,15}$/.test(compact) ? compact : null;
}
