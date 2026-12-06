import type { Config } from '../config.js';

export const RENTER_GREETING = "Hi, you've reached RentUrRide. I'm an AI assistant. What car do you need, and when?";

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renterTwiml(cfg: Config, params: Record<string, string>): string {
  const allParams = { role: 'renter', ...params };
  const parameterTags = Object.entries(allParams)
    .map(([name, value]) => `<Parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`)
    .join('');
  const voice = cfg.TTS_VOICE ? ` voice="${escapeXml(cfg.TTS_VOICE)}"` : '';
  return (
    '<?xml version="1.0" encoding="UTF-8"?><Response>' +
    `<Connect action="https://${cfg.PUBLIC_HOST}/connect-action">` +
    `<ConversationRelay url="wss://${cfg.PUBLIC_HOST}/ws" welcomeGreeting="${escapeXml(RENTER_GREETING)}"` +
    ` dtmfDetection="true" interruptible="any" ignoreBackchannel="true" applicationReconnect="true"${voice}>` +
    parameterTags +
    '</ConversationRelay></Connect></Response>'
  );
}
