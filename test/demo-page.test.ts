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
  private readonly listeners: Record<string, (() => void)[]> = {};
  appendChild(child: FakeElement) {
    this.children.push(child);
    return child;
  }
  addEventListener(name: string, listener: () => void) {
    (this.listeners[name] ??= []).push(listener);
  }
  click() {
    for (const listener of this.listeners.click ?? []) listener();
  }
  setAttribute() {}
  removeAttribute(name: string) {
    if (name === 'href') this.href = '';
  }
  focus() {}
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

function open(respond: (url: URL) => Reply) {
  const elements = new Map<string, FakeElement>();
  const byId = (id: string) => {
    const found = elements.get(id) ?? new FakeElement();
    elements.set(id, found);
    return found;
  };
  const phones: string[] = [];
  const listeners: Record<string, () => void> = {};
  const call = { on: (name: string, listener: () => void) => (listeners[name] ??= listener), disconnect() {}, mute() {} };
  class Device {
    constructor(private readonly token: string) {}
    on() {}
    destroy() {}
    updateToken() {}
    register() {
      phones.push(`listens ${this.token}`);
      return Promise.resolve();
    }
    unregister() {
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
  const fetch = (path: string) => {
    const { after, body, status = 200 } = respond(new URL(path, 'https://demo.test'));
    return new Promise((resolve) => {
      setTimeout(() => resolve({ ok: status < 400, status, json: () => Promise.resolve(body) }), after);
    });
  };
  const window = { matchMedia: () => ({ matches: true, addEventListener: () => undefined }), addEventListener: () => undefined };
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
  return { byId, phones, answer: () => listeners.accept?.(), links: () => links(byId('thread')) };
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
});
