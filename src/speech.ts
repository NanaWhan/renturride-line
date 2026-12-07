const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const pad = (n: number) => String(n).padStart(2, '0');

export function spokenDateTime(value: string | Date, withYear = false): string {
  const d = typeof value === 'string' ? new Date(value) : value;
  const date = `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return withYear ? `${date} ${d.getUTCFullYear()}, ${time}` : `${date} ${time}`;
}

export function forSpeech(text: string): string {
  return text.replace(/[*#`•]/g, '').replace(/_/g, ' ');
}
