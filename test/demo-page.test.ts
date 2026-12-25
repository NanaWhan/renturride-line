import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SCRIPT = readFileSync(new URL('../public/demo.js', import.meta.url), 'utf8');
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

class FakeElement {
  children: FakeElement[] = [];
  dataset: Record<string, string> = {};
  style = { setProperty: () => undefined };
  classList = { add: () => undefined, remove: () => undefined, toggle: () => undefined, contains: () => false };
  textContent = '';
  href = '';
  value = '';
  hidden = false;
  disabled = false;
  private readonly listeners: Record<string, ((event?: unknown) => void)[]> = {};
  appendChild(child: FakeElement) {
    this.children.push(child);
    return child;
  }
  addEventListener(name: string, listener: (event?: unknown) => void) {
    (this.listeners[name] ??= []).push(listener);
  }
  click() {
    for (const listener of this.listeners.click ?? []) listener();
  }
  press(key: string) {
    for (const listener of this.listeners.keydown ?? []) listener({ key, preventDefault: () => undefined });
  }
  setAttribute() {}
  removeAttribute(name: string) {
    if (name === 'href') this.href = '';
  }
  focus: () => void = () => undefined;
  select() {}
  remove() {}
  querySelectorAll() {
    return [];
  }
  querySelector() {
    return null;
  }
}

interface Reply {
  after: number;
  body: unknown;
  status?: number;
}

function open(respond: (url: URL, code?: string) => Reply, storage = new Map<string, string>()) {
  const elements = new Map<string, FakeElement>();
  const byId = (id: string) => {
    const found = elements.get(id) ?? new FakeElement();
    found.focus = () => void (focused = id);
    elements.set(id, found);
    return found;
  };
  const phones: string[] = [];
  const dropped: string[] = [];
  let focused = '';
  const listeners: Record<string, (() => void)[]> = {};
  const fire = (name: string) => listeners[name]?.forEach((listener) => listener());
  const call = { on: (name: string, listener: () => void) => (listeners[name] ??= []).push(listener), disconnect() {}, mute() {} };
  class Device {
    constructor(private readonly token: string) {}
    on() {}
    destroy() {
      dropped.push(this.token);
    }
    updateToken() {}
    register() {
      phones.push(`listens ${this.token}`);
      return Promise.resolve();
    }
    unregister() {
      dropped.push(this.token);
      return Promise.resolve();
    }
    connect() {
      phones.push(`calls ${this.token}`);
      return Promise.resolve(call);
    }
  }
  const document = {
    body: new FakeElement(),
    getElementById: byId,
    createElement: () => new FakeElement(),
    addEventListener: () => undefined,
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const posts: unknown[] = [];
  const fetch = (path: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    if (init?.method === 'POST') posts.push(JSON.parse(init.body ?? 'null'));
    const { after, body, status = 200 } = respond(new URL(path, 'https://demo.test'), init?.headers?.['x-access-code']);
    return new Promise((resolve) => {
      setTimeout(() => resolve({ ok: status < 400, status, json: () => Promise.resolve(structuredClone(body)) }), after);
    });
  };
  const window = {
    matchMedia: () => ({ matches: true, addEventListener: () => undefined }),
    addEventListener: () => undefined,
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
  };
  const globals = {
    window,
    document,
    fetch,
    URL,
    Twilio: { Device },
    getComputedStyle: () => ({}),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  runInNewContext(SCRIPT, globals);
  const links = (el: FakeElement): string[] => [...(el.href ? [el.href] : []), ...el.children.flatMap(links)];
  return {
    byId,
    phones,
    dropped,
    focused: () => focused,
    posts,
    hangUp: () => fire('disconnect'),
    answer: () => fire('accept'),
    links: () => links(byId('thread')),
  };
}

function tokens(pairs: { pair: string; after: number; status?: number }[]) {
  return (url: URL): Reply => {
    const role = url.searchParams.get('role');
    const given = url.searchParams.get('pair');
    if (given) return { after: 10, body: { token: `${role}-${given}`, pair: given } };
    const next = pairs.shift()!;
    if (next.status) return { after: next.after, status: next.status, body: { error: 'down' } };
    return { after: next.after, body: { token: `${role}-${next.pair}`, pair: next.pair } };
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the demo page', () => {
  it('saysCallsAreRecordedBeforeAnyoneClicksCall', () => {
    const html = readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
    expect(/id="renter-idle"[^>]*>([^<]*)</.exec(html)?.[1]).toContain('Calls are recorded');
  });

  it('ringsTheOwnerPhoneOfTheSamePairWhenCallIsClickedEarly', async () => {
    const page = open(
      tokens([
        { pair: 'A', after: 300 },
        { pair: 'B', after: 500 },
      ]),
    );
    page.byId('renter-call').click();
    await tick(2000);
    expect(page.phones.sort()).toEqual(['calls renter-A', 'listens owner-A']);
  });

  it('stillCallsWhenThePageCouldNotGetItsFirstToken', async () => {
    const page = open(
      tokens([
        { pair: '', after: 300, status: 500 },
        { pair: 'B', after: 100 },
      ]),
    );
    page.byId('renter-call').click();
    await tick(2000);
    expect(page.phones.sort()).toEqual(['calls renter-B', 'listens owner-B']);
  });

  it('saysTheDailyLimitIsReachedAndPlacesNoCall', async () => {
    const token = tokens([{ pair: 'A', after: 10 }]);
    const page = open((url) =>
      url.searchParams.get('placing') === '1' ? { after: 10, status: 429, body: { error: 'daily_limit' } } : token(url),
    );
    await tick(100);
    page.byId('renter-call').click();
    await tick(100);
    expect(page.byId('renter-idle').textContent).toBe("Today's demo calls are used up. Watch the sample call, or try again tomorrow.");
    expect(page.byId('renter-call').disabled).toBe(false);
    expect(page.phones).toEqual(['listens owner-A']);
  });

  it('saysThePhoneCreditIsUsedUpAndPlacesNoCall', async () => {
    const token = tokens([{ pair: 'A', after: 10 }]);
    const page = open((url) =>
      url.searchParams.get('placing') === '1' ? { after: 10, status: 503, body: { error: 'out_of_credit' } } : token(url),
    );
    await tick(100);
    page.byId('renter-call').click();
    await tick(100);
    expect(page.byId('renter-idle').textContent).toBe('The phone credit for this demo is used up. You can still watch the sample call.');
    expect(page.byId('renter-call').disabled).toBe(false);
    expect(page.phones).toEqual(['listens owner-A']);
  });

  it('asksForRoomOnlyWhenACallIsPlaced', async () => {
    const asked: string[] = [];
    const token = tokens([{ pair: 'A', after: 300 }]);
    const page = open((url) => {
      if (url.pathname === '/token') asked.push(`${url.searchParams.get('role')} ${url.searchParams.get('placing')}`);
      return token(url);
    });
    page.byId('renter-call').click();
    await tick(2000);
    expect(asked.sort()).toEqual(['owner null', 'renter 1', 'renter null']);
    expect(page.phones.sort()).toEqual(['calls renter-A', 'listens owner-A']);
  });

  function guarded(right: string) {
    const token = tokens([{ pair: 'A', after: 10 }]);
    const tried: (string | undefined)[] = [];
    const respond = (url: URL, code?: string): Reply => {
      if (url.pathname !== '/token') return { after: 5, body: { events: [] } };
      const placing = url.searchParams.get('placing') === '1';
      if (placing) tried.push(code);
      if (placing && code !== right) return { after: 10, status: 401, body: { error: 'access_code' } };
      const reply = token(url);
      const needsCode = url.searchParams.get('role') === 'renter' && !placing;
      return needsCode ? { ...reply, body: { ...(reply.body as object), codeNeeded: true } } : reply;
    };
    return { respond, tried };
  }

  it('hidesTheCodeBoxUntilTheServerAsksForACode', async () => {
    const html = readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
    expect(html).toMatch(/id="code-row"[^>]*hidden/);
    const page = open(guarded('right-code').respond);
    page.byId('code-row').hidden = true;
    await tick(100);
    expect(page.byId('code-row').hidden).toBe(false);
    expect(page.phones).toEqual(['listens owner-A']);
  });

  it('asksForTheCodeBeforePlacingACall', async () => {
    const server = guarded('right-code');
    const page = open(server.respond);
    await tick(100);
    page.byId('renter-call').click();
    await tick(100);
    expect(page.byId('renter-idle').textContent).toBe('Enter the judge code, or watch the sample call.');
    expect(server.tried).toEqual([]);
    expect(page.phones).toEqual(['listens owner-A']);
  });

  it('saysTheCodeIsWrongAndLetsThemTryAgain', async () => {
    const storage = new Map<string, string>();
    const server = guarded('right-code');
    const page = open(server.respond, storage);
    await tick(100);
    page.byId('call-code').value = 'wrong-code';
    page.byId('renter-call').click();
    await tick(100);
    expect(page.byId('renter-idle').textContent).toBe('That code did not work. Check it and try again.');
    expect(page.byId('renter-call').disabled).toBe(false);
    expect(page.phones).toEqual(['listens owner-A']);
    expect(storage.size).toBe(0);
    expect(page.focused()).toBe('call-code');
    page.byId('call-code').value = ' right-code ';
    page.byId('call-code').press('a');
    page.byId('call-code').press('Enter');
    await tick(100);
    expect(server.tried).toEqual(['wrong-code', 'right-code']);
    expect(page.phones).toEqual(['listens owner-A', 'calls renter-A']);
  });

  it('keepsListeningForACallBackWhenALaterCodeIsRefused', async () => {
    const page = open(guarded('right-code').respond);
    await tick(100);
    page.byId('call-code').value = 'right-code';
    page.byId('renter-call').click();
    await tick(100);
    page.hangUp();
    await tick(100);
    expect(page.phones).toContain('listens renter-A');
    page.byId('call-code').value = 'wrong-code';
    page.byId('renter-call').click();
    await tick(100);
    expect(page.dropped).toEqual([]);
    page.byId('call-code').value = 'right-code';
    page.byId('renter-call').click();
    await tick(100);
    expect(page.dropped).toEqual(['renter-A']);
    expect(page.phones.filter((entry) => entry === 'calls renter-A')).toHaveLength(2);
  });

  it('forgetsTheCodeOfACallThatWasGivenUp', async () => {
    const storage = new Map<string, string>();
    const server = guarded('right-code');
    const page = open((url, code) => ({ ...server.respond(url, code), after: code === 'right-code' ? 500 : 10 }), storage);
    await tick(100);
    page.byId('call-code').value = 'right-code';
    page.byId('renter-call').click();
    await tick(50);
    page.byId('renter-hangup').click();
    page.byId('call-code').value = 'wrong-code';
    page.byId('renter-call').click();
    await tick(1000);
    expect(storage.size).toBe(0);
  });

  it('remembersAWorkingCodeAfterAReload', async () => {
    const storage = new Map<string, string>();
    const first = open(guarded('right-code').respond, storage);
    await tick(100);
    first.byId('call-code').value = 'right-code';
    first.byId('renter-call').click();
    await tick(100);
    const page = open(guarded('right-code').respond, storage);
    await tick(100);
    expect(page.byId('call-code').value).toBe('right-code');
    page.byId('renter-call').click();
    await tick(100);
    expect(page.phones).toContain('calls renter-A');
  });

  async function pollWith(replies: Reply[]) {
    const token = tokens([{ pair: 'A', after: 10 }]);
    const page = open((url) => (url.pathname === '/token' ? token(url) : (replies.shift() ?? { after: 5, body: { events: [] } })));
    await tick(100);
    page.byId('renter-call').click();
    await tick(100);
    page.answer();
    await tick(8000);
    return page.links();
  }
  const link = (paymentLink: string, after = 5): Reply => ({ after, body: { events: [], paymentLink: { car: 'Corolla', paymentLink } } });
  const first = 'https://checkout.paystack.com/first';
  const second = 'https://checkout.paystack.com/second';

  it('disablesThePayButtonWhenTheBookingIsCancelled', async () => {
    const token = tokens([{ pair: 'A', after: 10 }]);
    const replies = [link(first), { after: 5, body: { paymentLink: null } }];
    const page = open((url) => (url.pathname === '/token' ? token(url) : (replies.shift() ?? { after: 5, body: {} })));
    await tick(100);
    page.byId('renter-call').click();
    await tick(100);
    page.answer();
    await tick(100);
    expect(page.links()).toEqual([first]);
    await tick(8000);
    expect(page.links()).toEqual([]);
    expect(page.byId('thread').children.at(-1)?.children.at(-1)?.textContent).toContain('booking was cancelled');
  });

  it('withdrawsAnOlderButtonWithoutDisablingTheNewOne', async () => {
    const newer = { bookingId: 'b2', car: 'Fit', paymentLink: second };
    expect(
      await pollWith([
        { after: 5, body: { paymentLink: { bookingId: 'b1', car: 'Corolla', paymentLink: first } } },
        { after: 5, body: { paymentLink: newer } },
        { after: 5, body: { paymentLink: newer, cancelledBookings: ['b1'] } },
      ]),
    ).toEqual([second]);
  });

  it('neverShowsAnOldLinkAsTheNewestOne', async () => {
    expect(await pollWith([link(first), link(first, 3500), link(second), link(second), link(second), link(second)])).toEqual([
      first,
      second,
    ]);
  });

  it.each(['javascript:alert(1)//checkout.paystack.com', 'http://checkout.paystack.com/x', 'https://paystack.com.evil.test/x', 'nonsense'])(
    'showsNoPayButtonFor %s',
    async (bad) => {
      expect(await pollWith([link(bad), link(first)])).toEqual([first]);
    },
  );

  const asked = {
    bookingId: 'b1',
    car: 'Kia Rio 2018',
    start: '2027-01-18T10:00:00Z',
    end: '2027-01-20T10:00:00Z',
    area: 'Tema',
    expiresAt: '',
    status: 'open',
  };

  async function ownerTexted(answerWith: Reply) {
    const token = tokens([{ pair: 'A', after: 10 }]);
    let ownerText: unknown = asked;
    const page = open((url) => {
      if (url.pathname === '/token') return token(url);
      if (url.pathname === '/demo/owner-answer') return answerWith;
      return { after: 5, body: { events: [], ownerText } };
    });
    page.byId('owner-text').hidden = true;
    await tick(100);
    page.byId('renter-call').click();
    await tick(100);
    page.answer();
    await tick(1500);
    return { ...page, set: (next: unknown) => (ownerText = next) };
  }

  it('showsTheOwnerTextAndSendsOneAnswer', async () => {
    const page = await ownerTexted({ after: 300, body: { status: 'yes' } });
    expect(page.byId('owner-text').hidden).toBe(false);
    expect(page.byId('owner-text-body').textContent).toBe('Is your Kia Rio 2018 free, Mon 18 Jan 10:00 to Wed 20 Jan 10:00, pickup Tema?');
    page.byId('owner-text-yes').click();
    page.byId('owner-text-yes').click();
    page.byId('owner-text-no').click();
    expect(page.byId('owner-text-yes').disabled).toBe(true);
    await tick(350);
    expect(page.posts).toEqual([{ pair: 'A', bookingId: 'b1', answer: 'yes' }]);
    expect(page.byId('owner-text-actions').hidden).toBe(true);
    expect(page.byId('owner-text-body').textContent).toContain('You said yes');
  });

  it('letsTheOwnerTryAgainWhenTheAnswerDidNotSave', async () => {
    const page = await ownerTexted({ after: 50, status: 502, body: { error: 'not_saved' } });
    page.byId('owner-text-no').click();
    await tick(2500);
    expect(page.byId('owner-text-note').textContent).toContain('did not save');
    expect(page.byId('owner-text-actions').hidden).toBe(false);
    expect(page.byId('owner-text-no').disabled).toBe(false);
  });

  it('saysTheRequestIsClosedWhenItIsCancelled', async () => {
    const page = await ownerTexted({ after: 5, body: {} });
    page.set({ ...asked, status: 'closed' });
    await tick(1500);
    expect(page.byId('owner-text-actions').hidden).toBe(true);
    expect(page.byId('owner-text-body').textContent).toContain('no longer open');
  });

  it('pointsTheCallerToTheOwnerTextAfterTheCallEnds', async () => {
    const page = await ownerTexted({ after: 5, body: {} });
    page.hangUp();
    expect(page.byId('renter-idle').textContent).toContain("text on the owner's phone");
  });
});
