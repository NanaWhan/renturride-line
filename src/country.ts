import type { ChatMessage } from './llm/types.js';
import { digitsIn, phonesIn, spokenDigits } from './speech.js';

interface Country {
  names: RegExp;
  code: string;
  dropsZero: boolean;
  national: RegExp;
}

const country = (names: RegExp, code: string, national: RegExp, dropsZero = true): Country => ({ names, code, dropsZero, national });

const COUNTRIES: Country[] = [
  country(
    /\bU\.?S\.?(?:A\b|A\.|\b)|\b(?:usa|us (?:number|phone|mobile|cell|line)|united states|american?|canada|canadian)\b/,
    '1',
    /^[2-9]\d{9}$/,
    false,
  ),
  country(/\bU\.?K\b|\b(?:uk|united kingdom|great britain|british|england|english|scotland|scottish|wales|welsh)\b/, '44', /^7\d{9}$/),
  country(/\b(?:france|french)\b/, '33', /^[67]\d{8}$/),
  country(/\b(?:germany|german)\b/, '49', /^1[567]\d{8,9}$/),
  country(/\b(?:netherlands|holland|dutch)\b/, '31', /^6\d{8}$/),
  country(/\b(?:ireland|irish)\b/, '353', /^8\d{8}$/),
  country(/\b(?:spain|spanish)\b/, '34', /^[67]\d{8}$/, false),
  country(/\b(?:nigerian?)\b/, '234', /^[789]\d{9}$/),
  country(/\b(?:south african?)\b/, '27', /^[678]\d{8}$/),
  country(/\b(?:kenyan?)\b/, '254', /^[17]\d{8}$/),
  country(/\b(?:indian?)\b/, '91', /^[6-9]\d{9}$/),
  country(/\bU\.?A\.?E\b|\b(?:uae|emirates|emirati|dubai|abu dhabi)\b/, '971', /^5\d{8}$/),
  country(/\b(?:saudi(?: arabian?)?)\b/, '966', /^5\d{8}$/),
  country(/\b(?:australian?)\b/, '61', /^4\d{8}$/),
];

const NOT_PLAIN = /\?|n['’]t\b|\b(?:no|nope|not|wrong|cancel|stop|never ?mind|forget)\b/i;
const ABOUT_A_NUMBER = /\b(?:number|country|code)\b/i;
const FEWEST_DIGITS = 7;
const LONGEST_ANSWER_WORDS = 12;

function countryIn(text: string): Country | undefined {
  const lower = text.replace(/\b(?!U\.?S|U\.?K|U\.?A\.?E)[A-Z][A-Za-z]*/g, (word) => word.toLowerCase());
  const named = COUNTRIES.filter(({ names }) => names.test(lower));
  return named.length === 1 ? named[0] : undefined;
}

export function numberWithCountry(history: ChatMessage[]): string | undefined {
  const talk = history.flatMap((m) => ('content' in m && (m.role === 'user' || m.role === 'assistant') ? [m] : []));
  const answer = talk.at(-1);
  const question = talk.at(-2);
  if (answer?.role !== 'user' || question?.role !== 'assistant' || NOT_PLAIN.test(answer.content)) return undefined;
  if (!ABOUT_A_NUMBER.test(question.content) && digitsIn(question.content).length < FEWEST_DIGITS) return undefined;
  const words = (answer.content.match(/[a-z'’]+/gi) ?? []).filter((word) => digitsIn(word) === '');
  const from = countryIn(answer.content);
  if (!from || words.length > LONGEST_ANSWER_WORDS) return undefined;
  const said = talk.findLast((m) => m.role === 'user' && digitsIn(m.content).length >= FEWEST_DIGITS);
  if (!said) return undefined;
  const digits = digitsIn(said.content);
  const national = from.dropsZero ? digits.replace(/^0/, '') : digits;
  if (!from.national.test(national)) return undefined;
  const phone = `+${from.code}${national}`;
  return phonesIn(question.content).includes(phone) ? undefined : phone;
}

export function spokenPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const code = COUNTRIES.find((c) => digits.startsWith(c.code) && c.national.test(digits.slice(c.code.length)))?.code ?? '';
  const national = digits.slice(code.length);
  const groups = [code, national.slice(0, 3), national.slice(3, 6), national.slice(6)].filter((group) => group !== '');
  return `plus ${groups.map(spokenDigits).join(', ')}`;
}
