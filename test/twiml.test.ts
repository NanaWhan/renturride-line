import { describe, expect, it } from 'vitest';
import { renterTwiml } from '../src/twilio/twiml.js';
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

  it('passes the renter role and escapes parameter values', () => {
    expect(xml).toContain('<Parameter name="role" value="renter"/>');
    expect(xml).toContain('value="Ama &amp; &quot;Kofi&quot; &lt;x&gt;"');
  });
});
