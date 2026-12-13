import type { Config } from '../config.js';

export const RENTER_GREETING = "Hi, you've reached RentUrRide. I'm an AI assistant. What car do you need, and when?";

export function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function renterTwiml(cfg: Config, params: Record<string, string>, greeting: string = RENTER_GREETING): string {
  return relayTwiml(cfg, greeting, { role: 'renter', ...params });
}

export function ownerTwiml(cfg: Config, greeting: string, bookingId: string): string {
  return relayTwiml(cfg, greeting, { role: 'owner', bookingId });
}

export function sayAndHangupTwiml(text: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(text)}</Say><Hangup/></Response>`;
}

export const HANGUP_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

function relayTwiml(cfg: Config, greeting: string, allParams: Record<string, string>): string {
  const parameterTags = Object.entries(allParams)
    .map(([name, value]) => `<Parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`)
    .join('');
  const normalization = cfg.TTS_PROVIDER === 'ElevenLabs' ? ' elevenlabsTextNormalization="on"' : '';
  return (
    '<?xml version="1.0" encoding="UTF-8"?><Response>' +
    `<Connect action="https://${cfg.PUBLIC_HOST}/connect-action">` +
    `<ConversationRelay url="wss://${cfg.PUBLIC_HOST}/ws" welcomeGreeting="${escapeXml(greeting)}"` +
    ` ttsProvider="${escapeXml(cfg.TTS_PROVIDER)}" voice="${escapeXml(cfg.TTS_VOICE)}"${normalization}` +
    ` dtmfDetection="true" interruptible="any" ignoreBackchannel="true"` +
    ` turnDetection="true" turnMinSilence="1500" speechTimeout="3500" applicationReconnect="true">` +
    parameterTags +
    '</ConversationRelay></Connect></Response>'
  );
}
