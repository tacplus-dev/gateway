// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0

// Event trace in the browser (#101). A trace token in a request's
// `?trace_id=` attaches the request to the trace at the gateway; this tab
// carries one either from a link it was opened with or from the trace icon,
// whose panel also watches the trace's events. Like flow.ts, nothing here is
// generated: the app hands over a TraceSource over its own clients.

/** One event of a trace, as the panel shows it. */
export interface TraceEventView {
  service: string;
  method: string;
  kind: string;
  atMs: number;
  error?: string;
  /** The trace crossed into another context: shown as just that. */
  crossed?: boolean;
}

/** What the trace icon needs from the app's clients (kernel, eventbus). */
export interface TraceSource {
  /** Whether the caller's policy allows tracing; no icon otherwise. */
  allowed(): Promise<boolean>;
  /** A new trace token (kernel-signed). */
  requestToken(): Promise<string>;
  /** Streams the trace's events (eventbus WatchTrace) until it ends or
   * `signal` aborts. */
  watch(token: string, onEvent: (event: TraceEventView) => void, signal: AbortSignal): Promise<void>;
}

/** The window attachTrace patches; `globalThis` in a browser. */
export type TraceWindow = Pick<typeof globalThis, 'fetch' | 'WebSocket' | 'Request' | 'location'>;
/** The window the link flow reads and rewrites. */
export type TraceLocationWindow = Pick<typeof globalThis, 'location' | 'history' | 'sessionStorage'>;

const PARAM = 'trace_id';
const STORAGE_KEY = 'tacplus.trace';
// The gateway's own first filter (trace_param.rs): a compact JWS of a trace
// token's size. Anything else it refuses outright, so it is never sent.
const MAX_TOKEN = 1024;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Whether `value` is shaped like a trace token (not whether it verifies). */
export function isTraceToken(value: string): boolean {
  return value.length <= MAX_TOKEN && TOKEN_SHAPE.test(value);
}

const isParam = (pair: string) => {
  const key = pair.split('=', 1)[0];
  try {
    return decodeURIComponent(key.replace(/\+/g, ' ')) === PARAM;
  } catch {
    return false;
  }
};

// The query with every trace_id taken out and, given a token, one put back.
// The other pairs stay byte for byte: re-serializing them (URLSearchParams
// turns %20 into +) could change what the server reads.
function withParam(search: string, token: string | null): string {
  const pairs = search.replace(/^\?/, '').split('&').filter((p) => p !== '' && !isParam(p));
  if (token !== null) pairs.push(`${PARAM}=${encodeURIComponent(token)}`);
  return pairs.length > 0 ? `?${pairs.join('&')}` : '';
}

// A WebSocket's origin is its page's with ws for http.
const wsScheme = (protocol: string) => (protocol === 'http:' ? 'ws:' : protocol === 'https:' ? 'wss:' : protocol);

const attached = new WeakMap<object, () => void>();

/**
 * Attaches the trace to every same-origin `fetch` and `new WebSocket` of the
 * tab until the returned function is called. Cross-origin URLs are left
 * alone: the token is a capability and goes to this origin only. Attaching
 * again replaces the trace attached before.
 */
export function attachTrace(token: string, win: TraceWindow = globalThis): () => void {
  attached.get(win)?.();
  const fetch0 = win.fetch;
  const WebSocket0 = win.WebSocket;

  // The URL with the token, or null when it is not this origin's.
  const traced = (url: string | URL, ws: boolean): string | null => {
    let u: URL;
    try {
      u = new URL(String(url), win.location.href);
    } catch {
      return null;
    }
    const page = win.location;
    if (ws) {
      // A relative WebSocket URL resolves to http(s), as the browser maps it.
      u.protocol = wsScheme(u.protocol);
      if (u.protocol !== wsScheme(page.protocol) || u.host !== page.host) return null;
    } else if (u.origin !== page.origin) {
      return null;
    }
    u.search = withParam(u.search, token);
    return u.href;
  };

  const tracedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (typeof input === 'string' || input instanceof URL || !('method' in input)) {
      return fetch0.call(win, traced(input as string | URL, false) ?? input, init);
    }
    const url = traced(input.url, false);
    if (url === null) return fetch0.call(win, input, init);
    // A Request's URL is fixed: the same request again at the new URL. Its
    // body is read out, as a stream body would need duplex (and HTTP/2).
    const body = input.body === null ? undefined : await input.clone().arrayBuffer();
    const request = new win.Request(url, {
      method: input.method,
      headers: input.headers,
      body,
      mode: input.mode === 'navigate' ? 'same-origin' : input.mode,
      credentials: input.credentials,
      cache: input.cache,
      redirect: input.redirect,
      referrerPolicy: input.referrerPolicy,
      integrity: input.integrity,
      keepalive: input.keepalive,
      signal: input.signal,
    });
    return fetch0.call(win, request, init);
  };

  class TracedWebSocket extends WebSocket0 {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(traced(url, true) ?? url, protocols);
    }
  }

  win.fetch = tracedFetch as typeof fetch;
  win.WebSocket = TracedWebSocket;
  let done = false;
  const detach = () => {
    if (done) return;
    done = true;
    win.fetch = fetch0;
    win.WebSocket = WebSocket0;
    if (attached.get(win) === detach) attached.delete(win);
  };
  attached.set(win, detach);
  return detach;
}

/**
 * The trace this tab was sent: a `?trace_id=` in the page's URL is kept for
 * the tab (sessionStorage) and taken out of the address bar, so it is neither
 * in history nor copied on; without one, the tab's kept token. Null when
 * there is neither. A value not shaped like a token is dropped, not kept.
 */
export function traceFromLocation(win: TraceLocationWindow = globalThis): string | null {
  const { location, history } = win;
  const pairs = location.search.replace(/^\?/, '').split('&').filter(isParam);
  if (pairs.length > 0) {
    history.replaceState(history.state, '', location.pathname + withParam(location.search, null) + location.hash);
    // Given twice, it is no one token: the gateway refuses it as well.
    const value = pairs.length === 1 ? new URLSearchParams(pairs[0]).get(PARAM) : null;
    if (value !== null && isTraceToken(value)) {
      store(win, value);
      return value;
    }
  }
  try {
    return win.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Forgets the tab's trace from a link. */
export function endTrace(win: TraceLocationWindow = globalThis): void {
  try {
    win.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage that cannot be used kept nothing.
  }
}

function store(win: TraceLocationWindow, token: string) {
  try {
    win.sessionStorage.setItem(STORAGE_KEY, token);
  } catch {
    // Without storage the trace lasts this page only.
  }
}

const STYLE = `
.tp-trace { font-family: system-ui, sans-serif; }
.tp-trace button.tp-trace-icon { position: fixed; right: 0.75rem; bottom: 0.75rem; z-index: 2147483000;
  width: 2rem; height: 2rem; padding: 0.35rem; border: 1px solid #333; border-radius: 50%;
  background: #fff; color: #333; cursor: pointer; opacity: 0.2; }
.tp-trace button.tp-trace-icon:hover, .tp-trace button.tp-trace-icon:focus-visible,
.tp-trace button.tp-trace-icon[aria-expanded="true"] { opacity: 1; }
.tp-trace button.tp-trace-icon svg { width: 100%; height: 100%; display: block; }
.tp-trace .tp-error { position: fixed; right: 3.25rem; bottom: 0.75rem; margin: 0; padding: 0.35rem 0.75rem;
  color: #b00020; background: #fff; border: 1px solid #b00020; border-radius: 6px; font-size: 0.85rem; }
.tp-trace .tp-error:empty { display: none; }
.tp-trace .tp-trace-panel { position: fixed; right: 0.75rem; bottom: 3.25rem; z-index: 2147483000;
  width: min(32rem, 92vw); max-height: 50vh; display: flex; flex-direction: column;
  background: #fff; color: #1f1f1f; border: 1px solid #333; border-radius: 6px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.2); }
.tp-trace .tp-trace-head { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;
  padding: 0.35rem 0.75rem; border-bottom: 1px solid #ddd; }
.tp-trace .tp-trace-head h2 { font-size: 1rem; margin: 0; }
.tp-trace .tp-trace-head button { padding: 0.35rem 0.75rem; font: inherit; cursor: pointer;
  border: 1px solid #333; background: transparent; color: #333; border-radius: 6px; }
.tp-trace ol.tp-trace-events { list-style: none; margin: 0; padding: 0.35rem 0.75rem; overflow: auto; flex: 1;
  font-family: ui-monospace, monospace; font-size: 0.8rem; }
.tp-trace ol.tp-trace-events li { display: flex; gap: 0.75rem; padding: 0.15rem 0; word-break: break-all; }
.tp-trace ol.tp-trace-events .tp-when, .tp-trace ol.tp-trace-events .tp-kind { opacity: 0.7; flex: none; }
.tp-trace ol.tp-trace-events .tp-crossed { font-style: italic; opacity: 0.7; }
.tp-trace ol.tp-trace-events .tp-event-error { color: #b00020; }
.tp-trace .tp-trace-status { margin: 0; padding: 0.35rem 0.75rem; opacity: 0.7; font-size: 0.85rem; }
.tp-trace .tp-trace-status:empty { display: none; }
`;

// A path through three nodes: a trace.
const ICON = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><circle cx="5" cy="6" r="2"/><circle cx="19" cy="12" r="2"/><circle cx="5" cy="18" r="2"/><path d="M7 6.5l10 5M17 12.5l-10 5"/></svg>`;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Renders the trace icon into `container` when the caller may trace, and
 * nothing otherwise. Clicking it starts a trace: a token, attached to the
 * tab's calls, and a panel of the trace's events as they come. Closing the
 * panel ends the trace: the watch stops and calls are no longer attached.
 */
export async function mountTraceIcon(container: HTMLElement, source: TraceSource, opts: { win?: TraceWindow } = {}): Promise<void> {
  // Tracing is a privilege: whatever stops the check shows no icon.
  if (!(await source.allowed().catch(() => false))) return;
  const win = opts.win ?? globalThis;
  const doc = container.ownerDocument;
  if (!doc.getElementById('tp-trace-style')) {
    const style = doc.createElement('style');
    style.id = 'tp-trace-style';
    style.textContent = STYLE;
    doc.head.appendChild(style);
  }
  container.classList.add('tp-trace');

  const icon = doc.createElement('button');
  icon.type = 'button';
  icon.className = 'tp-trace-icon';
  icon.dataset.tp = 'trace';
  icon.setAttribute('aria-label', 'Trace');
  icon.setAttribute('aria-expanded', 'false');
  icon.title = 'Trace';
  icon.innerHTML = ICON;
  const error = doc.createElement('p');
  error.className = 'tp-error';
  error.dataset.tp = 'trace-error';
  error.setAttribute('role', 'alert');
  container.append(icon, error);

  // One trace at a time: from the click until its panel is closed.
  let busy = false;

  const open = (token: string) => {
    const detach = attachTrace(token, win);
    const watching = new AbortController();
    const panel = doc.createElement('div');
    panel.className = 'tp-trace-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Trace');
    const head = doc.createElement('div');
    head.className = 'tp-trace-head';
    const title = doc.createElement('h2');
    title.textContent = 'Trace';
    const close = doc.createElement('button');
    close.type = 'button';
    close.dataset.tp = 'trace-close';
    close.textContent = 'Close';
    head.append(title, close);
    const events = doc.createElement('ol');
    events.className = 'tp-trace-events';
    events.setAttribute('aria-live', 'polite');
    const status = doc.createElement('p');
    status.className = 'tp-trace-status';
    status.setAttribute('role', 'status');
    status.textContent = 'Watching…';
    panel.append(head, events, status);
    container.append(panel);
    icon.setAttribute('aria-expanded', 'true');
    close.focus();

    const span = (cls: string, text: string) => {
      const s = doc.createElement('span');
      s.className = cls;
      s.textContent = text;
      return s;
    };
    // Event data is text only: it never goes through innerHTML.
    const onEvent = (e: TraceEventView) => {
      if (watching.signal.aborted) return;
      const li = doc.createElement('li');
      const when = Number.isFinite(e.atMs) ? new Date(e.atMs).toISOString().slice(11, 23) : '';
      li.append(span('tp-when', when));
      if (e.crossed) {
        li.append(span('tp-crossed', 'crossed into another context'));
      } else {
        li.append(span('tp-what', `${e.service}/${e.method}`), span('tp-kind', e.kind));
        if (e.error) li.append(span('tp-event-error', e.error));
      }
      events.append(li);
    };
    source.watch(token, onEvent, watching.signal).then(
      () => { if (!watching.signal.aborted) status.textContent = 'The trace ended.'; },
      (err) => { if (!watching.signal.aborted) status.textContent = `The trace ended: ${message(err)}`; },
    );

    const end = () => {
      watching.abort();
      detach();
      panel.remove();
      icon.setAttribute('aria-expanded', 'false');
      busy = false;
      icon.focus();
    };
    close.addEventListener('click', end);
    panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') end(); });
  };

  icon.addEventListener('click', () => {
    if (busy) return;
    busy = true;
    error.textContent = '';
    const fail = (why: string) => {
      busy = false;
      error.textContent = `Could not start a trace: ${why}`;
    };
    // A token the gateway would refuse would fail every call it rode on.
    source.requestToken().then(
      (token) => (isTraceToken(token) ? open(token) : fail('not a trace token')),
      (err) => fail(message(err)),
    );
  });
}
