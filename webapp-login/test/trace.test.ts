// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0

// The trace in a happy-dom window whose fetch and WebSocket are fakes that
// record the URLs they were given: nothing reaches the network.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import type { TraceEventView, TraceLocationWindow, TraceSource, TraceWindow } from '../src/trace.ts';
const { attachTrace, traceFromLocation, endTrace, mountTraceIcon } = await import('../src/trace.ts');

const TOKEN = 'header.payload.signature';
const OTHER = 'header.other.signature';

let win: Window;
let fetched: string[];
let sockets: string[];
beforeEach(() => {
  win = new Window({ url: 'https://app.example.com/console/' });
  fetched = [];
  sockets = [];
  const w = win as unknown as Record<string, unknown>;
  w.fetch = async (input: string | URL | Request) => {
    fetched.push(typeof input === 'string' ? input : 'href' in input ? input.href : input.url);
    return new win.Response('') as unknown as Response;
  };
  w.WebSocket = class {
    static readonly OPEN = 1;
    url: string;
    constructor(url: string | URL) {
      this.url = String(url);
      sockets.push(this.url);
    }
  };
});
afterEach(async () => {
  await win.happyDOM.close();
});

const tw = () => win as unknown as TraceWindow;
const lw = () => win as unknown as TraceLocationWindow;
const traceOf = (url: string) => new URL(url, 'https://app.example.com/').searchParams.getAll('trace_id');

test('attached, same-origin fetches carry the token; cross-origin ones do not', async () => {
  attachTrace(TOKEN, tw());
  const f = tw().fetch;
  await f('/api/svc/Method?a=1');
  await f(new URL('https://app.example.com/api/x#h'));
  await f(new win.Request('/api/y', { method: 'POST', body: 'payload' }) as unknown as Request);
  await f('https://elsewhere.example.com/api/z');
  await f('//elsewhere.example.com/api/z');
  await f('http://app.example.com/api/insecure');
  assert.deepEqual(fetched, [
    `https://app.example.com/api/svc/Method?a=1&trace_id=${TOKEN}`,
    `https://app.example.com/api/x?trace_id=${TOKEN}#h`,
    `https://app.example.com/api/y?trace_id=${TOKEN}`,
    'https://elsewhere.example.com/api/z',
    '//elsewhere.example.com/api/z',
    'http://app.example.com/api/insecure',
  ]);
});

test('a traced Request keeps its method, headers and body', async () => {
  let seen: Request | undefined;
  (win as unknown as Record<string, unknown>).fetch = async (r: Request) => { seen = r; return new win.Response(''); };
  attachTrace(TOKEN, tw());
  await tw().fetch(new win.Request('/api/y', { method: 'PUT', body: 'payload', headers: { 'x-a': 'b' } }) as unknown as Request);
  assert.ok(seen);
  assert.equal(seen.method, 'PUT');
  assert.equal(seen.headers.get('x-a'), 'b');
  assert.equal(await seen.text(), 'payload');
  assert.deepEqual(traceOf(seen.url), [TOKEN]);
});

test('an existing trace_id is replaced, not repeated, and other params stay as written', async () => {
  attachTrace(TOKEN, tw());
  await tw().fetch(`/api/x?q=a%20b&trace_id=old&trace%5Fid=old2&z=1`);
  assert.deepEqual(fetched, [`https://app.example.com/api/x?q=a%20b&z=1&trace_id=${TOKEN}`]);
});

test('attached, same-origin WebSockets carry the token; cross-origin ones do not', () => {
  attachTrace(TOKEN, tw());
  const WS = tw().WebSocket;
  new WS('wss://app.example.com/w2s');
  new WS('/w2s?x=1');
  new WS('wss://elsewhere.example.com/w2s');
  new WS('ws://app.example.com/w2s');
  assert.deepEqual(sockets, [
    `wss://app.example.com/w2s?trace_id=${TOKEN}`,
    `wss://app.example.com/w2s?x=1&trace_id=${TOKEN}`,
    'wss://elsewhere.example.com/w2s',
    'ws://app.example.com/w2s',
  ]);
  assert.equal((WS as unknown as { OPEN: number }).OPEN, 1, 'the constants are the original\'s');
});

test('detaching restores fetch and WebSocket, and twice is harmless', async () => {
  const fetch0 = tw().fetch;
  const WebSocket0 = tw().WebSocket;
  const detach = attachTrace(TOKEN, tw());
  assert.notEqual(tw().fetch, fetch0);
  detach();
  detach();
  assert.equal(tw().fetch, fetch0);
  assert.equal(tw().WebSocket, WebSocket0);
  await tw().fetch('/api/x');
  new (tw().WebSocket)('/w2s');
  assert.deepEqual(fetched, ['/api/x'], 'passed on as given');
  assert.deepEqual(sockets, ['/w2s']);
});

test('attaching again replaces the first trace', async () => {
  const fetch0 = tw().fetch;
  const first = attachTrace(TOKEN, tw());
  const second = attachTrace(OTHER, tw());
  await tw().fetch('/api/x');
  assert.deepEqual(traceOf(fetched[0]), [OTHER]);
  first(); // already replaced: leaves the second alone
  await tw().fetch('/api/x');
  assert.deepEqual(traceOf(fetched[1]), [OTHER]);
  second();
  assert.equal(tw().fetch, fetch0);
});

test('a link\'s trace is held for the page, never stored, and taken out of the address bar', () => {
  win.history.replaceState(null, '', `/console/page?a=1&trace_id=${TOKEN}&b=2#frag`);
  assert.equal(traceFromLocation(lw()), TOKEN);
  assert.equal(win.location.href, 'https://app.example.com/console/page?a=1&b=2#frag');
  assert.equal(win.sessionStorage.length, 0, 'a trace token is never stored');
  assert.equal(win.localStorage.length, 0);
  // Asked again on the same page, without it in the URL, the page still has it.
  assert.equal(traceFromLocation(lw()), TOKEN);
  endTrace(lw());
  assert.equal(traceFromLocation(lw()), null);
});

test('the address bar loses a lone trace_id entirely', () => {
  win.history.replaceState(null, '', `/console/?trace_id=${TOKEN}`);
  assert.equal(traceFromLocation(lw()), TOKEN);
  assert.equal(win.location.href, 'https://app.example.com/console/');
});

test('a malformed trace_id is not kept but still leaves the address bar', () => {
  for (const bad of ['notatoken', 'a.b', 'a..c', 'a.b.c.d', 'a.b.c%3Cx', `a.b.${'c'.repeat(512)}`, '']) {
    win.history.replaceState(null, '', `/console/?x=1&trace_id=${bad}#h`);
    assert.equal(traceFromLocation(lw()), null, bad);
    assert.equal(win.location.href, 'https://app.example.com/console/?x=1#h');
  }
  // Given twice it is no one token, as the gateway sees it too.
  win.history.replaceState(null, '', `/console/?trace_id=${TOKEN}&trace_id=${OTHER}`);
  assert.equal(traceFromLocation(lw()), null);
  assert.equal(win.location.href, 'https://app.example.com/console/');
});

test('a malformed link keeps the page\'s earlier trace', () => {
  win.history.replaceState(null, '', `/console/?trace_id=${TOKEN}`);
  assert.equal(traceFromLocation(lw()), TOKEN);
  win.history.replaceState(null, '', '/console/?trace_id=junk');
  assert.equal(traceFromLocation(lw()), TOKEN);
});

/** A TraceSource whose watch the test feeds and ends. */
class Source implements TraceSource {
  tokens = 0;
  signal: AbortSignal | null = null;
  emit: (e: TraceEventView) => void = () => {};
  private end: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private may: () => Promise<boolean>;
  private token: () => Promise<string>;
  constructor(may: () => Promise<boolean> = async () => true, token: () => Promise<string> = async () => TOKEN) {
    this.may = may;
    this.token = token;
  }
  allowed() { return this.may(); }
  requestToken() { this.tokens++; return this.token(); }
  watch(_token: string, onEvent: (e: TraceEventView) => void, signal: AbortSignal) {
    this.emit = onEvent;
    this.signal = signal;
    return new Promise<void>((resolve, reject) => { this.end = { resolve, reject }; });
  }
  finish(err?: Error) { if (err) this.end?.reject(err); else this.end?.resolve(); }
}

const settled = () => new Promise((r) => setTimeout(r, 0));

const mount = async (source: TraceSource) => {
  const c = win.document.body.appendChild(win.document.createElement('div')) as unknown as HTMLElement;
  await mountTraceIcon(c, source, { win: tw() });
  return c;
};
const icon = (c: HTMLElement) => c.querySelector<HTMLButtonElement>('button[aria-label="Trace"]');
const panel = (c: HTMLElement) => c.querySelector<HTMLElement>('[role="dialog"][aria-label="Trace"]');
const rows = (c: HTMLElement) => [...c.querySelectorAll('li')].map((li) => li.textContent);

test('no icon for a caller who may not trace', async () => {
  const c = await mount(new Source(async () => false));
  assert.equal(c.innerHTML, '');
});

test('no icon when the check fails', async () => {
  const c = await mount(new Source(async () => { throw new Error('denied'); }));
  assert.equal(c.innerHTML, '');
});

test('clicking the icon starts a trace: attached, and its events streamed into a panel', async () => {
  const source = new Source();
  const fetch0 = tw().fetch;
  const c = await mount(source);
  assert.ok(icon(c));
  assert.equal(panel(c), null);
  icon(c)!.click();
  await settled();
  assert.equal(source.tokens, 1);
  assert.ok(panel(c));
  await tw().fetch('/api/x');
  assert.deepEqual(traceOf(fetched[0]), [TOKEN]);

  source.emit({ service: 'acme.Orders', method: 'Place', kind: 'request', atMs: Date.UTC(2026, 0, 1, 12, 0, 0, 5) });
  source.emit({ service: 'acme.Orders', method: 'Place', kind: 'response', atMs: Date.UTC(2026, 0, 1, 12, 0, 1), error: '<b>denied</b>' });
  source.emit({ service: 'ignored', method: 'ignored', kind: 'x', atMs: Date.UTC(2026, 0, 1, 12, 0, 2), crossed: true });
  assert.deepEqual(rows(c), [
    '12:00:00.005acme.Orders/Placerequest',
    '12:00:01.000acme.Orders/Placeresponse<b>denied</b>',
    '12:00:02.000crossed into another context',
  ]);
  assert.equal(c.querySelector('b'), null, 'event data is text, never markup');

  // A second click while it is open starts nothing.
  icon(c)!.click();
  await settled();
  assert.equal(source.tokens, 1);
  assert.equal(c.querySelectorAll('[role="dialog"]').length, 1);

  // Closing ends it: the watch is aborted and calls are no longer attached.
  c.querySelector<HTMLButtonElement>('button[data-tp="trace-close"]')!.click();
  assert.equal(source.signal?.aborted, true);
  assert.equal(panel(c), null);
  assert.equal(tw().fetch, fetch0);
  await tw().fetch('/api/x');
  assert.deepEqual(traceOf(fetched[1]), []);

  // And a new one can start.
  icon(c)!.click();
  await settled();
  assert.equal(source.tokens, 2);
  assert.ok(panel(c));
});

test('a watch that ends says so, and closing still detaches', async () => {
  const source = new Source();
  const fetch0 = tw().fetch;
  const c = await mount(source);
  icon(c)!.click();
  await settled();
  source.finish(new Error('stream reset'));
  await settled();
  assert.match(panel(c)!.textContent ?? '', /ended: stream reset/);
  assert.notEqual(tw().fetch, fetch0);
  c.querySelector<HTMLButtonElement>('button[data-tp="trace-close"]')!.click();
  assert.equal(tw().fetch, fetch0);
});

test('a token that cannot be had attaches nothing and says why', async () => {
  const fetch0 = tw().fetch;
  const source = new Source(async () => true, async () => { throw new Error('no trace role'); });
  const c = await mount(source);
  icon(c)!.click();
  await settled();
  assert.equal(panel(c), null);
  assert.equal(tw().fetch, fetch0);
  assert.match(c.querySelector('[data-tp="trace-error"]')?.textContent ?? '', /no trace role/);
  // The icon can try again.
  icon(c)!.click();
  await settled();
  assert.equal(source.tokens, 2);
});

test('a token not shaped like one is not attached', async () => {
  const fetch0 = tw().fetch;
  const c = await mount(new Source(async () => true, async () => 'not-a-token'));
  icon(c)!.click();
  await settled();
  assert.equal(panel(c), null);
  assert.equal(tw().fetch, fetch0);
  assert.match(c.querySelector('[data-tp="trace-error"]')?.textContent ?? '', /not a trace token/);
});
