import twilio from 'twilio';
import type { Config } from '../config.js';

export function isValidTwilioRequest(
  cfg: Config,
  url: string,
  params: Record<string, string>,
  signature: string | undefined,
): boolean {
  if (!signature) return false;
  return twilio.validateRequest(cfg.TWILIO_AUTH_TOKEN, signature, url, params);
}
