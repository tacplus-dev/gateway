// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0

// SignIn's tenant handling against a fake fleet: the session credential's
// proofs say which tenants it vouches for, and the fake mint refuses any other
// with PERMISSION_DENIED, as kernel does (the step-up).
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { CompanyNotRegistered, ConfirmNeeded, InvalidDomain, SignIn, StepUpNeeded, identityFromToken, normalizeDomain, providerKind, startProviders, providerStates, signedInWith, vouchedTenants, type LoginAuth, type SessionTokens } from '../src/flow.ts';

import * as flow from '../src/flow.ts';

const ALPHA = '/tenants/alpha';
const PEOPLE = '/tenants/people';
const BETA = '/tenants/beta';

class MemoryStorage {
  private readonly m = new Map<string, string>();
  get length() { return this.m.size; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}

const jwt = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

const credential = (...tenants: string[]) => jwt({
  sub: '/users/x1', namespace: PEOPLE, xid_gen: 1,
  proofs: [{ idp_id: 'google', sub: 'g1', tenants, claims: { email: 'p@example.com' } }],
});

const accessToken = (tenant: string) => jwt({ sub: '/users/x1', email: 'p@example.com', namespace: tenant });

/** The generated MintTokenProvider's part SignIn uses, minting as kernel would. */
class FakeTokens implements SessionTokens {
  /** tenant_namespace of every refresh → access mint, '' for none. */
  readonly requests: string[] = [];
  private tenant: string | null = null;
  private readonly storage: MemoryStorage;
  constructor(storage: MemoryStorage) { this.storage = storage; }
  getRefreshToken() { return this.storage.getItem('w2sm.refresh_token'); }
  setRefreshToken(t: string) { this.storage.setItem('w2sm.refresh_token', t); }
  clear() { this.storage.removeItem('w2sm.refresh_token'); }
  setTenantNamespace(ns: string | null) { this.tenant = ns || null; }
  async provider(): Promise<string> {
    const ns = this.tenant ?? '';
    this.requests.push(ns);
    const refresh = this.getRefreshToken() ?? '';
    if (signedInWith(refresh).length === 0) {
      // A legacy refresh token: refused INVALID_ARGUMENT with a tenant, else its own.
      if (ns) throw Object.assign(new Error('tenant_namespace on a legacy refresh token'), { code: 3 });
      return accessToken(JSON.parse(Buffer.from(refresh.split('.')[1], 'base64url').toString()).namespace);
    }
    const want = ns || PEOPLE;
    if (!vouchedTenants(this.getRefreshToken()).includes(want)) {
      throw Object.assign(new Error(`no live proof vouches for ${want}`), { code: 7 });
    }
    return accessToken(want);
  }
}

/** A provider return carrying `cred` and the first AT, in `firstTenant`. */
const authReturning = (cred: string, firstTenant: string): LoginAuth => ({
  async listProviders() { return [{ name: 'Google', providerIndex: 0 }]; },
  async authorize() { return 'https://idp.example/authorize'; },
  async mintCallbackTokens() { return { refreshToken: cred, accessToken: accessToken(firstTenant) }; },
  async revokeSession() {},
});

let local: MemoryStorage;

beforeEach(() => {
  local = new MemoryStorage();
  Object.assign(globalThis, {
    localStorage: local,
    sessionStorage: new MemoryStorage(),
    history: { replaceState() {} },
    window: { location: { pathname: '/', assign() {} } },
  });
});

/** Signs in through a provider return; returns the page's SignIn and its tokens. */
async function signedIn(cred: string, firstTenant: string) {
  const tokens = new FakeTokens(local);
  const signIn = new SignIn(authReturning(cred, firstTenant), tokens, 'https://fleet.example/');
  await signIn.complete('?code=c&state=s');
  return { signIn, tokens };
}

/** The same browser, page reloaded: a fresh SignIn and provider over the same storage. */
function reloaded(cred: string, firstTenant: string) {
  const tokens = new FakeTokens(local);
  return { signIn: new SignIn(authReturning(cred, firstTenant), tokens, 'https://fleet.example/'), tokens };
}

test('a canceled signed-out callback clears the URL without minting', async () => {
  const replacements: unknown[][] = [];
  history.replaceState = (...args) => { replacements.push(args); };
  const tokens = new FakeTokens(local);
  const auth = authReturning(credential(ALPHA), ALPHA);
  let mints = 0;
  const signIn = new SignIn({
    ...auth,
    async mintCallbackTokens(code, state) {
      mints++;
      return auth.mintCallbackTokens(code, state);
    },
  }, tokens, 'https://fleet.example/');

  await assert.rejects(signIn.complete('?error=access_denied&error_description=private+provider+detail'), {
    message: 'Sign-in was canceled. Go back and try again.',
  });
  assert.deepEqual(replacements, [[null, '', '/']]);
  assert.equal(mints, 0);
  assert.equal(tokens.getRefreshToken(), null);
});

test('an org sign-in is active in the org, and a refresh names it', async () => {
  const cred = credential(ALPHA, PEOPLE);
  const { signIn, tokens } = await signedIn(cred, ALPHA);
  assert.equal(signIn.activeTenant(), ALPHA);
  assert.equal((await signIn.current())?.tenant, ALPHA);
  assert.deepEqual(tokens.requests, [ALPHA]);
});

test('the org tenant survives a page reload', async () => {
  const cred = credential(ALPHA, PEOPLE);
  await signedIn(cred, ALPHA);
  const { signIn, tokens } = reloaded(cred, ALPHA);
  assert.equal((await signIn.current())?.tenant, ALPHA);
  assert.deepEqual(tokens.requests, [ALPHA]);
});

test('the page lists the tenants the credential vouches for', async () => {
  const { signIn } = await signedIn(credential(ALPHA, PEOPLE), ALPHA);
  assert.deepEqual(signIn.tenants(), [ALPHA, PEOPLE]);
});

test('switching to people and back', async () => {
  const cred = credential(ALPHA, PEOPLE);
  const { signIn, tokens } = await signedIn(cred, ALPHA);
  assert.equal((await signIn.switchTenant(PEOPLE)).tenant, PEOPLE);
  assert.equal(signIn.activeTenant(), PEOPLE);
  assert.equal((await signIn.current())?.tenant, PEOPLE);
  assert.equal(tokens.requests[tokens.requests.length - 1], PEOPLE);

  const again = reloaded(cred, ALPHA);
  assert.equal((await again.signIn.current())?.tenant, PEOPLE, 'the switch survives a reload');

  assert.equal((await again.signIn.switchTenant(ALPHA)).tenant, ALPHA);
  assert.equal((await again.signIn.current())?.tenant, ALPHA);
  assert.equal(again.tokens.requests[again.tokens.requests.length - 1], ALPHA);
});

test('a personal-only sign-in shows only people', async () => {
  const { signIn, tokens } = await signedIn(credential(PEOPLE), PEOPLE);
  assert.deepEqual(signIn.tenants(), [PEOPLE]);
  assert.equal((await signIn.current())?.tenant, PEOPLE);
  assert.deepEqual(tokens.requests, [PEOPLE]);
});

test('a tenant no proof vouches for asks for step-up and keeps the active tenant', async () => {
  const { signIn } = await signedIn(credential(ALPHA, PEOPLE), ALPHA);
  await assert.rejects(signIn.switchTenant(BETA), (e: unknown) => e instanceof StepUpNeeded && e.tenant === BETA);
  assert.equal(signIn.activeTenant(), ALPHA);
  assert.equal((await signIn.current())?.tenant, ALPHA);
});

test('a stepped-up sign-in finishes the switch it was for', async () => {
  const tokens = new FakeTokens(local);
  const merged = credential(ALPHA, PEOPLE, BETA);
  const merger = { async mergePeople() { return merged; } };
  const signIn = new SignIn(authReturning(credential(ALPHA, PEOPLE), ALPHA), tokens, 'https://fleet.example/', merger);
  await signIn.complete('?code=c&state=s');
  await assert.rejects(signIn.switchTenant(BETA), StepUpNeeded);

  // The step-up is adding the tenant's sign-in; the provider returns to a reloaded page.
  await signIn.startAdding(0, BETA);
  const back = new SignIn(authReturning(credential(BETA, PEOPLE), BETA), new FakeTokens(local), 'https://fleet.example/', merger);
  await back.complete('?code=c&state=s');
  assert.equal(back.activeTenant(), BETA);
  assert.equal((await back.current())?.tenant, BETA);
});

test('a legacy refresh token (a tenant IdP login) never names a tenant', async () => {
  const legacy = jwt({ sub: 'u1', namespace: ALPHA });
  const tokens = new FakeTokens(local);
  const signIn = new SignIn(authReturning(legacy, ALPHA), tokens, 'https://fleet.example/');
  await signIn.complete('?code=c&state=s');
  assert.equal((await signIn.current())?.tenant, ALPHA);
  assert.deepEqual(tokens.requests, ['']);
  assert.deepEqual(signIn.tenants(), []);
});

test('signing out forgets the tenant', async () => {
  const { signIn } = await signedIn(credential(ALPHA, PEOPLE), ALPHA);
  await signIn.signOut();
  assert.equal(signIn.activeTenant(), null);
});

// Signing out of one provider: kernel.UserMint.RevokeCredentialProof drops that
// provider's proofs and answers the remaining credential and an access token,
// in the bearer's tenant when a remaining proof vouches it, else people's.

const GOOGLE_P = { name: 'Google', providerIndex: 0 };
const APPLE_P = { name: 'Apple', providerIndex: 1 };

/** A session credential with one proof per [idp_id, ...tenants]. */
const credentialOf = (...proofs: Array<[string, ...string[]]>) => jwt({
  sub: '/users/x1', namespace: PEOPLE, xid_gen: 1,
  proofs: proofs.map(([idp, ...tenants]) => ({ idp_id: idp, sub: `${idp}-1`, tenants, claims: { email: `p@${idp}.example` } })),
});

/** Revokes as kernel does: NOT_FOUND for a provider the credential has no proof of, null for the last. */
class FakeRevoker {
  readonly calls: string[] = [];
  async revokeProof(current: string, idpId: string) {
    this.calls.push(idpId);
    const proofs = JSON.parse(Buffer.from(current.split('.')[1], 'base64url').toString()).proofs as Array<{ idp_id: string; tenants: string[] }>;
    const kept = proofs.filter((p) => p.idp_id !== idpId);
    if (kept.length === proofs.length) throw Object.assign(new Error('no such proof'), { code: 5 });
    if (kept.length === 0) return null;
    const credential = credentialOf(...kept.map((p): [string, ...string[]] => [p.idp_id, ...p.tenants]));
    const active = localStorage.getItem('tp-login-tenant') ?? PEOPLE;
    return { credential, accessToken: accessToken(vouchedTenants(credential).includes(active) ? active : PEOPLE) };
  }
}

/** Signed in with `cred`, the fleet offering Google and Apple, signing out of one allowed. */
async function signedInWithProviders(cred: string, firstTenant: string) {
  const revoked: string[] = [];
  const auth: LoginAuth = {
    ...authReturning(cred, firstTenant),
    async listProviders() { return [GOOGLE_P, APPLE_P]; },
    async revokeSession() { revoked.push('session'); },
  };
  const tokens = new FakeTokens(local);
  const revoker = new FakeRevoker();
  const merger = { async mergePeople() { return cred; } };
  const signIn = new SignIn(auth, tokens, 'https://fleet.example/', merger, revoker);
  await signIn.complete('?code=c&state=s');
  return { signIn, tokens, revoker, revoked };
}

const states = (s: Array<{ provider: { name: string }; held?: string }>) => s.map((p) => [p.provider.name, p.held ?? null]);

test('providerStates: no sign-in held, every provider is one to add', () => {
  assert.deepEqual(states(providerStates([GOOGLE_P, APPLE_P], [])), [['Google', null], ['Apple', null]]);
});

test('the page states each provider: one held', async () => {
  const { signIn } = await signedInWithProviders(credentialOf(['google', ALPHA, PEOPLE]), ALPHA);
  assert.deepEqual(states(await signIn.providerStates()), [['Google', 'google'], ['Apple', null]]);
});

test('the page states each provider: all held', async () => {
  const { signIn } = await signedInWithProviders(credentialOf(['google', ALPHA, PEOPLE], ['apple', PEOPLE]), ALPHA);
  assert.deepEqual(states(await signIn.providerStates()), [['Google', 'google'], ['Apple', 'apple']]);
});

test('the page states each provider: none held (a legacy refresh token)', async () => {
  const { signIn } = await signedInWithProviders(jwt({ sub: 'u1', namespace: ALPHA }), ALPHA);
  assert.deepEqual(states(await signIn.providerStates()), [['Google', null], ['Apple', null]]);
});

test('signing out of one provider keeps the others and the session', async () => {
  const { signIn, revoker, revoked } = await signedInWithProviders(credentialOf(['google', ALPHA, PEOPLE], ['apple', PEOPLE]), ALPHA);
  await signIn.signOutOf('google');
  assert.deepEqual(revoker.calls, ['google']);
  assert.deepEqual(revoked, [], 'the session is not ended');
  assert.deepEqual(signIn.signedInWith().map((s) => s.idpId), ['apple']);
  assert.deepEqual(states(await signIn.providerStates()), [['Google', null], ['Apple', 'apple']]);
  // alpha was vouched only by the Google proof: the session is people's now.
  assert.equal(signIn.activeTenant(), PEOPLE);
  assert.deepEqual(signIn.tenants(), [PEOPLE]);
  assert.equal((await signIn.current())?.tenant, PEOPLE, 'the page is still usable');
});

test('signing out of one provider keeps the tenant a remaining sign-in vouches', async () => {
  const { signIn } = await signedInWithProviders(credentialOf(['google', PEOPLE], ['apple', ALPHA, PEOPLE]), ALPHA);
  await signIn.signOutOf('google');
  assert.equal(signIn.activeTenant(), ALPHA);
  assert.equal((await signIn.current())?.tenant, ALPHA);
});

test('signing out of the last provider is signing out of all', async () => {
  const { signIn, revoker, revoked } = await signedInWithProviders(credentialOf(['google', ALPHA, PEOPLE]), ALPHA);
  await signIn.signOutOf('google');
  assert.deepEqual(revoker.calls, [], 'the session is ended, not trimmed');
  assert.deepEqual(revoked, ['session']);
  assert.equal(await signIn.current(), null);
  assert.equal(signIn.activeTenant(), null);
});

test('a session kernel ends while signing out of one is signed out of all', async () => {
  const { signIn, revoker, revoked } = await signedInWithProviders(credentialOf(['google', PEOPLE], ['apple', PEOPLE]), PEOPLE);
  revoker.revokeProof = async () => null;
  await signIn.signOutOf('google');
  assert.deepEqual(revoked, ['session']);
  assert.equal(await signIn.current(), null);
});

// The person's account: kernel.UserMint's GetLinkedAccounts, DeleteIdentityLink,
// RevokeSessions and DeleteAccount, each presented the session credential.

/** Answers as kernel does: the links and memberships, a refusal to remove the
 * sign-in the presented credential holds, and DeleteAccount's warning first. */
class FakeAccount {
  readonly calls: string[] = [];
  links = [
    { idpId: 'google', subject: 'google-1', addedAtMs: Date.UTC(2026, 9, 1) },
    { idpId: 'apple', subject: 'apple-1', addedAtMs: Date.UTC(2026, 9, 2) },
    { idpId: 'apple', subject: 'apple-2', addedAtMs: Date.UTC(2026, 9, 3) },
  ];
  memberships = [
    { tenant: ALPHA, joinedAtMs: 1, revokedAtMs: 0 },
    { tenant: BETA, joinedAtMs: 2, revokedAtMs: 0 },
    { tenant: '/tenants/gone', joinedAtMs: 3, revokedAtMs: 4 },
  ];
  async linkedAccounts() {
    this.calls.push('get');
    return { signIns: this.links, memberships: this.memberships };
  }
  async deleteIdentityLink(credential: string, idpId: string, subject: string) {
    this.calls.push(`unlink ${idpId} ${subject} with ${signedInWith(credential).map((s) => s.idpId).join(',')}`);
    if (signedInWith(credential).some((s) => s.idpId === idpId && s.subject === subject)) {
      throw Object.assign(new Error('that is the sign-in this session uses'), { code: 9 });
    }
    this.links = this.links.filter((l) => !(l.idpId === idpId && l.subject === subject));
  }
  async revokeSessions(credential: string) {
    this.calls.push(`revoke with ${signedInWith(credential).map((s) => s.idpId).join(',')}`);
  }
  async deleteAccount(credential: string, confirm: boolean) {
    this.calls.push(`delete ${confirm} with ${signedInWith(credential).map((s) => s.idpId).join(',')}`);
    if (!confirm) throw new ConfirmNeeded('deleting this account removes its 3 sign-in(s) and 2 tenant membership(s)');
  }
}

async function signedInWithAccount(cred: string, firstTenant: string) {
  const ended: string[] = [];
  const auth: LoginAuth = { ...authReturning(cred, firstTenant), async revokeSession() { ended.push('oauth'); } };
  const tokens = new FakeTokens(local);
  const account = new FakeAccount();
  const signIn = new SignIn(auth, tokens, 'https://fleet.example/', undefined, undefined, account);
  await signIn.complete('?code=c&state=s');
  return { signIn, tokens, account, ended };
}

test('a session credential\'s sign-ins carry their provider subjects', () => {
  assert.deepEqual(signedInWith(credentialOf(['google', PEOPLE])), [{ idpId: 'google', subject: 'google-1', email: 'p@google.example' }]);
});

test('linked accounts mark the sign-ins the session holds, and list live memberships', async () => {
  const { signIn } = await signedInWithAccount(credentialOf(['google', PEOPLE], ['apple', PEOPLE]), PEOPLE);
  assert.equal(signIn.canManageAccount(), true);
  const linked = await signIn.linkedAccounts();
  assert.deepEqual(linked.signIns.map((s) => [s.idpId, s.subject, s.inSession]),
    [['google', 'google-1', true], ['apple', 'apple-1', true], ['apple', 'apple-2', false]]);
  assert.deepEqual(linked.memberships.map((m) => m.tenant), [ALPHA, BETA], 'a revoked membership is not listed');
});

test('removing a sign-in presents the session credential, and kernel refuses the session\'s own', async () => {
  const { signIn, account } = await signedInWithAccount(credentialOf(['google', PEOPLE], ['apple', PEOPLE]), PEOPLE);
  await signIn.removeSignIn('apple', 'apple-2');
  assert.deepEqual(account.calls, ['unlink apple apple-2 with google,apple']);
  assert.deepEqual((await signIn.linkedAccounts()).signIns.map((s) => s.subject), ['google-1', 'apple-1']);
  await assert.rejects(signIn.removeSignIn('google', 'google-1'), /this session uses/);
  assert.notEqual(await signIn.current(), null, 'the session stays');
});

test('signing out everywhere revokes every session, then forgets this one', async () => {
  const { signIn, account } = await signedInWithAccount(credentialOf(['google', ALPHA, PEOPLE]), ALPHA);
  await signIn.signOutEverywhere();
  assert.deepEqual(account.calls, ['revoke with google']);
  assert.equal(await signIn.current(), null);
  assert.equal(signIn.activeTenant(), null);
});

test('deleting the account warns first, and deletes only when confirmed', async () => {
  const { signIn, account } = await signedInWithAccount(credentialOf(['google', PEOPLE]), PEOPLE);
  await assert.rejects(signIn.deleteAccount(false),
    (e: unknown) => e instanceof ConfirmNeeded && /removes its 3 sign-in/.test(e.message));
  assert.notEqual(await signIn.current(), null, 'the warning deletes nothing');
  await signIn.deleteAccount(true);
  assert.deepEqual(account.calls, ['delete false with google', 'delete true with google']);
  assert.equal(await signIn.current(), null);
  assert.equal(signIn.activeTenant(), null);
});

test('without an account manager, the account screens are not offered', async () => {
  const { signIn } = await signedIn(credential(PEOPLE), PEOPLE);
  assert.equal(signIn.canManageAccount(), false);
  await assert.rejects(signIn.linkedAccounts());
});

// A token's payload is base64url of UTF-8 JSON (#105): non-ASCII claims read as
// they were issued, and a payload that is not UTF-8 is refused as one that is
// not JSON is.

const EQUIPE = '/tenants/équipe';

/** A JWT whose payload is `bytes`, as they are. */
const jwtOfBytes = (bytes: Buffer) => `e30.${bytes.toString('base64url')}.sig`;

test('an access token\'s non-ASCII claims read as issued', () => {
  assert.deepEqual(identityFromToken(jwt({ sub: '用户', email: 'josé@example.com', namespace: EQUIPE })),
    { subject: '用户', email: 'josé@example.com', tenant: EQUIPE });
});

test('a session credential\'s non-ASCII proofs read as issued', () => {
  const cred = jwt({ sub: '/users/x1', namespace: PEOPLE, proofs: [{ idp_id: 'google', sub: 'gö-1', tenants: [EQUIPE], claims: { email: 'josé@example.com' } }] });
  assert.deepEqual(signedInWith(cred), [{ idpId: 'google', subject: 'gö-1', email: 'josé@example.com' }]);
  assert.deepEqual(vouchedTenants(cred), [EQUIPE]);
});

test('a non-ASCII tenant is active as issued, and a refresh names it to the mint', async () => {
  const { signIn, tokens } = await signedIn(credential(EQUIPE, PEOPLE), EQUIPE);
  assert.equal(signIn.activeTenant(), EQUIPE);
  assert.equal((await signIn.current())?.tenant, EQUIPE);
  assert.deepEqual(tokens.requests, [EQUIPE]);
});

test('a payload that is not UTF-8 is refused as one that is not JSON', () => {
  const notJson = jwtOfBytes(Buffer.from('{"sub":'));
  // 0xff never occurs in UTF-8; as Latin-1 it would read as "ÿ".
  const notUtf8 = jwtOfBytes(Buffer.concat([Buffer.from('{"sub":"'), Buffer.from([0xff]), Buffer.from('","namespace":"/tenants/alpha","proofs":[{"idp_id":"google","tenants":["/tenants/alpha"]}]}')]));
  // A byte order mark is not JSON whitespace: kept, it fails the parse as before.
  const bom = jwtOfBytes(Buffer.from('\ufeff{"sub":"u1","namespace":"/tenants/alpha","proofs":[{"idp_id":"google","tenants":["/tenants/alpha"]}]}'));
  for (const token of [notJson, notUtf8, bom]) {
    assert.throws(() => identityFromToken(token));
    assert.deepEqual(signedInWith(token), []);
    assert.deepEqual(vouchedTenants(token), []);
  }
});

// The signed-out page's choices and Custom, against a fake oauth that records
// what it is asked and where the browser is sent.

test('the start page offers the first Apple, Google and Microsoft provider, in ListProviders\' order', () => {
  const listed = [
    { name: 'Google', providerIndex: 0 },
    { name: 'Okta (Acme)', providerIndex: 1 },
    { name: 'Sign in with Apple', providerIndex: 2 },
    { name: 'Microsoft', providerIndex: 3 },
    { name: 'Google Workspace (Acme)', providerIndex: 4 },
  ];
  assert.deepEqual(startProviders(listed).map((p) => p.providerIndex), [0, 2, 3]);
  assert.deepEqual(listed.map((p) => providerKind(p.name)), ['google', null, 'apple', 'microsoft', 'google']);
});

test('a fleet without one of the three offers the ones it has', () => {
  assert.deepEqual(startProviders([{ name: 'Apple', providerIndex: 0 }, { name: 'GitHub', providerIndex: 1 }]),
    [{ name: 'Apple', providerIndex: 0 }]);
  assert.deepEqual(startProviders([]), []);
});

test('a domain is trimmed, lower-cased and put in its ASCII form', () => {
  assert.equal(normalizeDomain('  Example.COM. '), 'example.com');
  assert.equal(normalizeDomain('corp.acme.co.uk'), 'corp.acme.co.uk');
  assert.equal(normalizeDomain('bücher.example'), 'xn--bcher-kva.example');
});

test('what is not a domain is refused', () => {
  for (const bad of ['', '   ', 'p@example.com', 'example', 'https://example.com/login', 'example.com:443',
    'example.com/path', '10.0.0.1', '-bad.example', 'bad-.example', 'a..example', 'ex ample.com',
    `${'a'.repeat(64)}.example`, `${'a.'.repeat(127)}example`]) {
    assert.throws(() => normalizeDomain(bad), InvalidDomain, JSON.stringify(bad));
  }
  assert.throws(() => normalizeDomain('p@example.com'), /not an email address/);
});

/** oauth's AuthorizeSignInDomain as a table of registered domains. */
class FakeDomains {
  readonly asked: Array<[string, string]> = [];
  readonly sent: string[] = [];
  private readonly registered: Record<string, string>;
  private readonly failure?: Error;
  constructor(registered: Record<string, string>, failure?: Error) {
    this.registered = registered;
    this.failure = failure;
  }
  auth(): LoginAuth {
    return {
      ...authReturning(credential(PEOPLE), PEOPLE),
      authorizeSignInDomain: async (domain, callbackUrl) => {
        this.asked.push([domain, callbackUrl]);
        if (this.failure) throw this.failure;
        return this.registered[domain] ?? null;
      },
    };
  }
  signIn(): SignIn {
    (globalThis as Record<string, unknown>).window = { location: { pathname: '/', assign: (u: string) => this.sent.push(u) } };
    return new SignIn(this.auth(), new FakeTokens(local), 'https://fleet.example/');
  }
}

const ACME_IDP = 'https://login.acme.example:8443/oauth2/authorize?client_id=c&state=s';

test('an automatic tenant domain is sent whole, never parsed as a tenant id', async () => {
  const domain = 't7sample.tenants.example';
  const fake = new FakeDomains({ [domain]: ACME_IDP });
  const signIn = fake.signIn();
  await signIn.lookUpCompany(' T7SAMPLE.Tenants.Example. ');
  assert.deepEqual(fake.asked, [[domain, 'https://fleet.example/']]);
  assert.deepEqual(fake.sent, []);
  await signIn.continueWithCompany();
  assert.deepEqual(fake.sent, [ACME_IDP]);
});

test('a registered domain answers its IdP host, and the browser goes nowhere until continue', async () => {
  const fake = new FakeDomains({ 'acme.example': ACME_IDP });
  const signIn = fake.signIn();
  assert.equal(signIn.canUseCompany(), true);
  const company = await signIn.lookUpCompany(' ACME.example ');
  assert.deepEqual(company, { domain: 'acme.example', host: 'login.acme.example:8443', redirectUrl: ACME_IDP });
  assert.deepEqual(fake.asked, [['acme.example', 'https://fleet.example/']]);
  assert.deepEqual(fake.sent, [], 'the lookup itself never redirects');
  await signIn.continueWithCompany();
  assert.deepEqual(fake.sent, [ACME_IDP]);
});

test('an unregistered domain is refused with #19\'s words, and nothing can be continued to', async () => {
  const fake = new FakeDomains({ 'acme.example': ACME_IDP });
  const signIn = fake.signIn();
  await signIn.lookUpCompany('acme.example');
  await assert.rejects(signIn.lookUpCompany('other.example'), (err: unknown) =>
    err instanceof CompanyNotRegistered && err.domain === 'other.example' && /your company isn't registered/.test(err.message));
  // The earlier lookup is dropped with the new one: continue goes nowhere.
  await assert.rejects(signIn.continueWithCompany(), /enter your company's domain first/);
  assert.deepEqual(fake.sent, []);
});

test('an invalid domain is refused before any call', async () => {
  const fake = new FakeDomains({ 'acme.example': ACME_IDP });
  const signIn = fake.signIn();
  for (const bad of ['', 'p@acme.example', 'acme']) await assert.rejects(signIn.lookUpCompany(bad), InvalidDomain);
  assert.deepEqual(fake.asked, []);
  assert.deepEqual(fake.sent, []);
});

test('a failed lookup is the caller\'s error, not "not registered"', async () => {
  const limited = Object.assign(new Error('too many sign-in lookups for this domain, try again in a minute'), { code: 8 });
  const signIn = new FakeDomains({}, limited).signIn();
  await assert.rejects(signIn.lookUpCompany('acme.example'), (err: unknown) => err === limited);
});

test('an answer that is not an https URL is not followed', async () => {
  for (const url of ['http://login.acme.example/authorize', 'javascript:alert(1)', 'not a url']) {
    const fake = new FakeDomains({ 'acme.example': url });
    const signIn = fake.signIn();
    await assert.rejects(signIn.lookUpCompany('acme.example'), /not https|not a URL/, url);
    await assert.rejects(signIn.continueWithCompany());
    assert.deepEqual(fake.sent, [], url);
  }
});

test('cancelling a looked-up company leaves nothing to continue to', async () => {
  const fake = new FakeDomains({ 'acme.example': ACME_IDP });
  const signIn = fake.signIn();
  await signIn.lookUpCompany('acme.example');
  signIn.cancelCompany();
  await assert.rejects(signIn.continueWithCompany());
  assert.deepEqual(fake.sent, []);
});

test('an app whose oauth client has no domain lookup offers no Custom choice', async () => {
  const signIn = new SignIn(authReturning(credential(PEOPLE), PEOPLE), new FakeTokens(local), 'https://fleet.example/');
  assert.equal(signIn.canUseCompany(), false);
  await assert.rejects(signIn.lookUpCompany('acme.example'));
});

const COMPANY_KEY = 'tp-login-company';

test('continuing remembers the company only with consent', async () => {
  const signIn = new FakeDomains({ 'example.com': ACME_IDP }).signIn();
  await signIn.lookUpCompany('example.com');
  assert.equal(local.length, 0);
  await signIn.continueWithCompany();
  assert.equal(local.length, 0);
  await signIn.continueWithCompany(false);
  assert.equal(local.length, 0);
  await signIn.continueWithCompany(true);
  assert.equal(local.getItem(COMPANY_KEY), 'example.com');
});

test('the only stored value is the normalized company domain', async () => {
  const signIn = new FakeDomains({ 'example.com': ACME_IDP }).signIn();
  await signIn.lookUpCompany(' Example.COM. ');
  await signIn.continueWithCompany(true);
  assert.equal(local.getItem(COMPANY_KEY), 'example.com');
  assert.equal(local.length, 1, 'no other value holds the IdP host or URL');
});

test('reading the remembered company removes an invalid domain', () => {
  const signIn = new FakeDomains({}).signIn();
  local.setItem(COMPANY_KEY, ACME_IDP);
  assert.equal(signIn.rememberedCompany(), null);
  assert.equal(local.getItem(COMPANY_KEY), null);
  local.setItem(COMPANY_KEY, 'example.com');
  assert.equal(signIn.rememberedCompany(), 'example.com');
});

test('each use looks up the remembered domain with this page as the callback', async () => {
  const registered = { 'example.com': ACME_IDP };
  const fake = new FakeDomains(registered);
  const signIn = fake.signIn();
  await signIn.lookUpCompany('example.com');
  await signIn.continueWithCompany(true);
  const back = fake.signIn();
  for (const host of ['idp.one.example', 'idp.two.example']) {
    registered['example.com'] = `https://${host}/login`;
    assert.equal((await back.useRememberedCompany()).host, host);
  }
  assert.deepEqual(fake.asked, Array(3).fill(['example.com', 'https://fleet.example/']));
  assert.deepEqual(fake.sent, [ACME_IDP]);
});

test('forgetCompany removes the remembered domain', () => {
  const signIn = new FakeDomains({}).signIn();
  local.setItem(COMPANY_KEY, 'example.com');
  signIn.forgetCompany();
  assert.equal(local.getItem(COMPANY_KEY), null);
  assert.equal(signIn.rememberedCompany(), null);
});

test('signing out forgets the company', async () => {
  const { signIn } = await signedIn(credential(PEOPLE), PEOPLE);
  local.setItem(COMPANY_KEY, 'example.com');
  await signIn.signOut();
  assert.equal(local.getItem(COMPANY_KEY), null);
});

test('signing out everywhere forgets the company', async () => {
  const { signIn } = await signedInWithAccount(credential(PEOPLE), PEOPLE);
  local.setItem(COMPANY_KEY, 'example.com');
  await signIn.signOutEverywhere();
  assert.equal(local.getItem(COMPANY_KEY), null);
});

test('deleting the account forgets the company on confirmation', async () => {
  const { signIn } = await signedInWithAccount(credential(PEOPLE), PEOPLE);
  local.setItem(COMPANY_KEY, 'example.com');
  await assert.rejects(signIn.deleteAccount(false), ConfirmNeeded);
  assert.equal(local.getItem(COMPANY_KEY), 'example.com');
  await signIn.deleteAccount(true);
  assert.equal(local.getItem(COMPANY_KEY), null);
});

test('signing out of one provider keeps the company until the last sign-in goes', async () => {
  const { signIn } = await signedInWithProviders(credentialOf(['google', PEOPLE], ['apple', PEOPLE]), PEOPLE);
  local.setItem(COMPANY_KEY, 'example.com');
  await signIn.signOutOf('google');
  assert.equal(local.getItem(COMPANY_KEY), 'example.com');
  await signIn.signOutOf('apple');
  assert.equal(local.getItem(COMPANY_KEY), null);
});

test('remembering another company replaces the first one', async () => {
  const signIn = new FakeDomains({ 'one.example': ACME_IDP, 'two.example': ACME_IDP }).signIn();
  await signIn.lookUpCompany('one.example');
  await signIn.continueWithCompany(true);
  await signIn.lookUpCompany('two.example');
  await signIn.continueWithCompany(false);
  assert.equal(local.getItem(COMPANY_KEY), 'one.example');
  await signIn.continueWithCompany(true);
  assert.equal(local.getItem(COMPANY_KEY), 'two.example');
  assert.equal(local.length, 1);
});

const BINDING_KEY = 'tp-login-binding';
const CALLBACK = 'https://fleet.example/';
const RETURN = '?code=c&state=s';

// The fleet chooses the tenant. Both providers can return a tenant or a personal session.
const google = { name: 'Google', providerIndex: 4 };
const microsoft = { name: 'Microsoft', providerIndex: 7 };
for (const [provider, idpId, companyTenant] of [
  [google, 'google', ALPHA],
  [microsoft, 'microsoft', BETA],
] as const) {
  for (const tenant of [companyTenant, PEOPLE]) {
    test(`${provider.name} mints in the fleet-returned tenant ${tenant} after reload`, async () => {
      const tokens = new FakeTokens(local);
      const proofTenants = tenant === PEOPLE ? [PEOPLE] : [tenant, PEOPLE];
      const response = authReturning(credentialOf([idpId, ...proofTenants]), tenant);
      const auth: LoginAuth = {
        ...response,
        async listProviders() { return [microsoft, google]; },
        async authorize(index, callbackUrl) {
          assert.equal(index, provider.providerIndex);
          assert.equal(callbackUrl, CALLBACK);
          return `https://${idpId}.example/authorize`;
        },
        async mintCallbackTokens(code, state) {
          assert.deepEqual([code, state], ['c', 's']);
          return response.mintCallbackTokens(code, state);
        },
      };
      const redirects: string[] = [];
      window.location.assign = (url) => { redirects.push(String(url)); };
      const signIn = new SignIn(auth, tokens, CALLBACK);
      const choice = (await signIn.startProviders()).find((p) => p.name === provider.name);
      assert.ok(choice);
      await signIn.start(choice.providerIndex);
      assert.deepEqual(redirects, [`https://${idpId}.example/authorize`]);

      const returned = new SignIn(auth, tokens, CALLBACK);
      await returned.complete(RETURN);
      assert.deepEqual(signedInWith(tokens.getRefreshToken()).map((proof) => proof.idpId), [idpId]);
      assert.equal(returned.activeTenant(), tenant);

      const nextTokens = new FakeTokens(local);
      assert.equal((await new SignIn(auth, nextTokens, CALLBACK).current())?.tenant, tenant);
      assert.deepEqual(nextTokens.requests, [tenant]);
    });
  }
}

const companyView = { tenant: ALPHA, companyEmail: 'p@acme.example', personalIdpId: '', personalEmail: '', personalHasAccount: false };
const both = { ...companyView, personalIdpId: 'apple', personalEmail: 'p@home.example', personalHasAccount: true };
const session = { refreshToken: credential(ALPHA, PEOPLE), accessToken: accessToken(ALPHA) };

/** A company sign-in that opens a binding, then a fresh personal sign-in. */
function bindingFleet() {
  const calls: unknown[] = [];
  const ids: string[] = [];
  const sent: string[] = [];
  window.location.assign = (url) => { sent.push(String(url)); };
  const leg = { bindingPending: true as const, receipt: 'company-seal', transactionId: '', view: companyView };
  const auth: LoginAuth = {
    ...authReturning(session.refreshToken, ALPHA),
    async authorizeSignInDomain(_domain, _url, id) {
      ids.push(id ?? '');
      leg.transactionId = id ?? '';
      return ACME_IDP;
    },
    async authorize(...args) { calls.push(args); return 'https://personal.example/login'; },
    async mintCallbackTokens() { return leg; },
    async mintBoundSignIn(req) {
      calls.push(req);
      return { view: both, session: req.confirm ? session : null };
    },
  };
  const tokens = new FakeTokens(local);
  const signIn = new SignIn(auth, tokens, CALLBACK);
  const begin = async () => {
    await signIn.lookUpCompany('acme.example');
    await signIn.continueWithCompany();
  };
  const company = async () => {
    await begin();
    await assert.rejects(signIn.complete(RETURN), flow.LinkPersonalNeeded);
  };
  const personal = async () => {
    await company();
    await signIn.linkPersonal(1);
    leg.receipt = 'personal-seal';
    await assert.rejects(signIn.complete(RETURN), flow.BindingConfirmNeeded);
  };
  const request = (confirm: boolean, skipPersonal = false) => ({
    transactionId: ids[0], companyReceipt: 'company-seal', personalReceipt: skipPersonal ? '' : 'personal-seal', confirm, skipPersonal,
  });
  return { signIn, tokens, auth, ids, leg, calls, sent, begin, company, personal, request };
}

const storedBinding = () => JSON.parse(sessionStorage.getItem(BINDING_KEY) ?? 'null');

test('each company lookup draws a fresh transaction and only Continue saves it in this tab', async () => {
  const { signIn, ids } = bindingFleet();
  await signIn.lookUpCompany('acme.example');
  await signIn.lookUpCompany('acme.example');
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(sessionStorage.length, 0);
  await signIn.continueWithCompany();
  assert.deepEqual(storedBinding(), { id: ids[1], stage: 'company' });
  assert.equal(sessionStorage.length, 1);
  assert.equal(local.length, 0);
});

test('the company callback keeps only its receipt and asks to link a personal account', async () => {
  const { signIn, ids, begin, tokens } = bindingFleet();
  await begin();
  await assert.rejects(signIn.complete(RETURN), (e) => e instanceof flow.LinkPersonalNeeded && e.view === companyView);
  assert.deepEqual(storedBinding(), { id: ids[0], companyReceipt: 'company-seal', stage: 'link' });
  assert.equal(sessionStorage.length, 1);
  assert.equal(local.length, 0);
  assert.equal(tokens.getRefreshToken(), null);
});

test('a callback with a missing or different transaction forgets the binding', async () => {
  const { signIn, begin, leg } = bindingFleet();
  for (const missing of [true, false]) {
    await begin();
    if (missing) sessionStorage.removeItem(BINDING_KEY);
    else leg.transactionId = 'z'.repeat(43);
    await assert.rejects(signIn.complete(RETURN), (e) => e instanceof flow.BindingFailed
      && e.message === "This sign-in is not this browser's, or it has expired. Sign in again.");
    assert.equal(sessionStorage.length, 0);
    assert.equal(local.length, 0);
  }
});

test('linkPersonal redirects with the binding leg and the company transaction', async () => {
  const { signIn, ids, company, calls, sent } = bindingFleet();
  await company();
  await signIn.linkPersonal(1);
  assert.deepEqual(calls, [[1, CALLBACK, { binding: true, transactionId: ids[0] }]]);
  assert.deepEqual(sent, [ACME_IDP, 'https://personal.example/login']);
  assert.equal(storedBinding().stage, 'personal');
});

test('the personal callback presents both receipts for a preview of both identities', async () => {
  const { signIn, company, leg, calls, ids, request } = bindingFleet();
  await company();
  await signIn.linkPersonal(1);
  leg.receipt = 'personal-seal';
  await assert.rejects(signIn.complete(RETURN), (e) => e instanceof flow.BindingConfirmNeeded && e.view === both);
  assert.deepEqual(calls.slice(1), [request(false)]);
  assert.deepEqual(storedBinding(), { id: ids[0], stage: 'confirm', companyReceipt: 'company-seal', personalReceipt: 'personal-seal' });
  assert.equal(sessionStorage.length, 1);
  assert.equal(local.length, 0);
});

test('confirmBinding starts the session in its first access token tenant', async () => {
  const { signIn, personal, tokens, calls, request } = bindingFleet();
  await personal();
  await signIn.confirmBinding();
  assert.deepEqual(calls.slice(1), [request(false), request(true)]);
  assert.equal(tokens.getRefreshToken(), session.refreshToken);
  assert.equal((await signIn.current())?.tenant, ALPHA);
  assert.equal(sessionStorage.length, 0);
});

test('skipBinding signs in with the company receipt alone', async () => {
  for (const afterPersonal of [false, true]) {
    const { signIn, company, personal, calls, request, tokens } = bindingFleet();
    if (afterPersonal) await personal();
    else await company();
    await signIn.skipBinding();
    assert.deepEqual(calls[calls.length - 1], request(true, true));
    assert.equal(tokens.getRefreshToken(), session.refreshToken);
    assert.equal(signIn.activeTenant(), ALPHA);
    assert.equal(sessionStorage.length, 0);
    await signIn.signOut();
  }
});

test('a refused binding clears the receipts and reports the reason', async () => {
  const { signIn, company, auth } = bindingFleet();
  await company();
  auth.mintBoundSignIn = async () => { throw Object.assign(new Error('binding already used'), { code: 9 }); };
  await assert.rejects(signIn.skipBinding(), (e) => e instanceof flow.BindingFailed && e.message.includes('binding already used'));
  assert.equal(sessionStorage.length, 0);
  assert.equal(local.length, 0);
});

test('confirmation without a session fails and forgets the binding', async () => {
  const { signIn, personal, auth } = bindingFleet();
  await personal();
  auth.mintBoundSignIn = async () => ({ view: both, session: null });
  await assert.rejects(signIn.confirmBinding(), flow.BindingFailed);
  assert.equal(sessionStorage.length, 0);
  assert.equal(local.length, 0);
});

test('a company lookup without binding support uses the original two arguments', async () => {
  const { signIn, auth } = bindingFleet();
  delete auth.mintBoundSignIn;
  const calls: unknown[] = [];
  auth.authorizeSignInDomain = async (...args) => { calls.push(args); return ACME_IDP; };
  await signIn.lookUpCompany('acme.example');
  await signIn.continueWithCompany();
  assert.deepEqual(calls, [['acme.example', CALLBACK]]);
  assert.equal(sessionStorage.length, 0);
});

test('signing out forgets the binding in this tab', async () => {
  const { signIn } = bindingFleet();
  sessionStorage.setItem(BINDING_KEY, JSON.stringify({ id: 'x'.repeat(43), stage: 'company' }));
  await signIn.signOut();
  assert.equal(sessionStorage.length, 0);
});

for (const canceled of [false, true]) {
  test(`a ${canceled ? 'canceled' : 'denied'} company callback clears the first leg and its URL`, async () => {
    const { signIn, begin, auth, tokens } = bindingFleet();
    const urls: unknown[] = [];
    history.replaceState = (_data, _unused, url) => { urls.push(url); };
    let calls = 0;
    auth.mintCallbackTokens = async () => {
      calls++;
      throw Object.assign(new Error('private detail'), { code: 7 });
    };
    await begin();
    await assert.rejects(signIn.complete(canceled ? '?error=access_denied&state=s' : RETURN),
      (e) => e instanceof flow.SignInRefused && !e.message.includes('private detail'));
    assert.equal(calls, canceled ? 0 : 1);
    assert.deepEqual(urls, ['/']);
    assert.equal(storedBinding(), null);
    assert.equal(tokens.getRefreshToken(), null);
  });
}

test('a denied personal link return keeps its company receipt', async () => {
  const { signIn, company, auth } = bindingFleet();
  await company();
  await signIn.linkPersonal(1);
  const previous = storedBinding();
  const denied = Object.assign(new Error('personal leg'), { code: 7 });
  auth.mintCallbackTokens = async () => { throw denied; };
  await assert.rejects(signIn.complete(RETURN), (e) => e === denied);
  assert.deepEqual(storedBinding(), previous);
});

test('an already bound company signs in directly and forgets the transaction', async () => {
  const { signIn, begin, auth, tokens } = bindingFleet();
  await begin();
  auth.mintCallbackTokens = async () => session;
  await signIn.complete(RETURN);
  assert.equal(tokens.getRefreshToken(), session.refreshToken);
  assert.equal(sessionStorage.length, 0);
});

const STALE = 'PERSONAL_LINK_REFUSAL_ANCHOR_PROOF_STALE';
const NO_PROOF = 'PERSONAL_LINK_REFUSAL_NO_PERSONAL_PROOF';
const REAUTH_KEY = 'tp-login-reauth';
const stale = { code: 7, message: `${STALE}: sign in again with your existing personal account` };

test('each personal link refusal has its own message, whatever follows the prefix', () => {
  assert.equal(new Set(flow.PERSONAL_LINK_REFUSALS).size, 12);
  for (const name of flow.PERSONAL_LINK_REFUSALS) {
    const message = `${name}: anything: another detail`;
    assert.equal(flow.personalLinkRefusal(message), name);
    for (const err of [new Error(message), { message }]) {
      const refusal = flow.refusalOf(err);
      assert.ok(refusal instanceof flow.SignInRefused);
      assert.equal(refusal.reason, name);
      assert.equal(refusal.message, flow.REFUSAL_MESSAGES[name]);
    }
  }
});

test('only an exact reason followed by colon and space is a personal link refusal', () => {
  for (const message of ['PERSONAL_LINK_REFUSAL_SOMETHING_NEW: x', 'PERSONAL_LINK_REFUSAL_UNSPECIFIED: x',
    'sign in again with your existing personal account', STALE, `${STALE}:x`, ` ${STALE}: x`,
    `${STALE.toLowerCase()}: x`, '']) {
    assert.equal(flow.personalLinkRefusal(message), null);
    const refusal = flow.refusalOf({ message });
    assert.equal(refusal.reason, null);
    assert.equal(refusal.message, flow.GENERIC_REFUSAL);
  }
});

/** A Google session adding Microsoft. Each provider returns to a new page in the same tab. */
function addingFleet(...answers: unknown[]) {
  const current = credentialOf(['google', PEOPLE]);
  const added = credentialOf(['microsoft', BETA, PEOPLE]);
  const fresh = credential(PEOPLE);
  const joined = credentialOf(['google', PEOPLE], ['google', PEOPLE]);
  const merged = credentialOf(['google', PEOPLE], ['microsoft', BETA, PEOPLE]);
  const calls: unknown[] = [];
  const sent: string[] = [];
  window.location.assign = (url) => { sent.push(String(url)); };
  const tokens = new FakeTokens(local);
  tokens.setRefreshToken(current);
  const merger: flow.AccountMerger = {
    async mergePeople(...args) {
      calls.push(args);
      if (answers.length) throw answers.shift();
      return merged;
    },
    async mergeCredentials(credentials) {
      calls.push(credentials);
      return joined;
    },
  };
  const page = (cred: string) => new SignIn({
    ...authReturning(cred, PEOPLE),
    async authorize(i) { return `https://idp${i}.example/login`; },
  }, tokens, CALLBACK, merger);
  const add = async () => {
    await page(current).startAdding(2, BETA);
    return page(added);
  };
  return { merger, page, add, calls, sent, tokens, current, added, fresh, joined, merged };
}

for (const reason of [STALE, NO_PROOF] as const) {
  test(`adding a sign-in after ${reason} joins the fresh proof and retries once`, async () => {
    const f = addingFleet({ ...stale, message: `${reason}: sign in again with your existing personal account` });
    const back = await f.add();
    await assert.rejects(back.complete(RETURN), (e) => e instanceof flow.ReauthNeeded
      && e.reason === reason && e.message === flow.REFUSAL_MESSAGES[reason]);
    assert.equal(back.canReauth(), true);
    assert.equal(back.reauthPending(), true);
    assert.deepEqual(JSON.parse(sessionStorage.getItem(REAUTH_KEY) ?? 'null'), { added: f.added, confirm: false });
    assert.equal(sessionStorage.getItem('tp-login-step-up'), BETA);
    assert.equal(local.length, 1);
    assert.equal(f.tokens.getRefreshToken(), f.current);
    await back.reauthenticate(0);
    assert.deepEqual(f.sent, ['https://idp2.example/login', 'https://idp0.example/login']);
    assert.equal(sessionStorage.getItem('tp-login-adding'), null);
    const retry = f.page(f.fresh);
    await retry.complete(RETURN);
    assert.deepEqual(f.calls, [[f.current, f.added, false], [f.current, f.fresh], [f.joined, f.added, false]]);
    assert.equal(f.tokens.getRefreshToken(), f.merged);
    assert.equal(retry.activeTenant(), BETA);
    assert.equal(sessionStorage.length, 0);
  });
}

test('a second stale proof ends the retry and keeps the joined session', async () => {
  const f = addingFleet(stale, stale);
  const back = await f.add();
  await assert.rejects(back.complete(RETURN), flow.ReauthNeeded);
  await back.reauthenticate(0);
  await assert.rejects(f.page(f.fresh).complete(RETURN), (e) => e instanceof flow.SignInRefused
    && e.reason === STALE && e.message === flow.REFUSAL_MESSAGES[STALE]);
  assert.equal(f.tokens.getRefreshToken(), f.joined);
  assert.equal(sessionStorage.length, 0);
});

test('signing in again with another account keeps the original session and drops the merge', async () => {
  const f = addingFleet(stale);
  f.merger.mergeCredentials = async () => { throw { code: 7, message: 'different people' }; };
  const back = await f.add();
  await assert.rejects(back.complete(RETURN), flow.ReauthNeeded);
  await back.reauthenticate(0);
  await assert.rejects(f.page(f.fresh).complete(RETURN), (e) => e instanceof flow.SignInRefused
    && e.reason === null && e.message === flow.REAUTH_OTHER_ACCOUNT);
  assert.deepEqual(f.calls, [[f.current, f.added, false]]);
  assert.equal(f.tokens.getRefreshToken(), f.current);
  assert.equal(sessionStorage.length, 0);
});

test('a stale proof at confirmation retries the confirmed merge', async () => {
  const warning = new ConfirmNeeded('Merging moves that account into this one.');
  const f = addingFleet(warning, stale);
  const back = await f.add();
  await assert.rejects(back.complete(RETURN), (e) => e === warning);
  await assert.rejects(back.confirmAdding(), (e) => e instanceof flow.ReauthNeeded && e.reason === STALE);
  assert.deepEqual(JSON.parse(sessionStorage.getItem(REAUTH_KEY) ?? 'null'), { added: f.added, confirm: true });
  await back.reauthenticate(0);
  await f.page(f.fresh).complete(RETURN);
  assert.deepEqual(f.calls, [[f.current, f.added, false], [f.current, f.added, true],
    [f.current, f.fresh], [f.joined, f.added, true]]);
  assert.equal(f.tokens.getRefreshToken(), f.merged);
  assert.equal(sessionStorage.length, 0);
});

test('a warning on the retry keeps the sign-in for confirmation without another re-auth', async () => {
  const warning = new ConfirmNeeded('Merging moves that account into this one.');
  const f = addingFleet(stale, warning, stale);
  const back = await f.add();
  await assert.rejects(back.complete(RETURN), flow.ReauthNeeded);
  await back.reauthenticate(0);
  const retry = f.page(f.fresh);
  await assert.rejects(retry.complete(RETURN), (e) => e === warning);
  await assert.rejects(retry.confirmAdding(), (e) => e instanceof flow.SignInRefused && e.reason === STALE);
  assert.deepEqual(f.calls[f.calls.length - 1], [f.joined, f.added, true]);
  assert.equal(sessionStorage.length, 0);
});

test('a binding receipt on the re-auth return cannot start a binding or replace the session', async () => {
  const f = addingFleet(stale);
  const back = await f.add();
  await assert.rejects(back.complete(RETURN), flow.ReauthNeeded);
  await back.reauthenticate(0);
  const auth: LoginAuth = {
    ...authReturning(f.fresh, PEOPLE),
    async mintCallbackTokens() {
      assert.equal(sessionStorage.getItem(REAUTH_KEY), null, 'the return is consumed before the mint');
      return { bindingPending: true, transactionId: 'company', receipt: 'sealed' };
    },
  };
  const retry = new SignIn(auth, f.tokens, CALLBACK, f.merger);
  await assert.rejects(retry.complete(RETURN), (e) => e instanceof flow.SignInRefused
    && e.reason === null && e.message === flow.GENERIC_REFUSAL);
  assert.equal(f.tokens.getRefreshToken(), f.current);
  assert.equal(sessionStorage.length, 0);
});

test('a company-born account, an unsupported re-auth and an unknown refusal end the merge', async () => {
  const company = 'PERSONAL_LINK_REFUSAL_COMPANY_BORN_PERSON';
  for (const [err, reason] of [[{ code: 9, message: `${company}: x` }, company], [stale, STALE],
    [{ code: 7, message: 'sign in again with your existing personal account' }, null]] as const) {
    const f = addingFleet(err);
    if (reason === STALE) delete f.merger.mergeCredentials;
    const back = await f.add();
    assert.equal(back.canReauth(), reason !== STALE);
    await assert.rejects(back.complete(RETURN), (e) => e instanceof flow.SignInRefused
      && e.reason === reason && e.message === (reason ? flow.REFUSAL_MESSAGES[reason] : flow.GENERIC_REFUSAL));
    assert.equal(sessionStorage.length, 0);
    await assert.rejects(back.confirmAdding(), /Nothing is waiting to be added/);
  }
});

test('a merge error without a reason or status is rethrown unchanged', async () => {
  const network = new Error('network down');
  const back = await addingFleet(network).add();
  await assert.rejects(back.complete(RETURN), (e) => e === network);
});

test('cancelling or signing out drops the sign-in waiting for re-auth and its tenant', async () => {
  for (const action of ['cancelReauth', 'cancelAdding', 'signOut'] as const) {
    const back = await addingFleet(stale).add();
    await assert.rejects(back.complete(RETURN), flow.ReauthNeeded);
    await back[action]();
    assert.equal(back.reauthPending(), false);
    assert.equal(sessionStorage.length, 0);
    await assert.rejects(back.reauthenticate(0), /Nothing is waiting to be added/);
  }
});

test('a re-auth redirect answered after Cancel leaves the person on the page', async () => {
  const f = addingFleet(stale);
  const back = await f.add();
  await assert.rejects(back.complete(RETURN), flow.ReauthNeeded);
  let answer!: (url: string) => void;
  const auth: LoginAuth = {
    ...authReturning(f.fresh, PEOPLE),
    authorize: () => new Promise((resolve) => { answer = resolve; }),
  };
  const signIn = new SignIn(auth, f.tokens, CALLBACK, f.merger);
  const starting = signIn.reauthenticate(0);
  signIn.cancelReauth();
  answer('https://idp0.example/login');
  await starting;
  assert.deepEqual(f.sent, ['https://idp2.example/login']);
  assert.equal(sessionStorage.length, 0);
});
