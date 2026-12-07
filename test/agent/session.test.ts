import { describe, expect, it } from 'vitest';
import { CallSession, applyInterrupt } from '../../src/agent/session.js';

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
  it('trimKeepsFactsAndLastSixTurns', () => {
    const s = sessionWithTurns(9);
    s.facts.dates = 'Fri 10am to Sun 6pm';
    s.facts.area = 'East Legon';
    const messages = s.trimmedMessages('SYSTEM');
    expect(messages[0]).toEqual({ role: 'system', content: 'SYSTEM' });
    expect(messages[1]).toEqual({ role: 'system', content: 'Known so far: dates: Fri 10am to Sun 6pm; area: East Legon.' });
    const users = messages.filter((m) => m.role === 'user').map((m) => ('content' in m ? m.content : ''));
    expect(users).toEqual(['user 4', 'user 5', 'user 6', 'user 7', 'user 8', 'user 9']);
    expect(messages.some((m) => m.role === 'tool')).toBe(true);
    expect(messages.at(-1)).toEqual({ role: 'assistant', content: 'assistant 9' });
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

describe('applyInterrupt', () => {
  it('interruptTruncatesAndAborts', () => {
    const s = new CallSession('CA1', 'renter');
    s.history.push({ role: 'user', content: 'Any cars?' });
    s.history.push({ role: 'assistant', content: 'I found a Toyota Corolla for 450 cedis a day and a Honda Fit' });
    const signal = s.startTurn();
    applyInterrupt(s, 'I found a Toyota Corolla');
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'I found a Toyota Corolla' });
    expect(signal.aborted).toBe(true);
  });

  it('keepsTextWhenUtteranceNotFound', () => {
    const s = new CallSession('CA1', 'renter');
    s.history.push({ role: 'assistant', content: 'Hello there' });
    applyInterrupt(s, 'something else');
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'Hello there' });
  });

  it('dropsAssistantTextWhenNothingWasHeard', () => {
    const s = new CallSession('CA1', 'renter');
    s.history.push({ role: 'user', content: 'Hi' });
    s.history.push({ role: 'assistant', content: 'Hello there' });
    applyInterrupt(s, '');
    expect(s.history).toEqual([{ role: 'user', content: 'Hi' }]);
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

