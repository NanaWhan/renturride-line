import { describe, expect, it } from 'vitest';
import { systemPromptFor } from '../../src/agent/prompts.js';

describe('systemPromptFor', () => {
  const now = new Date('2026-12-07T09:15:00Z');

  it('renterPromptStatesTodayAndRules', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toContain('Today is Monday 7 December 2026, nine fifteen AM Ghana time (UTC).');
    expect(prompt).toContain('AI assistant');
    expect(prompt).toMatch(/read the exact dates and times back/i);
    expect(prompt).toMatch(/never invent/i);
  });

  it('ownerPromptDisclosesAi', () => {
    expect(systemPromptFor('owner', now)).toContain('AI assistant');
  });

  it('ownerPromptExplainsRecordingAndRepeatOnce', () => {
    const prompt = systemPromptFor('owner', now);
    expect(prompt).toContain('record_owner_answer');
    expect(prompt).toMatch(/ask once more/i);
    expect(prompt).toMatch(/no_answer/);
    expect(prompt).toMatch(/busyUntil/);
  });

  it('renterPromptAsksForPlainSpeechOnly', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/spoken aloud/i);
    expect(prompt).toMatch(/no markdown/i);
  });

  it('renterPromptForbidsOfferingWhatToolsCannotDo', () => {
    expect(systemPromptFor('renter', now)).toMatch(/only offer what your tools can do/i);
  });

  it('renterPromptSearchesBeforeAskingOptionalWishes', () => {
    expect(systemPromptFor('renter', now)).toMatch(/call search_cars before asking about budget or gearbox/i);
  });

  it('renterPromptSearchesStraightAwayWhenTheFirstMessageHasEverything', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toContain(
      "If the caller's first message already gives the pickup and return days and times, call search_cars straight away, before saying anything else. A day with no year means the next one from today.",
    );
    expect(prompt).toContain('call search_cars before asking about budget or gearbox');
  });

  it('ownerPromptAsksForPlainSpeechOnly', () => {
    expect(systemPromptFor('owner', now)).toMatch(/no markdown/i);
  });

  it('renterPromptSaysToConfirmWithOwnerAfterHold', () => {
    expect(systemPromptFor('renter', now)).toMatch(/confirm_with_owner/);
  });

  it('renterPromptAsksOneShortQuestionAndNeverInventsPhoneNumbers', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/one short question at a time/i);
    expect(prompt).toMatch(/caller names or phone numbers/i);
    expect(prompt).toMatch(/repeat it back digit by digit/i);
  });

  it('renterPromptCoversSpecificModelAndAccraAreas', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/specific car make or model/i);
    expect(prompt).toMatch(/East Legon, Airport Residential, Osu, and Tema/);
    expect(prompt).toMatch(/without an area filter/i);
    expect(prompt).toMatch(/airport, use Airport Residential/i);
    expect(prompt).toMatch(/never dead-end the call/i);
    expect(prompt).toMatch(/helpful local concierge/i);
    expect(prompt).toMatch(/respond to the caller's latest question or request first/i);
    expect(prompt).toMatch(/drop your previous question immediately/i);
    expect(prompt).toMatch(/tomorrow at ten AM to the next day at ten AM with/i);
    expect(prompt).toMatch(/US dollar equivalent/i);
  });

  it('renterPromptBooksForeignNumbersTheSameWayAndLeavesTheLinkToTheTool', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/number from any country is fine/i);
    expect(prompt).toMatch(/never ask for a Ghana one/i);
    expect(prompt).toMatch(/not ten digits starting zero two or zero five, ask which country/i);
    expect(prompt).toMatch(/send_payment_link says how the link reaches/i);
    expect(prompt).not.toMatch(/demo web page|Ghana mobile numbers only|should text/i);
  });

  it('renterPromptReadsAKnownNumberByItsEndingAndNeverGuessesDigits', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/number ending/i);
    expect(prompt).toMatch(/never guess other digits/i);
  });

  it('renterPromptStaysShortEnoughForTheFreeTokenLimits', () => {
    expect(systemPromptFor('renter', now).length).toBeLessThan(3950);
  });

  it('renterPromptKeepsNotesPrivateAndSendsTheLinkWithoutAskingAgain', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/before any tool call say only: let me check/i);
    expect(prompt).toMatch(/as soon as the owner says yes, call send_payment_link without asking again/i);
  });

  it('renterPromptConfirmsTheDatesOnceAndLeavesPriceSumsToTheSearch', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/never ask about the dates again/i);
    expect(prompt).toMatch(/call create_hold at once/i);
    expect(prompt).toMatch(/price differences only as the search gave them/i);
  });

  it('renterPromptQuotesTheFullPriceAndSaysThousandsInFull', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/daily price and total to pay with insurance and fees/i);
    expect(prompt).toMatch(/say a car's total before they book it/i);
    expect(prompt).toMatch(/one thousand five hundred, never fifteen hundred/i);
  });

  it('renterPromptCancelsWithTheToolAndSaysTheNameBack', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/to cancel, call cancel_hold at once/i);
    expect(prompt).toMatch(/say the name back/i);
  });

  it('renterPromptNeverHoldsUpASearchForTheArea', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toContain('With no area given, search all of Accra without asking.');
    expect(prompt).not.toMatch(/times and area/);
  });

  it('renterPromptOffersOneCarFirstAndMoreOnlyWhenAsked', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/after a search, offer one car only, the best match/i);
    expect(prompt).toMatch(/if they ask what else there is, name at most two more, with daily prices only/i);
    expect(prompt).toMatch(/recommend one real car/i);
    expect(prompt).not.toMatch(/at most three|one or two real cars/i);
  });

  it('renterPromptOnlyAsksForASpellingWhenTheNameIsWrong', () => {
    expect(systemPromptFor('renter', now)).toMatch(/ask for a spelling only if they say it is wrong/i);
  });

  it('renterPromptListsTheComingDaysSoTheModelNeverWorksOutDates', () => {
    const prompt = systemPromptFor('renter', new Date('2026-12-28T23:30:00Z'));
    expect(prompt).toContain(
      'Coming days: Tuesday 29 December 2026-12-29, Wednesday 30 December 2026-12-30, Thursday 31 December 2026-12-31, Friday 1 January 2027-01-01, Saturday 2 January 2027-01-02, Sunday 3 January 2027-01-03, Monday 4 January 2027-01-04.',
    );
  });
});
