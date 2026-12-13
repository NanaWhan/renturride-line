import { describe, expect, it } from 'vitest';
import { systemPromptFor } from '../../src/agent/prompts.js';

describe('systemPromptFor', () => {
  const now = new Date('2026-12-07T09:15:00Z');

  it('renterPromptStatesTodayAndRules', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toContain('Today is Monday 7 December 2026, 09:15 Ghana time (UTC).');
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
      "If the caller's first message already gives the pickup and return days, times and area, call search_cars straight away, before saying anything else. A day with no year means the next one from today.",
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

  it('renterPromptCoversSpecificModelAccraAreasAndGhanaSms', () => {
    const prompt = systemPromptFor('renter', now);
    expect(prompt).toMatch(/specific car make or model/i);
    expect(prompt).toMatch(/East Legon, Airport Residential, Osu, and Tema/);
    expect(prompt).toMatch(/without an area filter/i);
    expect(prompt).toMatch(/airport, use Airport Residential/i);
    expect(prompt).toMatch(/never dead-end the call/i);
    expect(prompt).toMatch(/helpful local concierge/i);
    expect(prompt).toMatch(/respond to the caller's latest question or request first/i);
    expect(prompt).toMatch(/drop your previous question immediately/i);
    expect(prompt).toMatch(/tomorrow at ten AM to the next day at ten AM UTC/i);
    expect(prompt).toMatch(/US dollar equivalent/i);
    expect(prompt).toMatch(/Ghana mobile numbers only/i);
    expect(prompt).toMatch(/demo web page/i);
  });
});
