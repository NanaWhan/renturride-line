import { describe, expect, it } from 'vitest';
import { FILLER, STILL_WORKING } from '../../src/agent/runner.js';
import { CallSession, HOLD_ON, applyInterrupt } from '../../src/agent/session.js';

function sessionWithTurns(n: number): CallSession {
  const s = new CallSession('CA1', 'renter');
  for (let i = 1; i <= n; i++) {
    s.history.push({ role: 'user', content: `user ${i}` });
    if (i === n) {
      s.history.push({ role: 'assistant', toolCalls: [{ id: `t${i}`, name: 'search_cars', args: {} }] });
      s.history.push({ role: 'tool', toolCallId: `t${i}`, name: 'search_cars', content: 'result' });
    }
    s.history.push({ role: 'assistant', content: `assistant ${i}` });
  }
  return s;
}

describe('CallSession', () => {
  it('trimKeepsFactsAndLastFourteenTurns', () => {
    const s = sessionWithTurns(16);
    s.facts.dates = 'Fri 10am to Sun 6pm';
    s.facts.area = 'East Legon';
    const messages = s.trimmedMessages('SYSTEM');
    expect(messages[0]).toEqual({ role: 'system', content: 'SYSTEM' });
    expect(messages[1]).toEqual({ role: 'system', content: 'Known so far: dates: Fri 10am to Sun 6pm; area: East Legon.' });
    const users = messages.filter((m) => m.role === 'user').map((m) => ('content' in m ? m.content : ''));
    expect(users).toEqual([
      'user 3',
      'user 4',
      'user 5',
      'user 6',
      'user 7',
      'user 8',
      'user 9',
      'user 10',
      'user 11',
      'user 12',
      'user 13',
      'user 14',
      'user 15',
      'user 16',
    ]);
    expect(messages.some((m) => m.role === 'tool')).toBe(true);
    expect(messages.at(-1)).toEqual({ role: 'assistant', content: 'assistant 16' });
  });

  it('factsLineGivesOnlyTheLastThreeDigitsAsWords', () => {
    const s = sessionWithTurns(1);
    s.facts.callerPhone = '+233244000405';
    s.facts.customerPhone = '+233200000289';
    s.facts.area = 'Osu';
    const line = s.trimmedMessages('SYSTEM')[1];
    expect(line).toEqual({
      role: 'system',
      content: 'Known so far: callerPhone: number ending in four zero five; customerPhone: number ending in two eight nine; area: Osu.',
    });
    expect(JSON.stringify(s.trimmedMessages('SYSTEM'))).not.toMatch(/\d{4}/);
    expect(s.facts.callerPhone).toBe('+233244000405');
    expect(s.facts.customerPhone).toBe('+233200000289');
  });

  it('aWebCallIsNotAKnownPhoneNumber', () => {
    const s = sessionWithTurns(1);
    s.facts.callerPhone = 'client:renter-a1b2c3d4';
    const line = s.trimmedMessages('SYSTEM')[1];
    expect(line).toEqual({ role: 'system', content: 'Known so far: callerPhone: none, this is a web call.' });
  });

  it('trimOmitsFactsLineWhenNoFacts', () => {
    const s = sessionWithTurns(2);
    const messages = s.trimmedMessages('SYSTEM');
    expect(messages.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(messages).toHaveLength(1 + s.history.length);
  });

  it('startTurnAbortsThePreviousTurn', () => {
    const s = new CallSession('CA1', 'renter');
    const first = s.startTurn();
    const second = s.startTurn();
    expect(first.aborted).toBe(true);
    expect(second.aborted).toBe(false);
    expect(s.turn).toBe(2);
  });
});

function reply(s: CallSession, content: string): AbortSignal {
  const signal = s.startTurn();
  const message = { role: 'assistant' as const, content };
  s.history.push(message);
  s.currentReply = { turn: s.turn, message };
  return signal;
}

describe('applyInterrupt', () => {
  it('interruptTruncatesAndAborts', () => {
    const s = new CallSession('CA1', 'renter');
    s.history.push({ role: 'user', content: 'Any cars?' });
    const signal = reply(s, 'I found a Toyota Corolla for 450 cedis a day and a Honda Fit');
    applyInterrupt(s, 'I found a Toyota Corolla');
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'I found a Toyota Corolla' });
    expect(signal.aborted).toBe(true);
  });

  it('keepsTextWhenUtteranceNotFound', () => {
    const s = new CallSession('CA1', 'renter');
    reply(s, 'Hello there');
    applyInterrupt(s, 'something else');
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'Hello there' });
  });

  it('dropsAssistantTextWhenNothingWasHeard', () => {
    const s = new CallSession('CA1', 'renter');
    s.history.push({ role: 'user', content: 'Hi' });
    reply(s, 'Hello there');
    applyInterrupt(s, '');
    expect(s.history).toEqual([{ role: 'user', content: 'Hi' }]);
  });

  it('anEmptyInterruptBeforeThisTurnSpeaksLeavesTheEarlierReplyAlone', () => {
    const s = new CallSession('CA1', 'renter');
    s.history.push({ role: 'user', content: 'Hi' });
    reply(s, 'Hello there');
    s.history.push({ role: 'user', content: 'Cars in Osu?' });
    s.startTurn();
    applyInterrupt(s, '');
    expect(s.history).toEqual([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello there' },
      { role: 'user', content: 'Cars in Osu?' },
    ]);
  });

  it('aTextualInterruptBeforeThisTurnSpeaksLeavesTheEarlierReplyAlone', () => {
    const s = new CallSession('CA1', 'renter');
    reply(s, 'I found a Toyota Corolla for 450 cedis');
    s.startTurn();
    applyInterrupt(s, 'I found a Toyota');
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'I found a Toyota Corolla for 450 cedis' });
  });

  it.each([
    ['filler', FILLER],
    ['progress line', STILL_WORKING],
    ['hold on line', HOLD_ON],
  ])('trimsTheReplyWhenTheHeardTextStartsWithThe%s', (_name, lead) => {
    const s = new CallSession('CA1', 'renter');
    reply(s, 'I found a Toyota Corolla for 450 cedis');
    applyInterrupt(s, `${lead}I found a Toyota`);
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'I found a Toyota' });
  });

  it('dropsTheReplyWhenOnlyAFillerWasHeard', () => {
    const s = new CallSession('CA1', 'renter');
    reply(s, 'I found a Toyota Corolla');
    applyInterrupt(s, FILLER);
    expect(s.history).toEqual([]);
  });

  it('stillLeavesTheReplyAloneWhenItIsNotFoundAfterTrimmingTheLeadIn', () => {
    const s = new CallSession('CA1', 'renter');
    reply(s, 'I found a Toyota Corolla');
    applyInterrupt(s, `${FILLER}something else`);
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'I found a Toyota Corolla' });
  });

  it('startTurnForgetsTheCurrentReply', () => {
    const s = new CallSession('CA1', 'renter');
    reply(s, 'Hello there');
    expect(s.currentReply?.message.content).toBe('Hello there');
    s.startTurn();
    expect(s.currentReply).toBeUndefined();
  });

  it('trimDropsToolCallsThatNeverGotResults', () => {
    const s = new CallSession('CA1', 'renter');
    s.history.push({ role: 'user', content: 'check the owner' });
    s.history.push({ role: 'assistant', toolCalls: [{ id: 't1', name: 'confirm_with_owner', args: {} }] });
    s.history.push({ role: 'user', content: 'hello?' });
    s.history.push({ role: 'assistant', toolCalls: [{ id: 't2', name: 'confirm_with_owner', args: {} }] });
    s.history.push({ role: 'tool', toolCallId: 't2', name: 'confirm_with_owner', content: 'yes' });
    s.history.push({ role: 'tool', toolCallId: 't1', name: 'confirm_with_owner', content: 'late' });
    const messages = s.trimmedMessages('SYSTEM').slice(1);
    expect(messages).toEqual([
      { role: 'user', content: 'check the owner' },
      { role: 'user', content: 'hello?' },
      { role: 'assistant', toolCalls: [{ id: 't2', name: 'confirm_with_owner', args: {} }] },
      { role: 'tool', toolCallId: 't2', name: 'confirm_with_owner', content: 'yes' },
    ]);
  });
});
