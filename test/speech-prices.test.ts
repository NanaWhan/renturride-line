import { describe, expect, it } from 'vitest';
import { SpokenNumbers, spokenCedis, spokenDateTime, spokenTime } from '../src/speech.js';

function streamed(text: string, size: number): string {
  const words = new SpokenNumbers();
  let out = '';
  for (let i = 0; i < text.length; i += size) out += words.push(text.slice(i, i + size));
  return out + words.flush();
}

describe('spokenCedis', () => {
  it.each([
    [30, 'thirty cedis'],
    [450, 'four hundred and fifty cedis'],
    [1000, 'one thousand cedis'],
    [1005, 'one thousand and five cedis'],
    [1050, 'one thousand and fifty cedis'],
    [1500, 'one thousand five hundred cedis'],
    [1102.5, 'one thousand one hundred and two cedis and fifty pesewas'],
    [91.875, 'ninety-one cedis and eighty-eight pesewas'],
    [12345, 'twelve thousand three hundred and forty-five cedis'],
    [1, 'one cedi'],
  ])('says %d in full', (amount, words) => {
    expect(spokenCedis(amount)).toBe(words);
  });
});

describe('spokenTime', () => {
  it.each([
    [0, 0, 'midnight'],
    [0, 30, 'twelve thirty AM'],
    [10, 0, 'ten AM'],
    [10, 5, 'ten oh five AM'],
    [12, 0, 'twelve noon'],
    [12, 45, 'twelve forty-five PM'],
    [15, 0, 'three PM'],
    [23, 59, 'eleven fifty-nine PM'],
  ])('says %d:%d the way people do', (hour, minute, words) => {
    expect(spokenTime(hour, minute)).toBe(words);
  });

  it('isUsedForDatesReadToCallers', () => {
    expect(spokenDateTime('2026-12-25T10:00:00Z')).toBe('Friday 25 December at ten AM');
    expect(spokenDateTime('2026-12-27T15:00:00Z')).toBe('Sunday 27 December at three PM');
  });
});

describe('SpokenNumbers', () => {
  const cases: [string, string][] = [
    ['It is 1500 cedis in total.', 'It is one thousand five hundred cedis in total.'],
    ['It is 1,000 Ghana cedis.', 'It is one thousand cedis.'],
    ['That is GHS 1,102.50. Okay?', 'That is one thousand one hundred and two cedis and fifty pesewas. Okay?'],
    ['Pay 1102.50 cedis', 'Pay one thousand one hundred and two cedis and fifty pesewas'],
    ['It is fifteen hundred cedis.', 'It is one thousand five hundred cedis.'],
    ['It is Ten hundred and fifty cedis.', 'It is one thousand and fifty cedis.'],
    ['About twenty-five hundred cedis.', 'About two thousand five hundred cedis.'],
    ['The Honda Civic 2021 at ten AM on 25 December.', 'The Honda Civic 2021 at ten AM on 25 December.'],
    ['Is it 0244 918 365?', 'Is it 0244 918 365?'],
    ['Booking RR-1001, at 1500', 'Booking RR-1001, at 1500'],
    ['Pickup is Friday at 10:00, return at 15:00.', 'Pickup is Friday at ten AM, return at three PM.'],
    ['From 10:00 to 18:30 on Sunday', 'From ten AM to six thirty PM on Sunday'],
    ['At 10:00 AM or 3:30pm?', 'At ten AM or three thirty PM?'],
    ['At 3:30 p.m, okay?', 'At three thirty PM, okay?'],
    ['Pickup at 1500 hours.', 'Pickup at three PM.'],
    ['Pickup at fifteen hundred hours, okay?', 'Pickup at three PM, okay?'],
    ['Pickup at ten hundred on Friday.', 'Pickup at ten hundred on Friday.'],
    ['Search 2026-12-25T10:00:00Z now', 'Search 2026-12-25T10:00:00Z now'],
    ['Search 10:00Z now', 'Search 10:00Z now'],
    ['You have it for 24 hours.', 'You have it for 24 hours.'],
  ];

  it.each(cases)('rewrites only prices and times: %s', (text, expected) => {
    for (const size of [1, 2, 3, 5, 200]) expect(streamed(text, size)).toBe(expected);
  });

  it.each([
    ['Pickup is at 10:00 a.m. on Friday.', 'Pickup is at ten AM. on Friday.'],
    ['Return at 10:00 p.m. please', 'Return at ten PM. please'],
    ['At 12:30 p.m. okay?', 'At twelve thirty PM. okay?'],
  ])('reads a time the same wherever the model splits it: %s', (text, expected) => {
    for (let at = 1; at < text.length; at++) {
      const words = new SpokenNumbers();
      expect(words.push(text.slice(0, at)) + words.push(text.slice(at)) + words.flush(), `split at ${at}`).toBe(expected);
    }
    for (const size of [1, 2, 3, 5]) expect(streamed(text, size)).toBe(expected);
  });

  it.each([
    ['GHS 500,50 a day', 'five hundred cedis and fifty pesewas a day'],
    ['It is 500,50 cedis.', 'It is five hundred cedis and fifty pesewas.'],
    ['It is 1,102.50 cedis.', 'It is one thousand one hundred and two cedis and fifty pesewas.'],
    ['It is 1,000,000 cedis.', 'It is one million cedis.'],
    ['GHS 500, and fees', 'five hundred cedis, and fees'],
    ['GHS 1.500,50 a day', 'GHS 1.500,50 a day'],
    ['It is 1,5000 cedis.', 'It is 1,5000 cedis.'],
  ])('never makes a price bigger because of a comma: %s', (text, expected) => {
    for (const size of [1, 2, 3, 5, 200]) expect(streamed(text, size)).toBe(expected);
  });

  it('doesNotHoldBackOrdinaryWords', () => {
    expect(new SpokenNumbers().push('We have two cars free. ')).toBe('We have two cars free. ');
  });
});
