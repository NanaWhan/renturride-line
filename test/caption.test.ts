import { describe, expect, it } from 'vitest';
import { captionText } from '../src/demo-links.js';

describe('captionText', () => {
  it('keepsALongSpokenReplyWhole', () => {
    const reply = 'I have a white Honda Civic 2021 in East Legon for 480 cedis a day. '.repeat(4).trim();
    expect(captionText(reply)).toBe(reply);
  });

  it('collapsesLineBreaksAndSpaces', () => {
    expect(captionText('  Hello \n  there ')).toBe('Hello there');
  });

  it('cutsRunawayTextAt600Characters', () => {
    const cut = captionText('a'.repeat(700));
    expect(cut).toHaveLength(600);
    expect(cut.endsWith('…')).toBe(true);
  });
});
