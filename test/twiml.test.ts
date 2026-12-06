import { describe, expect, it } from 'vitest';
import { renterTwiml } from '../src/twilio/twiml.js';
import { testConfig } from './helpers.js';

describe('renterTwiml', () => {
  const xml = renterTwiml(testConfig(), { callerName: 'Ama & "Kofi" <x>' });

  it('discloses the AI assistant in the greeting', () => {
    expect(xml).toContain("I&apos;m an AI assistant");
  });

  it('points Conversation Relay at the wss websocket and connect action', () => {
    expect(xml).toContain('url="wss://voice.example.test/ws"');
    expect(xml).toContain('action="https://voice.example.test/connect-action"');
  });

  it('turns on keypresses, interruptions and reconnect', () => {
    expect(xml).toContain('dtmfDetection="true"');
    expect(xml).toContain('interruptible="any"');
    expect(xml).toContain('ignoreBackchannel="true"');
    expect(xml).toContain('applicationReconnect="true"');
  });

  it('passes the renter role and escapes parameter values', () => {
    expect(xml).toContain('<Parameter name="role" value="renter"/>');
    expect(xml).toContain('value="Ama &amp; &quot;Kofi&quot; &lt;x&gt;"');
  });
});
