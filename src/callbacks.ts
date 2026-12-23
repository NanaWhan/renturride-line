import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { CallbackKind } from './coordinator.js';

export const linkAnswer = z.object({ bookingId: z.string().min(1), outcome: z.enum(['yes', 'no']) });

export function validCallbackSignature(secret: string, body: Buffer, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

export function callbackGreeting(kind: CallbackKind, car: string): string {
  const intro = "Hi, it's the RentUrRide AI assistant. This call is recorded.";
  if (kind === 'yes')
    return `${intro} Good news, the owner confirmed your ${car}. I've texted you the payment link. Anything else I can help with?`;
  if (kind === 'link_failed')
    return `${intro} Good news, the owner confirmed your ${car}, but I couldn't send the payment link just now. Please call this number again and I'll send it.`;
  if (kind === 'expired')
    return `${intro} Sorry, your hold on the ${car} ran out before the owner answered. Would you like me to look for another car?`;
  return `${intro} Sorry, the owner said the ${car} isn't free. Would you like me to look for another car?`;
}
