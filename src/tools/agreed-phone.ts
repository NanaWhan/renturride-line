import type { ChatMessage } from '../llm/types.js';
import { digitsIn, phonesIn } from '../speech.js';

const HARMLESS = /\b(?:no|not a) (?:problem|worries)\b|\b(?:the|that|this) one\b/g;
const YES =
  /^\W*(?:(?:oh|um|uh|well)\W+)*(?:yes|yeah|yep|yup|yh|ok|okay|correct|right|sure|exactly|perfect|it is|(?:that|it)(?:'s| is) (?:right|correct|it|fine))\b/;
const TAKES_YES_BACK = /\b(?:wrong|incorrect|wait|not (?:right|correct|quite|that|it|my))\b|\bno\b(?=\s*(?:$|[,.\d]|it|that|the))/;
const NOT_A_YES = /\b(?:no|nope|nah|not|wrong|incorrect|sorry|wait|hold on|actually|change|again|repeat|what|pardon)\b|n't\b/;
const EXCEPTION = /\b(?:but|except|only)\b(.*)/;
const CHANGES_DIGITS = /\b(?:ends?|ending|digits?|wrong|mistake|last (?:one|two|three|number))\b/;

export function turnsDown(reply: string, phone: string): boolean {
  const text = reply.toLowerCase().replaceAll('’', "'").replace(HARMLESS, ' ').trim();
  if (YES.test(text)) return TAKES_YES_BACK.test(text) || digitsIn(EXCEPTION.exec(text)?.[1] ?? '') !== '';
  if (NOT_A_YES.test(text)) return true;
  return digitsIn(text) !== '' && phonesIn(text).at(-1) !== phone;
}

function changesNumber(said: string, phone: string): boolean {
  const other = phonesIn(said).at(-1);
  if (other !== undefined) return other !== phone;
  return digitsIn(said) !== '' && CHANGES_DIGITS.test(said.toLowerCase());
}

export interface PhoneAgreement {
  asked: string | undefined;
  agreed: string | undefined;
  rejected: Set<string>;
}

export function phoneAgreement(history: ChatMessage[]): PhoneAgreement {
  const rejected = new Set<string>();
  let asked: string | undefined;
  let agreed: string | undefined;
  for (const message of history) {
    if (!('content' in message)) continue;
    if (message.role === 'assistant') {
      const phone = phonesIn(message.content).at(-1);
      if (phone === undefined || phone === agreed) continue;
      asked = phone;
      agreed = undefined;
      rejected.delete(phone);
    } else if (message.role === 'user') {
      if (asked !== undefined) {
        if (turnsDown(message.content, asked)) rejected.add(asked);
        else agreed = asked;
        asked = undefined;
      } else if (agreed !== undefined && changesNumber(message.content, agreed)) {
        rejected.add(agreed);
        agreed = undefined;
      }
    }
  }
  return { asked, agreed, rejected };
}
