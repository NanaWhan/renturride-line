import { notAGhanaMobile, toE164 } from './phone.js';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function spokenDay(d: Date): string {
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

export function spokenDateTime(value: string | Date, withYear = false): string {
  const d = typeof value === 'string' ? new Date(value) : value;
  const date = spokenDay(d);
  const time = spokenTime(d.getUTCHours(), d.getUTCMinutes());
  return withYear ? `${date} ${d.getUTCFullYear()}, ${time}` : `${date} at ${time}`;
}

const DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

export function spokenDigits(digits: string): string {
  return Array.from(digits.replace(/\D/g, ''), (d) => DIGITS[Number(d)]).join(' ');
}

export function spokenReference(reference: string): string {
  return Array.from(reference.replace(/[^a-z0-9]/gi, ''), (c) => DIGITS[Number(c)] ?? c.toUpperCase()).join(' ');
}

const DIGIT_WORDS = new Map([...DIGITS.map((word, i): [string, string] => [word, String(i)]), ['oh', '0']]);
const REPEATS = new Map([
  ['double', 2],
  ['triple', 3],
]);

export function digitsIn(text: string): string {
  let digits = '';
  let repeat = 1;
  for (const word of text.toLowerCase().match(/[a-z]+|\d/g) ?? []) {
    const times = REPEATS.get(word);
    if (times !== undefined) {
      repeat = times;
      continue;
    }
    digits += (DIGIT_WORDS.get(word) ?? (/\d/.test(word) ? word : '')).repeat(repeat);
    repeat = 1;
  }
  return digits;
}

const FILLERS = new Set(['um', 'uh', 'er', 'and', 'then', 'plus']);

function toPhone(digits: string): string | null {
  if (/^[25]\d{8}$/.test(digits)) return `+233${digits}`;
  const phone = toE164(digits);
  if (phone && notAGhanaMobile(phone)) return null;
  return phone ?? (/^[1-9]\d{10,14}$/.test(digits) ? `+${digits}` : null);
}

function isNumberWord(word: string): boolean {
  return /^\d$/.test(word) || DIGIT_WORDS.has(word) || REPEATS.has(word);
}

export function digitRunsIn(text: string): string[] {
  const runs: string[] = [];
  let run: string[] = [];
  const endRun = () => {
    if (run.length > 0) runs.push(digitsIn(run.join(' ')));
    run = [];
  };
  for (const sentence of text.toLowerCase().split(/[.!?]+(?=\s|$)/)) {
    const words = (sentence.match(/[a-z]+|\d/g) ?? []).filter((word) => !FILLERS.has(word));
    if (!words.every(isNumberWord)) endRun();
    for (const word of words) {
      if (isNumberWord(word)) run.push(word);
      else endRun();
    }
  }
  endRun();
  return runs;
}

export function phonesIn(text: string): string[] {
  return digitRunsIn(text).flatMap((digits) => toPhone(digits) ?? []);
}

const TEENS = ['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function numberWords(n: number): string {
  if (n < 10) return DIGITS[n] ?? String(n);
  if (n < 20) return TEENS[n - 10] ?? String(n);
  if (n < 100) return `${TENS[Math.floor(n / 10) - 2] ?? ''}${n % 10 ? `-${numberWords(n % 10)}` : ''}`;
  const [size, name] = n < 1000 ? [100, 'hundred'] : n < 1_000_000 ? [1000, 'thousand'] : [1_000_000, 'million'];
  const rest = n % size;
  const joiner = rest < 100 ? ' and ' : ' ';
  return `${numberWords(Math.floor(n / size))} ${name}${rest ? joiner + numberWords(rest) : ''}`;
}

export function spokenTime(hour: number, minute: number): string {
  if (minute === 0 && hour === 0) return 'midnight';
  if (minute === 0 && hour === 12) return 'twelve noon';
  const past = minute === 0 ? '' : ` ${minute < 10 ? 'oh ' : ''}${numberWords(minute)}`;
  return `${numberWords(hour % 12 || 12)}${past} ${hour < 12 ? 'AM' : 'PM'}`;
}

export function spokenCedis(amount: number): string {
  const total = Math.round(amount * 100 + 1e-6);
  const cedis = Math.floor(total / 100);
  const pesewas = total % 100;
  const small = `${numberWords(pesewas)} ${pesewas === 1 ? 'pesewa' : 'pesewas'}`;
  if (cedis === 0 && pesewas > 0) return small;
  return `${numberWords(cedis)} ${cedis === 1 ? 'cedi' : 'cedis'}${pesewas ? ` and ${small}` : ''}`;
}

const NUMBER = String.raw`\d+(?:,\d+)*(?:\.\d+)?(?![.,]?\d)`;
const SIGN = '(?:GHS|GH₵|₵)';
const TEEN = TEENS.join('|');
const TEN = TENS.join('|');
const PRICE = new RegExp(
  String.raw`${SIGN}\s*(${NUMBER})(?:\s*(?:Ghana\s+)?cedis?\b)?|(?<![\d.,-])(${NUMBER})\s*(?:Ghana\s+)?cedis?\b`,
  'gi',
);
const HUNDREDS = String.raw`\b(?:(${TEEN})|(${TEN})(?:[\s-](${DIGITS.slice(1).join('|')}))?)\s+hundred`;
const MANY_HUNDRED = new RegExp(String.raw`${HUNDREDS}(?=(?:\s+and\s+[a-z-]+)?\s+(?:Ghana\s+)?cedis?\b)`, 'gi');
const HUNDRED_HOURS = new RegExp(String.raw`${HUNDREDS}\s+hours\b`, 'gi');
const CLOCK = /(?<![\w:.,])([01]?\d|2[0-3]):([0-5]\d)(?:\s*(?:([ap])\.?m|hours|hrs)\b|(?![\w:]))/gi;
const DIGIT_HOURS = /(?<![\w:.,-])([01]\d|2[0-3])([0-5]\d)\s*(?:hours|hrs)\b/gi;
const PRICE_STARTS = ['ghs', 'gh₵', ...TEENS, ...TENS].flatMap((word) => Array.from(word, (_, i) => word.slice(0, i + 1)));
const UNFINISHED_NUMBER = new RegExp(
  [
    String.raw`${SIGN}\s*[\d,.]*\s*(?:Ghana\s+)?[a-z]*$`,
    String.raw`\d[\d,.:]*\s*(?:Ghana\s+)?[a-z]*$`,
    String.raw`\d{1,2}:\d\d\s*[ap]\.m?$`,
    String.raw`\b(?:${TEEN}|(?:${TEN})(?:[\s-][a-z]+)?)\s+hundred(?:\s+(?:and\s+[a-z-]*\s*)?(?:Ghana\s+)?[a-z]*)?$`,
    String.raw`\b(?:${TEEN})\s+[a-z]*$`,
    String.raw`\b(?:${TEN})[\s-]+[a-z]*(?:\s+[a-z]*)?$`,
    String.raw`(?<![a-z\d])(?:${PRICE_STARTS.join('|')})$`,
  ].join('|'),
  'i',
);

function amountOf(written: string): number | undefined {
  if (/^\d+,\d{1,2}$/.test(written)) return Number(written.replace(',', '.'));
  if (/^\d+(?:\.\d+)?$|^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(written)) return Number(written.replaceAll(',', ''));
  return undefined;
}

function hundredsIn(teen?: string, ten?: string, unit?: string): number {
  if (teen) return TEENS.indexOf(teen.toLowerCase()) + 10;
  return (TENS.indexOf((ten ?? '').toLowerCase()) + 2) * 10 + (unit ? DIGITS.indexOf(unit.toLowerCase()) : 0);
}

function numbersInWords(text: string): string {
  return text
    .replace(CLOCK, (_match, hour: string, minute: string, half?: string) => {
      const h = Number(hour);
      const from = half === undefined || h > 12 ? h : (h % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
      return spokenTime(from, Number(minute));
    })
    .replace(DIGIT_HOURS, (_match, hour: string, minute: string) => spokenTime(Number(hour), Number(minute)))
    .replace(HUNDRED_HOURS, (match, teen?: string, ten?: string, unit?: string) => {
      const hour = hundredsIn(teen, ten, unit);
      return hour < 24 ? spokenTime(hour, 0) : match;
    })
    .replace(PRICE, (match, signed?: string, plain?: string) => {
      const amount = amountOf(signed ?? plain ?? '');
      return amount === undefined ? match : spokenCedis(amount);
    })
    .replace(MANY_HUNDRED, (_match, teen?: string, ten?: string, unit?: string) => numberWords(hundredsIn(teen, ten, unit) * 100));
}

export class SpokenNumbers {
  private waiting = '';

  push(delta: string): string {
    const text = this.waiting + delta;
    const at = text.search(UNFINISHED_NUMBER);
    this.waiting = at < 0 ? '' : text.slice(at);
    return numbersInWords(at < 0 ? text : text.slice(0, at));
  }

  flush(): string {
    const rest = numbersInWords(this.waiting);
    this.waiting = '';
    return rest;
  }
}

export function forSpeech(text: string): string {
  return text.replace(/[*#`•]/g, '').replace(/_/g, ' ');
}

const NEXT_SENTENCE = [
  String.raw`i(?:['’]|\s+(?:need|want|would|am|have|will|can|think|said|just|also|live|was|don)\b)`,
  String.raw`a\s+(?:\w+\s+)?(?:car|van|truck|vehicle|pickup|suv)\b`,
].join('|');
const SPELLED = new RegExp(
  String.raw`(?<![\w'])[a-z](?:(?:[\s,-]+|[\s,-]*\.[\s.,-]*(?!i\s+[a-z']{2}))(?!${NEXT_SENTENCE})[a-z]\b){2,}`,
  'gi',
);
const CLOCK_SUFFIX = new RegExp(String.raw`(?<=(?:\d|\b(?:${[...DIGITS, ...TEENS, ...TENS].join('|')}))\s*)[ap]\.\s?m\b\.?`, 'gi');

export function withSpelling(said: string): string {
  const words = (said.replace(CLOCK_SUFFIX, '|').match(SPELLED) ?? [])
    .map((run) => run.replace(/[^a-z]/gi, '').toLowerCase())
    .filter((word) => new Set(word).size > 1)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  if (words.length === 0) return said;
  return `${said} (Spelled letter by letter: ${words.join(', ')}. Use exactly these letters, not what the word sounds like.)`;
}
