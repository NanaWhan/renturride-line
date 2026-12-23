import type { Config } from '../config.js';

export const RENTER_GREETING =
  "Hello, and thank you for calling RentUrRide. I'm an AI assistant, and our calls are recorded for quality purposes. What car do you need, and when?";

export const RENTER_HINTS = [
  ...['Kia Rio', 'Kia Picanto', 'Kia Sportage', 'Honda Civic', 'Honda Fit', 'Honda CR-V', 'Honda Accord'],
  ...['Toyota Corolla', 'Toyota Yaris', 'Toyota Camry', 'Toyota RAV4', 'Toyota Hilux', 'Toyota Land Cruiser', 'Toyota Prado'],
  ...['Hyundai Elantra', 'Hyundai Tucson', 'Tucson', 'RAV4', 'Mitsubishi L200', 'Nissan Almera', 'Suzuki Swift', 'Ford Ranger'],
  ...['Mercedes-Benz', 'BMW', 'Range Rover', 'Lexus', 'Porsche', 'Ferrari', 'Lamborghini Gallardo', 'Lamborghini Urus'],
  ...['East Legon', 'Airport Residential', 'Osu', 'Tema', 'Accra', 'Kumasi', 'cancel', 'cedis', 'RentUrRide'],
];

export function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function renterTwiml(cfg: Config, params: Record<string, string>, greeting: string = RENTER_GREETING): string {
  return relayTwiml(cfg, greeting, { role: 'renter', ...params }, RENTER_HINTS);
}

export function ownerTwiml(cfg: Config, greeting: string, bookingId: string): string {
  return relayTwiml(cfg, greeting, { role: 'owner', bookingId }, [], ' welcomeGreetingInterruptible="dtmf"');
}

export function sayAndHangupTwiml(text: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(text)}</Say><Hangup/></Response>`;
}

export const HANGUP_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

function relayTwiml(
  cfg: Config,
  greeting: string,
  allParams: Record<string, string>,
  hints: string[] = [],
  greetingAttribute = '',
): string {
  const parameterTags = Object.entries(allParams)
    .map(([name, value]) => `<Parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`)
    .join('');
  const hintsAttribute = hints.length > 0 ? ` hints="${escapeXml(hints.join(','))}"` : '';
  const normalization = cfg.TTS_PROVIDER === 'ElevenLabs' ? ' elevenlabsTextNormalization="on"' : '';
  return (
    '<?xml version="1.0" encoding="UTF-8"?><Response>' +
    '<Start><Recording channels="dual" trim="do-not-trim"/></Start>' +
    `<Connect action="https://${cfg.PUBLIC_HOST}/connect-action">` +
    `<ConversationRelay url="wss://${cfg.PUBLIC_HOST}/ws" welcomeGreeting="${escapeXml(greeting)}"${greetingAttribute}` +
    ` ttsProvider="${escapeXml(cfg.TTS_PROVIDER)}" voice="${escapeXml(cfg.TTS_VOICE)}"${normalization}` +
    hintsAttribute +
    ` dtmfDetection="true" interruptible="any" preemptible="true" reportInputDuringAgentSpeech="any" ignoreBackchannel="false"` +
    ` turnDetection="true" turnMinSilence="900" speechTimeout="2500" applicationReconnect="true" events="speaker-events">` +
    parameterTags +
    '</ConversationRelay></Connect></Response>'
  );
}
