import { describe, expect, it } from 'vitest';
import { toE164 } from '../src/phone.js';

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

  it.each(['client:renter-demo', '12ab', '', '   ', '024412', '+1234567890123456', '02441234567'])('returns null for %s', (raw) => {
    expect(toE164(raw)).toBeNull();
  });
});
