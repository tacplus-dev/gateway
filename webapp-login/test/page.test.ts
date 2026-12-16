// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0

// The page in a DOM (happy-dom's: parsed markup, selectors, events, a
// disabled button taking no click, as a browser's) and a SignIn stub whose
// redirect the test resolves or fails.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import type { Brand } from '../src/page.ts';
import type { AccountSignIn, Identity, LoginAuth, Membership, Provider, ProviderState, SessionTokens, SignIn, SignedInWith } from '../src/flow.ts';
const { ConfirmNeeded, ReauthNeeded, REFUSAL_MESSAGES, GENERIC_REFUSAL, refusalOf, StepUpNeeded, SignIn: RealSignIn } = await import('../src/flow.ts');

// page.ts imports './flow.js', as its consumers' bundlers resolve it; node
// finds the .ts source.
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier.startsWith('./') ? specifier.replace(/\.js$/, '.ts') : specifier, context),
});
const { mountSignIn } = await import('../src/page.ts');

// A window of its own per test, its document, window and history the globals
// page.ts uses.
let win: Window;
const g = globalThis as Record<string, unknown>;
beforeEach(() => {
  win = new Window({ url: 'https://app.example.com/' });
  g.document = win.document;
  g.window = win;
  g.history = win.history;
  g.localStorage = win.localStorage;
  g.sessionStorage = win.sessionStorage;
});
afterEach(async () => {
  await win.happyDOM.close();
});

const GOOGLE: Provider = { name: 'Google', providerIndex: 0 };
const APPLE: Provider = { name: 'Apple', providerIndex: 1 };

/** A redirect the test settles: start/startAdding wait on it. */
class Redirect {
  calls: number[] = [];
  private settle: { resolve: () => void; reject: (e: Error) => void } | null = null;
  begin(i: number): Promise<void> {
    this.calls.push(i);
    return new Promise((resolve, reject) => { this.settle = { resolve, reject }; });
  }
  fail(message: string) { this.settle?.reject(new Error(message)); }
}

const stub = (redirect: Redirect, me: Identity | null = null, held: SignedInWith[] = []) => ({
  providers: async () => [GOOGLE, APPLE],
  startProviders: async () => [GOOGLE, APPLE],
  canUseCompany: () => false,
  cancelCompany: () => {},
  pendingBinding: () => null,
  reauthPending: () => false,
  current: async () => me,
  start: (i: number) => redirect.begin(i),
  startAdding: (i: number) => redirect.begin(i),
  tenants: () => [],
  signedInWith: () => held,
  providerStates: async (): Promise<ProviderState[]> =>
    [GOOGLE, APPLE].map((provider) => ({ provider, held: held.find((s) => s.idpId === provider.name.toLowerCase())?.idpId })),
  canAdd: () => true,
  canSignOutOfOne: () => false,
  canManageAccount: () => false,
}) as unknown as SignIn;

const settled = () => new Promise((r) => setTimeout(r, 0));

const mount = async (signIn: SignIn, brand: Brand = { title: 'Seatrials' }) => {
  const c = win.document.body.appendChild(win.document.createElement('div')) as unknown as HTMLElement;
  mountSignIn(c, signIn, brand);
  await settled();
  return c;
};

const buttons = (c: HTMLElement, kind: string) => [...c.querySelectorAll<HTMLButtonElement>(`button[data-tp="${kind}"]`)];
const labels = (c: HTMLElement, kind: string) => buttons(c, kind).map((b) => b.textContent);
const disabled = (c: HTMLElement, kind: string) => buttons(c, kind).map((b) => b.disabled);
const error = (c: HTMLElement) => c.querySelector('[data-tp="error"]')?.textContent ?? '';

test('clicking a provider shows it signing in and disables every provider button', async () => {
  const redirect = new Redirect();
  const c = await mount(stub(redirect));
  assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Apple']);
  assert.deepEqual(disabled(c, 'p'), [false, false]);

  buttons(c, 'p')[0].click();
  assert.deepEqual(labels(c, 'p'), ['Signing in with Google…', 'Continue with Apple']);
  assert.deepEqual(disabled(c, 'p'), [true, true]);

  // A second click starts no second flow.
  for (const b of buttons(c, 'p')) b.click();
  assert.deepEqual(redirect.calls, [0]);
});

test('a failed redirect returns the providers to normal, with the error', async () => {
  const redirect = new Redirect();
  const c = await mount(stub(redirect));
  buttons(c, 'p')[1].click();
  redirect.fail('oauth unavailable');
  await settled();
  assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Apple']);
  assert.deepEqual(disabled(c, 'p'), [false, false]);
  assert.equal(error(c), 'oauth unavailable');

  // And a provider can be tried again, which clears the error.
  buttons(c, 'p')[0].click();
  assert.deepEqual(redirect.calls, [1, 0]);
  assert.equal(error(c), '');
});

test('the brand labels both the idle and the pending button', async () => {
  const redirect = new Redirect();
  const c = await mount(stub(redirect), {
    title: 'Seatrials',
    providerLabel: (p) => `Sign in with ${p.name}`,
    providerPendingLabel: (p) => `Opening ${p.name}…`,
  });
  assert.deepEqual(labels(c, 'p'), ['Sign in with Google', 'Sign in with Apple']);
  buttons(c, 'p')[0].click();
  assert.deepEqual(labels(c, 'p'), ['Opening Google…', 'Sign in with Apple']);
});

test('the brand idle label alone keeps the default pending label', async () => {
  const redirect = new Redirect();
  const c = await mount(stub(redirect), { title: 'Seatrials', providerLabel: (p) => `Sign in with ${p.name}` });
  buttons(c, 'p')[0].click();
  assert.deepEqual(labels(c, 'p'), ['Signing in with Google…', 'Sign in with Apple']);
});

test('adding a provider shows it adding and disables the add buttons', async () => {
  const redirect = new Redirect();
  const me = { subject: '/users/x1', email: 'p@example.com', tenant: '/tenants/people' };
  const c = await mount(stub(redirect, me, [{ idpId: 'microsoft', email: 'p@example.com' }]));
  assert.deepEqual(labels(c, 'add'), ['Add Google', 'Add Apple']);
  buttons(c, 'add')[1].click();
  assert.deepEqual(labels(c, 'add'), ['Add Google', 'Adding Apple…']);
  assert.deepEqual(disabled(c, 'add'), [true, true]);

  redirect.fail('no route');
  await settled();
  assert.deepEqual(labels(c, 'add'), ['Add Google', 'Add Apple']);
  assert.deepEqual(disabled(c, 'add'), [false, false]);
  assert.equal(error(c), 'no route');
});

test('coming back to the page from the cache shows it afresh, not still signing in', async () => {
  const redirect = new Redirect();
  const c = await mount(stub(redirect));
  buttons(c, 'p')[0].click();
  win.dispatchEvent(Object.assign(new win.Event('pageshow'), { persisted: true }));
  await settled();
  assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Apple']);
  assert.deepEqual(disabled(c, 'p'), [false, false]);
});

const ME = { subject: '/users/x1', email: 'p@example.com', tenant: '/tenants/people' };

test('the signed-in page lists the fleet\'s modules', async () => {
  const c = await mount(stub(new Redirect(), ME), {
    title: 'Seatrials',
    apps: async () => [
      { service: 'pager', title: 'Pager <beta>', version: '0.3.1', path: '/-/apps/pager/' },
      { service: 'tenantecho', title: 'Echo', version: '1.2.0', path: '/-/apps/tenantecho/' },
    ],
  });
  assert.match(c.innerHTML, /<h2>Apps<\/h2>/);
  const links = [...c.innerHTML.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map(([, href, text]) => [href, text]);
  assert.deepEqual(links, [['/-/apps/pager/', 'Pager &lt;beta&gt;'], ['/-/apps/tenantecho/', 'Echo']]);
  assert.match(c.innerHTML, /Subject/);
});

test('without modules, or when they cannot be read, the page has no apps list', async () => {
  for (const apps of [undefined, async () => [], async () => { throw new Error('502'); }]) {
    const c = await mount(stub(new Redirect(), ME), { title: 'Seatrials', apps });
    assert.doesNotMatch(c.innerHTML, /Apps/);
    assert.match(c.innerHTML, /Subject/);
    assert.match(c.innerHTML, /Sign out of all/);
  }
});

// The account screens, over a SignIn that records what the page asks of it.

class Account {
  calls: string[] = [];
  signedIn = true;
  signIns: AccountSignIn[] = [
    { idpId: 'google', subject: 'g-1', addedAtMs: Date.UTC(2026, 9, 1), inSession: true },
    { idpId: 'apple', subject: 'a-<1>', addedAtMs: Date.UTC(2026, 9, 2), inSession: false },
  ];
  memberships: Membership[] = [{ tenant: '/tenants/beta', joinedAtMs: 1, revokedAtMs: 0 }];
}

const withAccount = (account: Account, redirect = new Redirect()) => Object.assign(
  stub(redirect, ME, [{ idpId: 'google', subject: 'g-1', email: 'p@example.com' }]) as unknown as Record<string, unknown>, {
    current: async () => (account.signedIn ? ME : null),
    tenants: () => ['/tenants/people'],
    canManageAccount: () => true,
    linkedAccounts: async () => ({ signIns: account.signIns, memberships: account.memberships }),
    removeSignIn: async (idpId: string, subject: string) => {
      account.calls.push(`remove ${idpId} ${subject}`);
      account.signIns = account.signIns.filter((s) => s.subject !== subject);
    },
    signOutEverywhere: async () => { account.calls.push('everywhere'); account.signedIn = false; },
    deleteAccount: async (confirm: boolean) => {
      account.calls.push(`delete ${confirm}`);
      if (!confirm) throw new ConfirmNeeded('deleting this account removes its 2 sign-in(s); it cannot be undone');
      account.signedIn = false;
    },
    switchTenant: async (tenant: string) => {
      account.calls.push(`switch ${tenant}`);
      throw new StepUpNeeded(tenant, `This session has no sign-in for ${tenant}.`);
    },
    startAdding: (i: number, tenant?: string) => { account.calls.push(`add ${i} for ${tenant}`); return redirect.begin(i); },
    cancelAdding: () => {},
  }) as unknown as SignIn;

test('linked accounts list every sign-in, with Remove on those the session does not hold', async () => {
  const account = new Account();
  const c = await mount(withAccount(account));
  const rows = [...c.querySelectorAll('ul.tp-linked li')].map((li) => li.textContent?.replace(/\s+/g, ' ').trim());
  assert.deepEqual(rows, ['Google g-1 added 2026-10-01 this session', 'Apple a-<1> added 2026-10-02 Remove']);
  assert.deepEqual(buttons(c, 'unlink').map((b) => b.dataset.sub), ['a-<1>']);

  buttons(c, 'unlink')[0].click();
  await settled();
  assert.deepEqual(account.calls, ['remove apple a-<1>']);
  assert.equal(c.querySelectorAll('ul.tp-linked li').length, 1, 'the list is read again');
});

test('sign out everywhere ends the session and shows the providers', async () => {
  const account = new Account();
  const c = await mount(withAccount(account));
  buttons(c, 'everywhere')[0].click();
  await settled();
  assert.deepEqual(account.calls, ['everywhere']);
  assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Apple']);
});

test('delete account shows kernel\'s warning and deletes only on the second click', async () => {
  const account = new Account();
  const c = await mount(withAccount(account));
  buttons(c, 'delete')[0].click();
  await settled();
  assert.deepEqual(account.calls, ['delete false']);
  assert.match(c.textContent ?? '', /deleting this account removes its 2 sign-in\(s\); it cannot be undone/);
  assert.equal(buttons(c, 'merge').length, 0, 'not the merge confirmation');

  buttons(c, 'delete-confirm')[0].click();
  await settled();
  assert.deepEqual(account.calls, ['delete false', 'delete true']);
  assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Apple']);
});

test('cancelling the delete keeps the account', async () => {
  const account = new Account();
  const c = await mount(withAccount(account));
  buttons(c, 'delete')[0].click();
  await settled();
  buttons(c, 'cancel')[0].click();
  await settled();
  assert.deepEqual(account.calls, ['delete false']);
  assert.match(c.innerHTML, /Subject/);
});

test('a membership the session has no sign-in for can be asked for, and asks for the step-up', async () => {
  const account = new Account();
  const c = await mount(withAccount(account));
  assert.deepEqual(buttons(c, 'switch').map((b) => b.dataset.t), ['/tenants/beta']);
  buttons(c, 'switch')[0].click();
  await settled();
  assert.deepEqual(account.calls, ['switch /tenants/beta']);
  assert.match(c.textContent ?? '', /no sign-in for \/tenants\/beta/);
  assert.deepEqual(labels(c, 'step-up'), ['Sign in with Google', 'Sign in with Apple']);
  buttons(c, 'step-up')[1].click();
  assert.deepEqual(account.calls, ['switch /tenants/beta', 'add 1 for /tenants/beta']);
});

test('without an account manager the page offers no account screens', async () => {
  const c = await mount(stub(new Redirect(), ME));
  for (const kind of ['unlink', 'everywhere', 'delete']) assert.equal(buttons(c, kind).length, 0, kind);
  assert.doesNotMatch(c.innerHTML, /Linked accounts/);
});

// The signed-out page over the real SignIn and a fake oauth: what it offers,
// and Custom's screens. Where the browser is sent is recorded, never followed.

/** oauth.Auth with the providers it lists and the domains it has registered. */
class FakeOauth {
  asked: string[] = [];
  sent: string[] = [];
  /** A lookup the test settles, when set: the next one waits on it. */
  hold: { resolve: (v: string | null) => void; reject: (e: Error) => void } | null = null;
  holding = false;
  readonly providers: Provider[];
  readonly registered: Record<string, string>;
  readonly lookup: boolean;
  constructor(providers: Provider[], registered: Record<string, string>, lookup = true) {
    this.providers = providers;
    this.registered = registered;
    this.lookup = lookup;
  }
  auth(): LoginAuth {
    const auth: LoginAuth = {
      listProviders: async () => this.providers,
      authorize: async (i) => `https://idp${i}.example/authorize`,
      mintCallbackTokens: async () => { throw new Error('no callback in these tests'); },
      revokeSession: async () => {},
    };
    if (this.lookup) {
      auth.authorizeSignInDomain = (domain) => {
        this.asked.push(domain);
        if (this.holding) return new Promise((resolve, reject) => { this.hold = { resolve, reject }; });
        return Promise.resolve(this.registered[domain] ?? null);
      };
    }
    return auth;
  }
}

const signedOut: SessionTokens = {
  getRefreshToken: () => null, setRefreshToken: () => {}, clear: () => {}, setTenantNamespace: () => {}, provider: () => undefined,
};

const MICROSOFT: Provider = { name: 'Microsoft', providerIndex: 2 };
const ACME_IDP = 'https://login.acme.example/oauth2/authorize?client_id=c';

const mountOauth = async (oauth: FakeOauth) => {
  (win.location as unknown as { assign: (u: string) => void }).assign = (u) => oauth.sent.push(u);
  return mount(new RealSignIn(oauth.auth(), signedOut, 'https://app.example.com/'));
};

const typeDomain = async (c: HTMLElement, domain: string) => {
  const input = c.querySelector<HTMLInputElement>('[data-tp="domain"]');
  assert.ok(input, 'the domain field');
  input.value = domain;
  buttons(c, 'lookup')[0].click();
  await settled();
};

test('signed out, the page offers exactly Apple, Google, Microsoft and Custom', async () => {
  const oauth = new FakeOauth([GOOGLE, { name: 'Okta (Acme)', providerIndex: 5 }, APPLE, MICROSOFT, { name: 'Google (Acme)', providerIndex: 6 }], {});
  const c = await mountOauth(oauth);
  assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Apple', 'Continue with Microsoft']);
  assert.equal(buttons(c, 'custom').length, 1);
  // Jody (gateway#19, 2026-12-10): the fourth choice reads "Company sign-in";
  // a tenant's own provider (the Okta here) is reached through it.
  assert.equal(buttons(c, 'custom')[0].textContent, 'Company sign-in');
  assert.equal(c.querySelectorAll('button').length, 4, 'nothing else to click');
  assert.equal(c.querySelectorAll('input').length, 0, 'no field until Custom');
});

test('a fleet without a provider kind offers the ones it has, and Custom', async () => {
  const c = await mountOauth(new FakeOauth([MICROSOFT], {}));
  assert.deepEqual(labels(c, 'p'), ['Continue with Microsoft']);
  assert.equal(buttons(c, 'custom').length, 1);

  const none = await mountOauth(new FakeOauth([], {}));
  assert.deepEqual(labels(none, 'p'), []);
  assert.equal(buttons(none, 'custom').length, 1, 'Custom alone still signs in');
});

test('an app without the domain lookup offers no Custom', async () => {
  const c = await mountOauth(new FakeOauth([GOOGLE], {}, false));
  assert.deepEqual(labels(c, 'p'), ['Continue with Google']);
  assert.equal(buttons(c, 'custom').length, 0);
  const none = await mountOauth(new FakeOauth([], {}, false));
  assert.match(none.textContent ?? '', /No sign-in provider is configured/);
});

test('Custom asks a domain, labelled, never an email', async () => {
  const c = await mountOauth(new FakeOauth([GOOGLE], {}));
  buttons(c, 'custom')[0].click();
  await settled();
  const inputs = [...c.querySelectorAll<HTMLInputElement>('input')];
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].type, 'text');
  assert.notEqual(inputs[0].getAttribute('autocomplete'), 'email');
  assert.equal(c.querySelector(`label[for="${inputs[0].id}"]`)?.textContent, 'Your company\'s domain');
  assert.equal(inputs[0].getAttribute('aria-describedby'), c.querySelector('[data-tp="error"]')?.id);
  assert.equal(win.document.activeElement, inputs[0], 'the field has the focus');
  assert.doesNotMatch(c.textContent ?? '', /e-?mail/i);
});

test('a registered domain shows the IdP host, and only continue redirects', async () => {
  const oauth = new FakeOauth([GOOGLE], { 'acme.example': ACME_IDP });
  const c = await mountOauth(oauth);
  buttons(c, 'custom')[0].click();
  await settled();
  await typeDomain(c, 'Acme.Example');
  assert.deepEqual(oauth.asked, ['acme.example']);
  assert.equal(c.querySelector('[data-tp="idp-host"]')?.textContent, 'login.acme.example');
  assert.deepEqual(labels(c, 'company-continue'), ['Continue to login.acme.example']);
  assert.deepEqual(oauth.sent, [], 'the host is shown before any redirect');

  buttons(c, 'company-continue')[0].click();
  await settled();
  assert.deepEqual(oauth.sent, [ACME_IDP]);
  assert.deepEqual(labels(c, 'company-continue'), ['Signing in with login.acme.example…']);
  assert.deepEqual(disabled(c, 'company-continue'), [true]);
});

test('the lookup in flight says so and takes no second submit', async () => {
  const oauth = new FakeOauth([GOOGLE], { 'acme.example': ACME_IDP });
  oauth.holding = true;
  const c = await mountOauth(oauth);
  buttons(c, 'custom')[0].click();
  await settled();
  await typeDomain(c, 'acme.example');
  assert.deepEqual(labels(c, 'lookup'), ['Looking up your company…']);
  assert.deepEqual(disabled(c, 'lookup'), [true]);
  c.querySelector<HTMLFormElement>('[data-tp="domain-form"]')?.requestSubmit();
  assert.deepEqual(oauth.asked, ['acme.example']);
  oauth.hold?.resolve(ACME_IDP);
  await settled();
  assert.equal(c.querySelector('[data-tp="idp-host"]')?.textContent, 'login.acme.example');
});

test('an unregistered domain says so, redirects nowhere, and another can be tried', async () => {
  const oauth = new FakeOauth([GOOGLE], { 'acme.example': ACME_IDP });
  const c = await mountOauth(oauth);
  buttons(c, 'custom')[0].click();
  await settled();
  await typeDomain(c, 'other.example');
  assert.equal(error(c), 'other.example: your company isn\'t registered. Check the domain, or try another.');
  assert.equal(c.querySelector('[data-tp="domain"]')?.getAttribute('aria-invalid'), 'true');
  assert.equal(c.querySelector<HTMLInputElement>('[data-tp="domain"]')?.value, 'other.example', 'kept to correct');
  assert.deepEqual(disabled(c, 'lookup'), [false]);
  assert.deepEqual(oauth.sent, []);

  await typeDomain(c, 'acme.example');
  assert.deepEqual(oauth.asked, ['other.example', 'acme.example']);
  assert.equal(c.querySelector('[data-tp="idp-host"]')?.textContent, 'login.acme.example');
  assert.deepEqual(oauth.sent, []);
});

test('an empty or invalid domain is refused on the page, without a lookup', async () => {
  const oauth = new FakeOauth([GOOGLE], { 'acme.example': ACME_IDP });
  const c = await mountOauth(oauth);
  buttons(c, 'custom')[0].click();
  await settled();
  for (const [typed, why] of [['', /Enter your company's domain/], ['p@acme.example', /not an email address/], ['acme', /is not a domain/]] as const) {
    await typeDomain(c, typed);
    assert.match(error(c), why, typed);
  }
  assert.deepEqual(oauth.asked, []);
  assert.deepEqual(oauth.sent, []);
});

test('a lookup that fails shows why, not "not registered"', async () => {
  const oauth = new FakeOauth([GOOGLE], {});
  oauth.holding = true;
  const c = await mountOauth(oauth);
  buttons(c, 'custom')[0].click();
  await settled();
  await typeDomain(c, 'acme.example');
  oauth.hold?.reject(new Error('too many sign-in lookups for this domain, try again in a minute'));
  await settled();
  assert.equal(error(c), 'too many sign-in lookups for this domain, try again in a minute');
  assert.deepEqual(labels(c, 'lookup'), ['Continue']);
  assert.deepEqual(disabled(c, 'lookup'), [false]);
  assert.deepEqual(oauth.sent, []);
});

test('another domain from the host screen, and back to the start', async () => {
  const oauth = new FakeOauth([GOOGLE, APPLE], { 'acme.example': ACME_IDP });
  const c = await mountOauth(oauth);
  buttons(c, 'custom')[0].click();
  await settled();
  await typeDomain(c, 'acme.example');
  buttons(c, 'other-domain')[0].click();
  await settled();
  assert.equal(c.querySelector<HTMLInputElement>('[data-tp="domain"]')?.value, 'acme.example');
  buttons(c, 'back')[0].click();
  await settled();
  assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Apple']);
  assert.equal(buttons(c, 'custom').length, 1);
  assert.deepEqual(oauth.sent, []);
});

test('a lookup answered after Back changes nothing and leaves nothing to continue to', async () => {
  const oauth = new FakeOauth([GOOGLE], { 'acme.example': ACME_IDP });
  oauth.holding = true;
  const c = await mountOauth(oauth);
  buttons(c, 'custom')[0].click();
  await settled();
  await typeDomain(c, 'acme.example');
  buttons(c, 'back')[0].click();
  await settled();
  oauth.hold?.resolve(ACME_IDP);
  await settled();
  assert.deepEqual(labels(c, 'p'), ['Continue with Google']);
  assert.equal(c.querySelector('[data-tp="idp-host"]'), null);
  assert.deepEqual(oauth.sent, []);
});

const COMPANY_KEY = 'tp-login-company';

test('the host screen remembers a company only when the person ticks the box and continues', async () => {
  const oauth = new FakeOauth([GOOGLE], { 'example.com': ACME_IDP });
  for (const remember of [false, true]) {
    const c = await mountOauth(oauth);
    buttons(c, 'custom')[0].click();
    await typeDomain(c, 'example.com');
    const box = c.querySelector<HTMLInputElement>('[data-tp="remember-company"]');
    assert.ok(box, 'the remember checkbox');
    assert.equal(box.type, 'checkbox');
    assert.equal(box.checked, false);
    assert.match(box.labels?.[0]?.textContent ?? '', /Remember my company on this device/);
    assert.match(c.textContent ?? '', /shared or public device/i);
    if (remember) box.click();
    assert.equal(localStorage.length, 0);
    buttons(c, 'company-continue')[0].click();
    await settled();
    assert.equal(localStorage.getItem(COMPANY_KEY), remember ? 'example.com' : null);
  }
});

test('the remembered company has its own choice and Forget beside Custom', async () => {
  localStorage.setItem(COMPANY_KEY, 'example.com');
  const c = await mountOauth(new FakeOauth([GOOGLE], {}));
  assert.deepEqual(labels(c, 'remembered-company'), ['Company sign-in: example.com']);
  const icon = buttons(c, 'remembered-company')[0].querySelector('svg');
  assert.ok(icon);
  assert.equal(icon.outerHTML, buttons(c, 'custom')[0].querySelector('svg')?.outerHTML);
  assert.deepEqual(labels(c, 'forget-company'), ['Forget']);
  assert.equal(buttons(c, 'forget-company')[0].getAttribute('aria-label'), 'Forget example.com');

  const without = await mountOauth(new FakeOauth([GOOGLE], {}, false));
  assert.deepEqual(labels(without, 'p'), ['Continue with Google']);
  assert.equal(buttons(without, 'remembered-company').length, 0);
  assert.equal(buttons(without, 'forget-company').length, 0);
});

test('the remembered choice shows the fresh host and waits for Continue', async () => {
  const oauth = new FakeOauth([GOOGLE], { 'example.com': ACME_IDP });
  const c = await mountOauth(oauth);
  buttons(c, 'custom')[0].click();
  await typeDomain(c, 'example.com');
  const box = c.querySelector<HTMLInputElement>('[data-tp="remember-company"]');
  assert.ok(box);
  box.click();
  buttons(c, 'company-continue')[0].click();
  await settled();

  const next = 'https://new.idp.example/sign-in?state=fresh';
  oauth.registered['example.com'] = next;
  const back = await mountOauth(oauth);
  buttons(back, 'remembered-company')[0].click();
  await settled();
  assert.deepEqual(oauth.asked, ['example.com', 'example.com']);
  assert.equal(back.querySelector('[data-tp="idp-host"]')?.textContent, 'new.idp.example');
  assert.deepEqual(oauth.sent, [ACME_IDP]);
  buttons(back, 'company-continue')[0].click();
  await settled();
  assert.deepEqual(oauth.sent, [ACME_IDP, next]);
});

test('an unregistered remembered company stays in the field and on the device', async () => {
  localStorage.setItem(COMPANY_KEY, 'example.com');
  const oauth = new FakeOauth([GOOGLE], {});
  const c = await mountOauth(oauth);
  buttons(c, 'remembered-company')[0].click();
  await settled();
  assert.deepEqual(oauth.asked, ['example.com']);
  assert.match(error(c), /your company isn't registered/);
  assert.equal(c.querySelector<HTMLInputElement>('[data-tp="domain"]')?.value, 'example.com');
  assert.equal(localStorage.getItem(COMPANY_KEY), 'example.com');
  assert.deepEqual(oauth.sent, []);
});

test('Forget removes the remembered choice from the start page', async () => {
  localStorage.setItem(COMPANY_KEY, 'example.com');
  const c = await mountOauth(new FakeOauth([GOOGLE], {}));
  buttons(c, 'forget-company')[0].click();
  await settled();
  assert.equal(localStorage.getItem(COMPANY_KEY), null);
  assert.equal(buttons(c, 'remembered-company').length, 0);
  assert.equal(buttons(c, 'forget-company').length, 0);
  assert.deepEqual(labels(c, 'custom'), ['Company sign-in']);
});

test('a late remembered lookup leaves the next company ready to continue', async () => {
  localStorage.setItem(COMPANY_KEY, 'example.com');
  const oauth = new FakeOauth([GOOGLE], { 'other.example': ACME_IDP });
  oauth.holding = true;
  const c = await mountOauth(oauth);
  buttons(c, 'remembered-company')[0].click();
  await settled();
  buttons(c, 'back')[0].click();
  await settled();
  oauth.holding = false;
  buttons(c, 'custom')[0].click();
  await typeDomain(c, 'other.example');
  oauth.hold?.resolve('https://old.idp.example/login');
  await settled();
  assert.equal(c.querySelector('[data-tp="idp-host"]')?.textContent, 'login.acme.example');
  buttons(c, 'company-continue')[0].click();
  await settled();
  assert.deepEqual(oauth.sent, [ACME_IDP]);
});

const bindingKey = 'tp-login-binding';
const bindingId = 'x'.repeat(43);
const view = {
  companyEmail: 'worker<one>@acme.example', tenant: '/tenants/<acme>',
  personalEmail: 'person<two>@home.example', personalIdpId: 'google<id>', personalHasAccount: true,
};

/** Mount a new page over the tab's receipts, as after either IdP redirects back. */
function bindingPage() {
  const oauth = new FakeOauth([APPLE, GOOGLE, MICROSOFT, { name: 'Okta', providerIndex: 3 }], {});
  const calls: unknown[] = [];
  const auth: LoginAuth = {
    ...oauth.auth(),
    async authorize(...args) { calls.push(args); return ACME_IDP; },
    async mintCallbackTokens(code) {
      return { bindingPending: true, transactionId: bindingId, receipt: code, view };
    },
    async mintBoundSignIn(req) {
      calls.push(req);
      return { view, session: req.confirm ? { refreshToken: 'refresh', accessToken: 'e30.e30.sig' } : null };
    },
  };
  win.location.assign = (url) => { oauth.sent.push(String(url)); };
  const page = () => mount(new RealSignIn(auth, signedOut, 'https://app.example.com/'));
  const callback = (personal = false) => {
    const stored = personal ? { stage: 'personal', companyReceipt: 'company' } : { stage: 'company' };
    sessionStorage.setItem(bindingKey, JSON.stringify({ id: bindingId, ...stored }));
    win.history.replaceState(null, '', personal ? '/?code=personal&state=s' : '/?code=company&state=s');
    return page();
  };
  return { page, callback, calls, auth, oauth };
}

test('the link prompt names the company and offers the start providers, skip and cancel', async () => {
  const { callback, calls, oauth } = bindingPage();
  const c = await callback();
  assert.equal(c.querySelector('h2')?.textContent, 'Link your personal account');
  assert.ok(c.textContent?.includes(view.companyEmail));
  assert.ok(c.textContent?.includes(view.tenant));
  assert.deepEqual(labels(c, 'link'), ['Link Apple', 'Link Google', 'Link Microsoft']);
  assert.deepEqual(labels(c, 'skip-link'), ['Skip for now']);
  assert.deepEqual(labels(c, 'cancel-binding'), ['Cancel']);
  buttons(c, 'link')[1].click();
  await settled();
  assert.deepEqual(calls, [[0, 'https://app.example.com/', { binding: true, transactionId: bindingId }]]);
  assert.deepEqual(oauth.sent, [ACME_IDP]);
});

test('confirmation names both identities as text and offers both sign-in choices', async () => {
  for (const skip of [false, true]) {
    const { callback, calls } = bindingPage();
    const c = await callback(true);
    const company = c.querySelector('[data-tp="binding-company"]')?.textContent;
    const personal = c.querySelector('[data-tp="binding-personal"]')?.textContent;
    assert.ok(company?.includes(view.companyEmail) && company.includes(view.tenant));
    assert.ok(personal?.includes(view.personalEmail) && personal.includes(view.personalIdpId));
    assert.match(c.textContent ?? '', /already has an account here/i);
    assert.deepEqual(labels(c, 'confirm-binding'), ['Confirm and sign in']);
    assert.deepEqual(labels(c, 'skip-link'), ["Don't link, sign in with my company only"]);
    assert.deepEqual(labels(c, 'cancel-binding'), ['Cancel']);
    buttons(c, skip ? 'skip-link' : 'confirm-binding')[0].click();
    await settled();
    assert.deepEqual(calls[1], { transactionId: bindingId, companyReceipt: 'company',
      personalReceipt: skip ? '' : 'personal', confirm: true, skipPersonal: skip });
    assert.equal(sessionStorage.getItem(bindingKey), null);
  }
});

test('a binding failure shows an alert and Start again returns to the providers', async () => {
  const { callback, auth } = bindingPage();
  auth.mintBoundSignIn = async () => { throw new Error('expired <receipt>'); };
  const c = await callback();
  buttons(c, 'skip-link')[0].click();
  await settled();
  assert.ok(c.querySelector('.tp-error[role="alert"]')?.textContent?.includes('expired <receipt>'));
  const again = [...c.querySelectorAll('button')].find((b) => b.textContent === 'Start again');
  assert.ok(again);
  again.click();
  await settled();
  assert.deepEqual(labels(c, 'p'), ['Continue with Apple', 'Continue with Google', 'Continue with Microsoft']);
});

test('a canceled signed-out callback shows safe guidance and Back restores provider choices', async () => {
  const auth = new FakeOauth([GOOGLE, MICROSOFT], {}).auth();
  let mints = 0;
  auth.mintCallbackTokens = async () => {
    mints++;
    throw new Error('canceled callback reached the mint');
  };
  win.history.replaceState(null, '', '/?error=access_denied&error_description=private+provider+detail');

  const c = await mount(new RealSignIn(auth, signedOut, 'https://app.example.com/'));
  assert.equal(c.querySelector('[role="alert"]')?.textContent, 'Sign-in was canceled. Go back and try again.');
  assert.equal(win.location.search, '');

  buttons(c, 'back')[0].click();
  await settled();
  assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Microsoft']);
  assert.equal(c.querySelector('[role="alert"]')?.textContent, '');
  assert.equal(mints, 0);
  assert.equal(localStorage.length, 0);
});

// LoginAuth receives W2SError from the consumer's generated client. Mirror
// its fields here so the library tests can run independently of that model.
function w2sError(code: number, message: string, status: number): Error {
  return Object.assign(new Error(message), { name: 'W2SError', code, status });
}

for (const provider of [GOOGLE, MICROSOFT]) {
  test(`a denied ${provider.name} callback displays guidance without starting a session`, async () => {
    const oauth = new FakeOauth([GOOGLE, MICROSOFT], {});
    const auth = oauth.auth();
    auth.mintCallbackTokens = async (code, state) => {
      assert.equal(code, 'denied');
      assert.equal(state, 's');
      throw w2sError(7, `tenant does not offer sign-in with ${provider.name}`, 403);
    };
    const sessionWrites: string[] = [];
    const tokens = { ...signedOut, setRefreshToken: (token: string) => { sessionWrites.push(token); } };
    win.location.assign = (url) => { oauth.sent.push(String(url)); };
    const signIn = () => new RealSignIn(auth, tokens, 'https://app.example.com/');
    const start = await mount(signIn());
    const button = buttons(start, 'p').find((b) => b.textContent === `Continue with ${provider.name}`);
    assert.ok(button);
    button.click();
    await settled();
    assert.deepEqual(oauth.sent, [`https://idp${provider.providerIndex}.example/authorize`]);

    win.history.replaceState(null, '', '/?code=denied&state=s');
    const c = await mount(signIn());
    const alert = c.querySelector<HTMLElement>('.tp-error[role="alert"]');
    assert.equal(alert?.textContent, GENERIC_REFUSAL);
    assert.equal(alert?.dataset.reason, 'unknown');
    assert.deepEqual(sessionWrites, []);
    assert.equal(localStorage.length, 0);
    assert.equal(win.location.search, '');

    buttons(c, 'back')[0].click();
    await settled();
    assert.deepEqual(labels(c, 'p'), ['Continue with Google', 'Continue with Microsoft']);
    assert.equal(c.querySelector('[role="alert"]')?.textContent, '');
  });

  test(`a refused ${provider.name} add-sign-in shows the stable kernel guidance and keeps the existing session`, async () => {
    const reason = 'PERSONAL_LINK_REFUSAL_COMPANY_BORN_PERSON';
    const oauth = new FakeOauth([GOOGLE, MICROSOFT], {});
    const auth: LoginAuth = {
      ...oauth.auth(),
      async mintCallbackTokens(code, state) {
        assert.deepEqual([code, state], ['added', 's']);
        return { refreshToken: 'new-credential', accessToken: 'e30.e30.sig' };
      },
    };
    let refreshToken = 'existing-credential';
    const sessionWrites: string[] = [];
    const tokens = {
      ...signedOut,
      getRefreshToken: () => refreshToken,
      setRefreshToken: (token: string) => { sessionWrites.push(token); refreshToken = token; },
    };
    const merges: unknown[][] = [];
    const merger = {
      async mergePeople(current: string, added: string, confirm: boolean): Promise<string> {
        merges.push([current, added, confirm]);
        throw w2sError(9, `${reason}: ${raw}`, 500);
      },
    };
    win.location.assign = (url) => { oauth.sent.push(String(url)); };
    const signIn = () => new RealSignIn(auth, tokens, 'https://app.example.com/', merger);
    await signIn().startAdding(provider.providerIndex);
    assert.deepEqual(oauth.sent, [`https://idp${provider.providerIndex}.example/authorize`]);

    win.history.replaceState(null, '', '/?code=added&state=s');
    const c = await mount(signIn());
    const alert = c.querySelector<HTMLElement>('.tp-error[role="alert"]');
    assert.equal(alert?.textContent, REFUSAL_MESSAGES[reason]);
    assert.equal(alert?.dataset.reason, reason);
    assert.ok(!c.textContent?.includes(raw));
    assert.deepEqual(merges, [['existing-credential', 'new-credential', false]]);
    assert.deepEqual(sessionWrites, []);
    assert.equal(tokens.getRefreshToken(), 'existing-credential');
    assert.equal(win.location.search, '');
  });
}

test('reloading the link prompt offers linking again and Cancel discards the receipt', async () => {
  const { page, callback, calls } = bindingPage();
  await callback();
  assert.equal(win.location.search, '');
  const c = await page();
  assert.equal(c.querySelector('h2')?.textContent, 'Link your personal account');
  buttons(c, 'cancel-binding')[0].click();
  await settled();
  assert.equal(sessionStorage.getItem(bindingKey), null);
  assert.equal(buttons(c, 'p').length, 3);
  assert.deepEqual(calls, []);
});

test('reloading confirmation reads both identities again without signing in', async () => {
  const { page, callback, calls } = bindingPage();
  await callback(true);
  const c = await page();
  assert.ok(c.querySelector('[data-tp="binding-personal"]')?.textContent?.includes(view.personalEmail));
  const preview = { transactionId: bindingId, companyReceipt: 'company', personalReceipt: 'personal', confirm: false, skipPersonal: false };
  assert.deepEqual(calls, [preview, preview]);
});

const STALE = 'PERSONAL_LINK_REFUSAL_ANCHOR_PROOF_STALE';
const raw = 'server detail for the administrator';

/** The add callback over a signed-in session and a kernel that refuses the merge. */
function refusedAdd(reason: string, code: number) {
  const oauth = new FakeOauth([GOOGLE, APPLE, MICROSOFT, { name: 'Okta', providerIndex: 3 }], {});
  const auth: LoginAuth = {
    ...oauth.auth(),
    async mintCallbackTokens() { return { refreshToken: 'added', accessToken: 'e30.e30.sig' }; },
  };
  const tokens = { ...signedOut, getRefreshToken: () => 'current', provider: () => 'e30.e30.sig' };
  const merger = {
    async mergePeople() { throw Object.assign(new Error(`${reason}: ${raw}`), { code }); },
    async mergeCredentials() { return 'joined'; },
  };
  win.location.assign = (url) => { oauth.sent.push(String(url)); };
  const page = () => mount(new RealSignIn(auth, tokens, 'https://app.example.com/', merger));
  sessionStorage.setItem('tp-login-adding', '1');
  win.history.replaceState(null, '', '/?code=c&state=s');
  return { page, oauth };
}

test('a stale add callback asks for a fresh personal sign-in and sends the person to their choice', async () => {
  const { page, oauth } = refusedAdd(STALE, 7);
  const c = await page();
  assert.equal(c.querySelector('h2')?.textContent, 'Sign in again to continue');
  assert.ok(c.textContent?.includes(REFUSAL_MESSAGES[STALE]));
  assert.ok(!c.textContent?.includes(raw));
  assert.deepEqual(labels(c, 'reauth'), ['Sign in with Google', 'Sign in with Apple', 'Sign in with Microsoft']);
  buttons(c, 'reauth')[1].click();
  await settled();
  assert.deepEqual(oauth.sent, ['https://idp1.example/authorize']);
  assert.equal(JSON.parse(sessionStorage.getItem('tp-login-reauth') ?? 'null').stage, 'reauth');
});

test('Cancel and reload both return to the identity and abandon the waiting sign-in', async () => {
  for (const cancel of [true, false]) {
    const { page } = refusedAdd(STALE, 7);
    let c = await page();
    assert.ok(sessionStorage.getItem('tp-login-reauth'));
    assert.deepEqual(labels(c, 'cancel'), ['Cancel']);
    if (cancel) {
      buttons(c, 'cancel')[0].click();
      await settled();
    } else {
      c = await page();
    }
    assert.equal(sessionStorage.length, 0);
    assert.match(c.textContent ?? '', /Sign out of all/);
  }
});

test('a refused add shows the page message and reason, and Back returns to the identity', async () => {
  const company = 'PERSONAL_LINK_REFUSAL_COMPANY_BORN_PERSON';
  for (const [reason, code, message, shown] of [[company, 9, REFUSAL_MESSAGES[company], company],
    ['PERSONAL_LINK_REFUSAL_NEW', 7, GENERIC_REFUSAL, 'unknown']] as const) {
    const c = await refusedAdd(reason, code).page();
    const alert = c.querySelector<HTMLElement>('.tp-error[role="alert"]');
    assert.equal(alert?.textContent, message);
    assert.equal(alert?.dataset.reason, shown);
    assert.ok(!c.textContent?.includes(raw));
    assert.deepEqual(labels(c, 'back'), ['Back']);
    buttons(c, 'back')[0].click();
    await settled();
    assert.match(c.textContent ?? '', /Sign out of all/);
  }
});

test('an add button routes a re-auth or refusal to its screen', async () => {
  for (const err of [new ReauthNeeded(STALE), refusalOf({ message: `${STALE}: ${raw}` })]) {
    const signIn = stub(new Redirect(), ME, [{ idpId: 'microsoft' }]);
    signIn.startAdding = async () => { throw err; };
    const c = await mount(signIn);
    buttons(c, 'add')[0].click();
    await settled();
    assert.equal(buttons(c, 'add').length, 0);
    assert.ok(buttons(c, err instanceof ReauthNeeded ? 'reauth' : 'back').length);
    assert.ok(c.textContent?.includes(REFUSAL_MESSAGES[STALE]));
    assert.ok(!c.textContent?.includes(raw));
  }
});

test('a tenant-only session keeps its apps and sign-out without asking for a person account on reload', async () => {
  const me = { subject: '/users/tenant', tenant: '/tenants/alpha' };
  const signIn = stub(new Redirect(), me);
  let lookups = 0;
  signIn.canManageAccount = () => true;
  signIn.linkedAccounts = async () => {
    lookups++;
    throw Object.assign(new Error('this session is no longer valid: sign in again'), { code: 7 });
  };
  for (let render = 0; render < 2; render++) {
    const c = await mount(signIn, {
      title: 'Test fleet',
      apps: async () => [{ service: 'echo', title: 'Echo', path: '/-/apps/echo/', version: '1' }],
    });
    assert.equal(lookups, 0);
    assert.match(c.textContent ?? '', /\/tenants\/alpha/);
    assert.ok(c.querySelector('a[href="/-/apps/echo/"]'));
    assert.equal(buttons(c, 'out').length, 1);
    for (const kind of ['add', 'everywhere', 'delete', 'unlink', 'retry']) assert.equal(buttons(c, kind).length, 0);
    assert.equal(error(c), '');
  }
});
