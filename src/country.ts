import type { ChatMessage } from './llm/types.js';
import { notAGhanaMobile, toE164 } from './phone.js';
import { digitRunsIn, digitsIn, phonesIn, spokenDigits } from './speech.js';
import { turnsDown } from './tools/agreed-phone.js';

interface Country {
  names: RegExp;
  code: string;
  dropsZero: boolean;
  national: RegExp;
}

const country = (names: RegExp, code: string, national: RegExp, dropsZero = true): Country => ({ names, code, dropsZero, national });

const COUNTRIES: Country[] = [
  country(/\b(?:usa?|(?:united )?states|american?|canada|canadian)\b/, '1', /^[2-9]\d{9}$/, false),
  country(/\b(?:uk|united kingdom|great britain|british|england|english|scotland|scottish|wales|welsh)\b/, '44', /^7\d{9}$/),
  country(/\b(?:france|french)\b/, '33', /^[67]\d{8}$/),
  country(/\b(?:germany|german)\b/, '49', /^1[567]\d{8,9}$/),
  country(/\b(?:netherlands|holland|dutch)\b/, '31', /^6\d{8}$/),
  country(/\b(?:ireland|irish)\b/, '353', /^8\d{8}$/),
  country(/\b(?:spain|spanish)\b/, '34', /^[67]\d{8}$/, false),
  country(/\b(?:nigerian?)\b/, '234', /^[789]\d{9}$/),
  country(/\b(?:south african?)\b/, '27', /^[678]\d{8}$/),
  country(/\b(?:kenyan?)\b/, '254', /^[17]\d{8}$/),
  country(/\b(?:indian?)\b/, '91', /^[6-9]\d{9}$/),
  country(/\b(?:uae|emirates|emirati|dubai|abu dhabi)\b/, '971', /^5\d{8}$/),
  country(/\b(?:saudi(?: arabian?)?)\b/, '966', /^5\d{8}$/),
  country(/\b(?:australian?)\b/, '61', /^4\d{8}$/),
];

const ABOUT_A_NUMBER = /\b(?:country|code|mobile|phone(?! screen)|(?<!reference )number)\b/i;
const SAYS_YES = /\b(?:yes|yeah|yep|yup|ok|okay|correct|right|sure|perfect|exactly|fine|good|great)\b/;
const ASKS_COUNTRY = /\b(?:country|code)\b/i;
const NAMES_A_NUMBER = /\b(?:number|phone|mobile|cell|line)\b/;
const FILLER_WORDS = new Set(
  (
    'yes yeah yep ok okay um uh oh so well just and it its it’s this that that’s is was a an the from in of for i i’m im am calling ' +
    'my number numbers phone mobile cell line code country registered correct right yup sure perfect exactly fine good great please thanks thank you'
  ).split(' '),
);
const FEWEST_DIGITS = 7;
const LONGEST_YES_WORDS = 6;

const plain = (text: string) =>
  text
    .replace(/\b([a-z])\.(?=[a-z]\b)/gi, '$1')
    .replaceAll("'", '’')
    .toLowerCase();
type Spoken = Extract<ChatMessage, { content: string; role: 'system' | 'user' | 'assistant' }>;
const spoken = (history: ChatMessage[]): Spoken[] =>
  history.flatMap((m) => ('content' in m && (m.role === 'user' || m.role === 'assistant') ? [m] : []));
const wordsOf = (text: string) => text.match(/[a-z’]+/g) ?? [];

function namedIn(text: string): Country | undefined {
  const named = COUNTRIES.filter(({ names }) => names.test(text));
  return named.length === 1 ? named[0] : undefined;
}

function saysNothingElse(text: string, from?: Country): boolean {
  if (text.includes('?')) return false;
  const rest = wordsOf(from ? text.replace(new RegExp(from.names.source, 'g'), ' ') : text);
  return rest.every((word) => FILLER_WORDS.has(word) || digitsIn(word) !== '');
}

function oneNumberIn(text: string): string | undefined {
  const [digits, ...others] = digitRunsIn(text);
  return digits !== undefined && digits.length >= FEWEST_DIGITS && others.length === 0 ? digits : undefined;
}

function isAboutANumber(content: string): boolean {
  return ABOUT_A_NUMBER.test(content) || digitsIn(content).length >= FEWEST_DIGITS;
}

function numberStillStanding(talk: Spoken[]): string | undefined {
  for (let i = talk.length - 1; i > 0; i--) {
    const message = talk[i];
    if (message?.role !== 'user') continue;
    const digits = digitsIn(message.content);
    if (digits.length >= FEWEST_DIGITS) {
      const asked = talk[i - 1];
      return asked?.role === 'assistant' && isAboutANumber(asked.content) ? oneNumberIn(message.content) : undefined;
    }
    if (digits !== '' || turnsDown(message.content, '') || wordsOf(plain(message.content)).length > LONGEST_YES_WORDS) return undefined;
  }
  return undefined;
}

export function numberWithCountry(history: ChatMessage[]): string | undefined {
  const talk = spoken(history);
  const last = talk.at(-1);
  const question = talk.at(-2);
  if (last?.role !== 'user' || question?.role !== 'assistant' || !isAboutANumber(question.content)) return undefined;
  const answer = plain(last.content);
  const from = namedIn(answer);
  if (!from || !saysNothingElse(answer, from)) return undefined;
  const digits = digitsIn(answer) === '' ? numberStillStanding(talk.slice(0, -1)) : oneNumberIn(answer);
  if (digits === undefined) return undefined;
  const ghana = toE164(digits);
  if (ghana && !notAGhanaMobile(ghana) && !NAMES_A_NUMBER.test(answer) && !ASKS_COUNTRY.test(question.content)) return undefined;
  const national = from.dropsZero ? digits.replace(/^0/, '') : digits;
  if (!from.national.test(national)) return undefined;
  const phone = `+${from.code}${national}`;
  return !question.phoneUnheard && phonesIn(question.content).includes(phone) ? undefined : phone;
}

export function acceptedReadBack(history: ChatMessage[], phone: string): boolean {
  const talk = spoken(history);
  const last = talk.at(-1);
  const question = talk.at(-2);
  if (last?.role !== 'user' || question?.role !== 'assistant' || question.phoneUnheard) return false;
  if (!question.content.includes(spokenPhone(phone))) return false;
  const answer = plain(last.content);
  const from = namedIn(answer);
  if (from && !phone.startsWith(`+${from.code}`)) return false;
  const digits = digitsIn(answer);
  const agrees = SAYS_YES.test(answer) || from !== undefined || digits.length >= FEWEST_DIGITS;
  return agrees && phone.endsWith(digits) && saysNothingElse(answer, from);
}

export function spokenPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const code = COUNTRIES.find((c) => digits.startsWith(c.code) && c.national.test(digits.slice(c.code.length)))?.code ?? '';
  const national = digits.slice(code.length);
  const groups = [code, national.slice(0, 3), national.slice(3, 6), national.slice(6)].filter((group) => group !== '');
  return `plus ${groups.map(spokenDigits).join(', ')}`;
}
