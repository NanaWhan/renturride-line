import { describe, expect, it } from 'vitest';
import { callbackGreeting } from '../src/callbacks.js';
import { ownerGreeting } from '../src/tools/owner.js';
import { ownerTwiml, RENTER_GREETING, renterTwiml, sayAndHangupTwiml } from '../src/twilio/twiml.js';
import { testConfig } from './helpers.js';

describe('renterTwiml', () => {
  const xml = renterTwiml(testConfig(), { callerName: 'Ama & "Kofi" <x>' });

  it('discloses the AI assistant in the greeting', () => {
    expect(xml).toContain('I&apos;m an AI assistant');
  });

  it('points Conversation Relay at the wss websocket and connect action', () => {
    expect(xml).toContain('url="wss://voice.example.test/ws"');
    expect(xml).toContain('action="https://voice.example.test/connect-action"');
  });

  it('turns on keypresses, interruptions, turn detection and reconnect', () => {
    expect(xml).toContain('dtmfDetection="true"');
    expect(xml).toContain('interruptible="any"');
    expect(xml).toContain('ignoreBackchannel="false"');
    expect(xml).toContain('turnDetection="true"');
    expect(xml).toContain('turnMinSilence="900"');
    expect(xml).toContain('speechTimeout="2500"');
    expect(xml).toContain('applicationReconnect="true"');
  });

  it('hearsTheCallerOverTheAssistantAndLetsANewReplyReplaceTheOldOne', () => {
    for (const twiml of [xml, ownerTwiml(testConfig(), 'Hi', 'b1')]) {
      expect(twiml).toContain('reportInputDuringAgentSpeech="any"');
      expect(twiml).toContain('preemptible="true"');
    }
  });

  it('configures the slower ElevenLabs voice and normalization by default', () => {
    expect(xml).toContain('ttsProvider="ElevenLabs"');
    expect(xml).toContain('voice="21m00Tcm4TlvDq8ikWAM-flash_v2_5-0.88_0.75_0.85"');
    expect(xml).toContain('elevenlabsTextNormalization="on"');
  });

  it('omits ElevenLabs normalization when another TTS provider is selected', () => {
    const googleXml = renterTwiml(testConfig({ TTS_PROVIDER: 'Google', TTS_VOICE: 'en-US-Chirp3-HD-Aoede' }), {});
    expect(googleXml).toContain('ttsProvider="Google"');
    expect(googleXml).toContain('voice="en-US-Chirp3-HD-Aoede"');
    expect(googleXml).not.toContain('elevenlabsTextNormalization');
  });

  it('tells speech recognition which car names and areas to expect', () => {
    const hints = / hints="([^"]+)"/.exec(xml)?.[1]?.split(',') ?? [];
    expect(hints).toEqual(expect.arrayContaining(['Kia Rio', 'Lamborghini Gallardo', 'Toyota Corolla', 'Mitsubishi L200', 'East Legon']));
    expect(ownerTwiml(testConfig(), 'Hi', 'b1')).not.toContain('hints=');
  });

  it('hearsTheShortCarNamesAndPlacesCallersActuallySay', () => {
    const hints = / hints="([^"]+)"/.exec(xml)?.[1]?.split(',') ?? [];
    expect(hints).toEqual(expect.arrayContaining(['Tucson', 'RAV4', 'Kumasi', 'cancel']));
    expect(new Set(hints).size).toBe(hints.length);
  });

  it('letsOnlyAKeyCutTheOwnersGreetingShort', () => {
    expect(ownerTwiml(testConfig(), 'Hi', 'b1')).toContain(' welcomeGreetingInterruptible="dtmf"');
    expect(xml).not.toContain('welcomeGreetingInterruptible');
  });

  it('asks Twilio to report when the assistant is speaking', () => {
    expect(xml).toContain('events="speaker-events"');
  });

  it('passes the renter role and escapes parameter values', () => {
    expect(xml).toContain('<Parameter name="role" value="renter"/>');
    expect(xml).toContain('value="Ama &amp; &quot;Kofi&quot; &lt;x&gt;"');
  });
});

describe('call recording', () => {
  const owner = ownerGreeting({ car: 'Kia Rio', start: '2026-12-26T10:00:00Z', end: '2026-12-29T10:00:00Z', area: 'Osu' });

  it.each([
    ['renter', renterTwiml(testConfig(), {})],
    ['owner', ownerTwiml(testConfig(), owner, 'b1')],
  ])('recordsBothSidesFromTheStartOfThe %s call', (_who, xml) => {
    expect(xml).toContain('<Response><Start><Recording channels="dual" trim="do-not-trim"/></Start><Connect ');
  });

  it.each([
    ['renter', RENTER_GREETING],
    ['owner', owner],
    ...(['yes', 'no', 'expired', 'link_failed'] as const).map((kind) => [`call back: ${kind}`, callbackGreeting(kind, 'Kia Rio')]),
  ])('saysSoBeforeAnythingElseIsAsked: %s', (_who, greeting) => {
    const [, second] = greeting.split(/(?<=[.!?])\s+/);
    expect(`${greeting.split(/(?<=[.!?])\s+/)[0]} ${second}`).toMatch(/calls? (?:is|are) recorded/);
  });

  it('doesNotRecordACallThatOnlyHearsOneLineAndEnds', () => {
    expect(sayAndHangupTwiml('Goodbye.')).not.toContain('Recording');
  });
});
