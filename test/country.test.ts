import { describe, expect, it } from 'vitest';
import { numberWithCountry, spokenPhone } from '../src/country.js';
import type { ChatMessage } from '../src/llm/types.js';
import { phonesIn } from '../src/speech.js';

const ai = (content: string): ChatMessage => ({ role: 'assistant', content });
const caller = (content: string): ChatMessage => ({ role: 'user', content });
const readBack = ai('I have that number. Is that right?');

describe('numberWithCountry', () => {
  it.each([
    ['202-555-0147', "It's a US number.", '+12025550147'],
    ['202 555 0147', 'Yes, American.', '+12025550147'],
    ['two zero two, five five five, zero one four seven', 'The United States', '+12025550147'],
    ['202 555 0147', 'its a us number', '+12025550147'],
    ['07700 900123', "Yes, it's a UK number.", '+447700900123'],
    ['06 12 34 56 78', 'France', '+33612345678'],
    ['202 555 0147', "It's a U.S. number.", '+12025550147'],
    ['202 555 0147', 'us', '+12025550147'],
    ['202 555 0147', 'The States', '+12025550147'],
    ['0803 123 4567', "I'm calling from Nigeria", '+2348031234567'],
    ['050 123 4567', "It's a Dubai number", '+971501234567'],
  ])('puts the code on %s after "%s"', (said, answer, phone) => {
    expect(numberWithCountry([ai('What is your mobile number?'), caller(said), readBack, caller(answer)])).toBe(phone);
  });

  it('readsANumberAndItsCountryFromOneReply', () => {
    expect(numberWithCountry([ai('What is your mobile number?'), caller("It's a US number, 202 555 0147")])).toBe('+12025550147');
  });

  it.each([
    ['a country it does not know', '202 555 0147', "It's a Narnian number."],
    ['a number too short for the country', '555 0147', "It's a US number."],
    ['a caller who says no', '202 555 0147', "No, it's not a US number."],
    ['a question', '202 555 0147', 'Do you take US numbers?'],
    ['two countries', '7125550147', 'UK US number'],
    ['Ghana or somewhere else', '050 123 4567', 'Ghana or Dubai number'],
    ['the word us', '202 555 0147', 'Please call us on it'],
    ['a number that already has its code', '+1 202 555 0147', "It's a US number."],
    ['a caller who cancels', '202 555 0147', 'Cancel the US number'],
  ])('leaves %s to the assistant', (_why, said, answer) => {
    expect(numberWithCountry([ai('What is your mobile number?'), caller(said), readBack, caller(answer)])).toBeUndefined();
  });

  it('ignoresACountryWhenTheTalkIsNotAboutANumber', () => {
    const talk = [ai('What is your mobile number?'), caller('202 555 0147'), ai('Which car would you like?'), caller('The American one')];
    expect(numberWithCountry(talk)).toBeUndefined();
  });

  it('findsTheNumberWhenACorrectionGaveAllOfItAgain', () => {
    const talk = [ai('What is your mobile number?'), caller('202 555 0148'), readBack, caller('No, 202 555 0147'), readBack];
    expect(numberWithCountry([...talk, caller("It's a US number")])).toBe('+12025550147');
  });

  it('findsTheNumberWhenTheCountryIsAskedAfterAYes', () => {
    const talk = [ai('What is your mobile number?'), caller('06 12 34 56 78'), readBack, caller("Yes, that's correct.")];
    expect(numberWithCountry([...talk, ai('Which country is this number from?'), caller('France.')])).toBe('+33612345678');
  });

  it('neverReadsBackANumberTheCallerJustCorrected', () => {
    const talk = [ai('What is your mobile number?'), caller('202 555 0148'), readBack, caller('No, the last digit is seven'), readBack];
    expect(numberWithCountry([...talk, caller("It's a US number")])).toBeUndefined();
  });

  it.each([
    ['202 555 0147', "It's a US number and my name is John"],
    ['202 555 0147', 'CALL US BACK ON IT'],
    ['98123 45678', 'I live near the Indian Ocean'],
    ['050 123 4567', 'Yes, I live in Dubai'],
    ['050 123 4567', "I'm calling from Dubai"],
  ])('leavesAnAnswerThatSaysMoreThanTheCountry: %s, "%s"', (said, answer) => {
    expect(numberWithCountry([ai('What is your mobile number?'), caller(said), readBack, caller(answer)])).toBeUndefined();
  });

  it.each(["What's your mobile?", 'What is the best phone to reach you on?'])('findsTheNumberAfter "%s"', (asked) => {
    const talk = [ai(asked), caller('202 555 0147'), ai('Which country?'), caller('US.')];
    expect(numberWithCountry(talk)).toBe('+12025550147');
  });

  it('neverReadsDatesAsANumber', () => {
    const talk = [ai('What car do you need, and when?'), caller('2027-01-11 at 10.'), ai('What is your mobile number?'), caller('US.')];
    expect(numberWithCountry(talk)).toBeUndefined();
  });

  it.each([
    ['202 555 0147 or 1', "It's a US number"],
    ['2 cars, 02 555 0147', "It's a US number"],
  ])('leavesDigitsThatAreNotOneNumber: %s', (said, answer) => {
    expect(numberWithCountry([ai('What is your mobile number?'), caller(said), readBack, caller(answer)])).toBeUndefined();
  });

  it('ignoresACountryAfterTalkOfAReferenceNumber', () => {
    const talk = [
      ai('What is your mobile number?'),
      caller('202 555 0147'),
      ai('Your reference number is on the page.'),
      caller('American one'),
    ];
    expect(numberWithCountry(talk)).toBeUndefined();
  });

  it('leavesANumberThatWasJustReadBackWithItsCode', () => {
    const talk = [
      ai('What is your mobile number?'),
      caller('202 555 0147'),
      ai(`So that's ${spokenPhone('+12025550147')}. Is that right?`),
      caller("Yes, it's a US number"),
    ];
    expect(numberWithCountry(talk)).toBeUndefined();
  });

  it.each(['+12025550147', '+447700900123', '+33612345678', '+2348031234567', '+971501234567'])(
    'says %s so it can be read back',
    (phone) => {
      expect(phonesIn(`So that's ${spokenPhone(phone)}. Is that right?`)).toEqual([phone]);
    },
  );
});
