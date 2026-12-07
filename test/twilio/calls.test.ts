import { describe, expect, it } from 'vitest';
import { ownerCallPlacer, renterCallbackPlacer, type CreateCall } from '../../src/twilio/calls.js';
import { testConfig } from '../helpers.js';

function fakeCreate() {
  const made: Parameters<CreateCall>[0][] = [];
  const create: CreateCall = async (params) => {
    made.push(params);
    return { sid: 'CA-owner-1' };
  };
  return { made, create };
}

describe('ownerCallPlacer', () => {
  it('dialsTheOwnerWithOwnerTwimlAndStatusCallback', async () => {
    const { made, create } = fakeCreate();
    const sid = await ownerCallPlacer(testConfig(), create)('+233244000001', 'b 1');
    expect(sid).toBe('CA-owner-1');
    expect(made).toEqual([
      {
        to: '+233244000001',
        from: '+15550000000',
        url: 'https://voice.example.test/voice/owner?bookingId=b%201',
        method: 'POST',
        statusCallback: 'https://voice.example.test/call-status',
        statusCallbackMethod: 'POST',
        statusCallbackEvent: ['completed'],
        timeout: 25,
      },
    ]);
  });

  it('dialsTheBrowserOwnerPhone', async () => {
    const { made, create } = fakeCreate();
    await ownerCallPlacer(testConfig(), create)('client:owner-demo', 'b1');
    expect(made[0]?.to).toBe('client:owner-demo');
  });

  it('refusesAnythingElse', async () => {
    const { made, create } = fakeCreate();
    const place = ownerCallPlacer(testConfig(), create);
    await expect(place('simulated', 'b1')).rejects.toThrow(/not a callable owner target/);
    await expect(place('0244000001', 'b1')).rejects.toThrow(/not a callable owner target/);
    await expect(place('sip:x@y', 'b1')).rejects.toThrow(/not a callable owner target/);
    expect(made).toEqual([]);
  });
});

describe('renterCallbackPlacer', () => {
  it('callsTheRenterBackWithCallbackTwiml', async () => {
    const { made, create } = fakeCreate();
    await renterCallbackPlacer(testConfig(), create)('+233244123456', 'b1');
    expect(made).toEqual([
      {
        to: '+233244123456',
        from: '+15550000000',
        url: 'https://voice.example.test/voice/callback?bookingId=b1',
        method: 'POST',
        timeout: 25,
      },
    ]);
  });

  it('refusalMessagesDoNotContainTheFullNumber', async () => {
    const { create } = fakeCreate();
    const owner = ownerCallPlacer(testConfig(), create)('0244123456', 'b1');
    await expect(owner).rejects.toThrow('*******456 is not a callable owner target');
    const renter = renterCallbackPlacer(testConfig(), create)('0244123456', 'b1');
    await expect(renter).rejects.toThrow('*******456 is not a callable renter');
    const message = await ownerCallPlacer(testConfig(), create)('233244123456', 'b1').catch((e: unknown) => (e as Error).message);
    expect(message).toBe('*********456 is not a callable owner target');
  });

  it('refusesAnythingButAPhoneOrBrowserClient', async () => {
    const { made, create } = fakeCreate();
    await expect(renterCallbackPlacer(testConfig(), create)('simulated', 'b1')).rejects.toThrow(/not a callable renter/);
    expect(made).toEqual([]);
  });
});
