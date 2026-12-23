import { describe, expect, it } from 'vitest';
import { digitsIn, phonesIn } from '../src/speech.js';

describe('digitsIn', () => {
  it.each([
    ['zero two zero, zero zero zero, zero four one seven', '0200000417'],
    ['020 000 0417', '0200000417'],
    ['oh two four, double four, triple one, 23', '02444' + '11123'],
    ['Yes, that is correct', ''],
  ])('reads %s', (text, digits) => {
    expect(digitsIn(text)).toBe(digits);
  });
});

describe('phonesIn', () => {
  it.each([
    ['I have 0254 123 456. One last question, is that right?', ['+233254123456']],
    ['It is 025 412 345. One moment.', []],
    ['0244. 123. 456. Right?', ['+233244123456']],
    ['zero two four, um, double four and one two three four five', ['+233244412345']],
    ['plus 233 24 412 3456', ['+233244123456']],
    ['+1 202 555 0123', ['+12025550123']],
    ['Not 0200000417 but 0200000418?', ['+233200000417', '+233200000418']],
    ['For 2 days from 25 December, 450 cedis', []],
  ])('finds whole numbers only: %s', (text, phones) => {
    expect(phonesIn(text)).toEqual(phones);
  });
});
