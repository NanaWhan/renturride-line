import { toE164 } from './phone.js';

export type LinkWay = 'text' | 'page' | 'none';

export function linkWayFor(phone: string | undefined, onDemoPage: boolean): LinkWay {
  if (toE164(phone ?? '')?.startsWith('+233')) return 'text';
  return onDemoPage ? 'page' : 'none';
}
