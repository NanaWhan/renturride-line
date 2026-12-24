import { randomBytes } from 'node:crypto';
import twilio from 'twilio';
import type { Config } from '../config.js';

export type DemoRole = 'renter' | 'owner';

export const PAIR_PATTERN = /^[0-9a-f]{8}$/;
export const RENTER_CLIENT_PATTERN = /^client:renter-([0-9a-f]{8})$/;
export const OWNER_CLIENT_PATTERN = /^client:owner-([0-9a-f]{8})$/;

export function pairFromOwnerTarget(target: string | undefined): string | null {
  if (!target) return null;
  return OWNER_CLIENT_PATTERN.exec(target)?.[1] ?? null;
}

export function newPair(): string {
  return randomBytes(4).toString('hex');
}

export function ownerTargetFor(pair: string): string {
  return `client:owner-${pair}`;
}

export function demoConfigured(cfg: Config): boolean {
  return Boolean(cfg.TWILIO_API_KEY && cfg.TWILIO_API_SECRET && cfg.TWILIO_TWIML_APP_SID);
}

export function voiceToken(cfg: Config, role: DemoRole, pair: string, canCall = role === 'renter'): { token: string; identity: string } {
  const { AccessToken } = twilio.jwt;
  const identity = `${role}-${pair}`;
  const token = new AccessToken(cfg.TWILIO_ACCOUNT_SID, cfg.TWILIO_API_KEY ?? '', cfg.TWILIO_API_SECRET ?? '', {
    identity,
    ttl: 3600,
  });
  token.addGrant(
    canCall
      ? new AccessToken.VoiceGrant({ outgoingApplicationSid: cfg.TWILIO_TWIML_APP_SID, incomingAllow: true })
      : new AccessToken.VoiceGrant({ incomingAllow: true }),
  );
  return { token: token.toJwt(), identity };
}
