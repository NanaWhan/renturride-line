import { describe, expect, it } from 'vitest';
import { maskPhone, maskPhonesIn, toE164 } from '../src/phone.js';

describe('toE164', () => {
  it.each([
    ['0244123456', '+233244123456'],
    ['233244123456', '+233244123456'],
    ['+233244123456', '+233244123456'],
    ['+15551234567', '+15551234567'],
    ['024 412-3456', '+233244123456'],
    ['(024) 412.3456', '+233244123456'],
  ])('normalises %s', (raw, expected) => {
    expect(toE164(raw)).toBe(expected);
  });

  it.each(['client:renter-demo', '12ab', '', '   ', '024412', '+1234567890123456', '02441234567', '+23324412345', '+2332441234567'])(
    'returns null for %s',
    (raw) => {
      expect(toE164(raw)).toBeNull();
    },
  );
});

describe('maskPhone', () => {
  it.each([
    ['+233244123456', '+*********456'],
    ['0244123456', '*******456'],
    ['+15551234567', '+********567'],
    ['024 412 3456', '*** *** *456'],
  ])('keeps only the last three digits of %s', (raw, expected) => {
    expect(maskPhone(raw)).toBe(expected);
  });

  it.each([
    ['1234', '****'],
    ['123456', '******'],
    ['', ''],
  ])('masks every digit of the short value %j', (raw, expected) => {
    expect(maskPhone(raw)).toBe(expected);
  });

  it('shows seven digit numbers with only the last three visible', () => {
    expect(maskPhone('1234567')).toBe('****567');
  });

  it.each(['client:renter-0123abcd', 'client:owner-89abcdef', 'simulated'])('leaves %s unchanged', (raw) => {
    expect(maskPhone(raw)).toBe(raw);
  });
});

describe('maskPhonesIn', () => {
  it('masks every E.164 number in a message', () => {
    expect(maskPhonesIn('The number +233244123456 is not a mobile number, tried +15551234567 too')).toBe(
      'The number +*********456 is not a mobile number, tried +********567 too',
    );
  });

  it('masks local numbers too, but not longer digit strings', () => {
    expect(maskPhonesIn('customerPhone 0244123456, 233244123456, id 10244123456789')).toBe(
      'customerPhone *******456, *********456, id 10244123456789',
    );
  });

  it('leaves text without a number alone', () => {
    expect(maskPhonesIn('Twilio said no (code 21211) for client:owner-0123abcd')).toBe(
      'Twilio said no (code 21211) for client:owner-0123abcd',
    );
  });
});
