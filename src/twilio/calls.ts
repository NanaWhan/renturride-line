import twilio from 'twilio';
import type { Config } from '../config.js';
import type { Balance } from '../guards.js';
import { maskPhone } from '../phone.js';

export type CreateCall = (params: {
  to: string;
  from: string;
  url: string;
  method: 'POST';
  statusCallback?: string;
  statusCallbackMethod?: 'POST';
  statusCallbackEvent?: string[];
  timeout: number;
}) => Promise<{ sid: string }>;

export type UpdateCall = (callSid: string, params: { status: 'canceled' }) => Promise<unknown>;

export type ListCalls = (params: { startTimeAfter: Date; limit: number }) => Promise<{ sid: string; direction: string }[]>;

export type FetchBalance = () => Promise<{ balance: string; currency: string }>;

const MOST_CALLS_LISTED = 200;
const CALLABLE = /^(\+[1-9]\d{7,14}|client:[A-Za-z0-9_-]+)$/;
const RING_SECONDS = 25;

function twilioCreateCall(cfg: Config): CreateCall {
  const client = twilio(cfg.TWILIO_ACCOUNT_SID, cfg.TWILIO_AUTH_TOKEN);
  return (params) => client.calls.create(params);
}

function twilioUpdateCall(cfg: Config): UpdateCall {
  const client = twilio(cfg.TWILIO_ACCOUNT_SID, cfg.TWILIO_AUTH_TOKEN);
  return (callSid, params) => client.calls(callSid).update(params);
}

function twilioListCalls(cfg: Config): ListCalls {
  const client = twilio(cfg.TWILIO_ACCOUNT_SID, cfg.TWILIO_AUTH_TOKEN);
  return (params) => client.calls.list(params);
}

function twilioFetchBalance(cfg: Config): FetchBalance {
  const client = twilio(cfg.TWILIO_ACCOUNT_SID, cfg.TWILIO_AUTH_TOKEN);
  return () => client.api.v2010.account.balance.fetch();
}

export function accountBalance(cfg: Config, fetch: FetchBalance = twilioFetchBalance(cfg)): () => Promise<Balance> {
  return async () => {
    const { balance, currency } = await fetch();
    return { amount: Number.parseFloat(balance), currency };
  };
}

export function inboundCallsSince(cfg: Config, list: ListCalls = twilioListCalls(cfg)): (since: Date) => Promise<string[]> {
  return async (since) => {
    const calls = await list({ startTimeAfter: since, limit: MOST_CALLS_LISTED });
    return calls.filter(({ direction }) => direction === 'inbound').map(({ sid }) => sid);
  };
}

export function callCanceller(cfg: Config, update: UpdateCall = twilioUpdateCall(cfg)): (callSid: string) => Promise<void> {
  return async (callSid) => {
    await update(callSid, { status: 'canceled' });
  };
}

export function ownerCallPlacer(
  cfg: Config,
  create: CreateCall = twilioCreateCall(cfg),
): (target: string, bookingId: string) => Promise<string> {
  return async (target, bookingId) => {
    if (!CALLABLE.test(target)) throw new Error(`${maskPhone(target)} is not a callable owner target`);
    const call = await create({
      to: target,
      from: cfg.TWILIO_NUMBER,
      url: `https://${cfg.PUBLIC_HOST}/voice/owner?bookingId=${encodeURIComponent(bookingId)}`,
      method: 'POST',
      statusCallback: `https://${cfg.PUBLIC_HOST}/call-status`,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['completed'],
      timeout: RING_SECONDS,
    });
    return call.sid;
  };
}

export function renterCallbackPlacer(
  cfg: Config,
  create: CreateCall = twilioCreateCall(cfg),
): (target: string, bookingId: string) => Promise<string> {
  return async (target, bookingId) => {
    if (!CALLABLE.test(target)) throw new Error(`${maskPhone(target)} is not a callable renter`);
    const call = await create({
      to: target,
      from: cfg.TWILIO_NUMBER,
      url: `https://${cfg.PUBLIC_HOST}/voice/callback?bookingId=${encodeURIComponent(bookingId)}`,
      method: 'POST',
      timeout: RING_SECONDS,
    });
    return call.sid;
  };
}
