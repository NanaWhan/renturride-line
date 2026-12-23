import { describe, expect, it } from 'vitest';
import { withSpelling } from '../src/speech.js';

describe('withSpelling', () => {
  it('joinsTheLettersACallerSpelled', () => {
    const said = "Wait. You got my name wrong. I said it's Nana. Sekyi, s e k y I, and then Kwan q u a n s a h.";
    expect(withSpelling(said)).toBe(
      `${said} (Spelled letter by letter: Sekyi, Quansah. Use exactly these letters, not what the word sounds like.)`,
    );
  });

  it.each([
    ["That's not right. The Kwanzaa is q u a n s a h.", 'Quansah'],
    ['It is Q-U-A-N-S-A-H', 'Quansah'],
    ['Q, U, A, N, S, A, H', 'Quansah'],
    ['Q. U. A. N. S. A. H.', 'Quansah'],
    ['Q. U. A. N. S. A. H please', 'Quansah'],
    ['A. M. A. N. D. A.', 'Amanda'],
    ['A M A N D A', 'Amanda'],
    ['K O F I. I need a car.', 'Kofi'],
    ['K. O. F. I. I need a car.', 'Kofi'],
    ["K O F I, I'm in Osu", 'Kofi'],
    ['N A N A. I need a car.', 'Nana'],
    ['N A N A. A small car.', 'Nana'],
    ['S E K Y I. Pickup at 9 a.m. Friday', 'Sekyi'],
  ])('reads %s', (said, name) => {
    expect(withSpelling(said)).toContain(`Spelled letter by letter: ${name}.`);
  });

  it.each([
    'I need a Kia Rio',
    'I, I, I want a car',
    'Plan B, I think',
    'zero two four 4 1 2',
    'At 9 a.m. I pick a car',
    'At nine a. m. I pick a car',
  ])('leaves %s alone', (said) => {
    expect(withSpelling(said)).toBe(said);
  });
});
