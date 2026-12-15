// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0

// The sign-in flow of a tacplus fleet, independent of any one generated
// model. A consumer (the gateway's console, a company's web app) generates its
// own W2S clients for oauth.Auth and gateway.Mint and hands them here through
// the two small interfaces below, so this library never imports a generated
// package and every app's model stays its own.
//
// The flow is oauth's: list providers → authorize with the page as the
// callback → the provider sends the browser back with code+state → exchange
// them for tokens → the refresh token is the session; per-service tokens are
// minted from it on demand.
//
// The session token is the kernel's session credential: a set of proofs, one
// per sign-in. Adding a sign-in runs the same provider flow again and then asks
// kernel to make the two credentials one person (UserMint.MergePeople).
// When kernel refuses to add a sign-in, the status message starts with a stable
// PersonalLinkRefusal reason that the page maps to its words in one table.
// If proof of the person's existing personal account is missing or older than
// 600 s (kernel#26 K3), the page asks them to sign in with it again and retries once.
// Signing out of one provider drops that provider's proofs and keeps the rest
// (UserMint.RevokeCredentialProof); dropping the last is signing out of all.
//
// Each proof vouches for the tenants its login was routed to (an org login
// [org, people], a personal one [people]). An access token is minted for one
// of them (Mint.MintToken with tenant_namespace); the page keeps that tenant
// across refreshes and reloads, starting from the first access token's (the
// org's when the login routed to one), and lets the person switch. A tenant no
// live proof vouches for is refused PERMISSION_DENIED: the step-up, signing in
// with that tenant's identity provider.
//
// Signed out, the page offers Apple, Google and Microsoft (the fleet's own
// providers of each kind ListProviders has) and Custom: the person types
// their company's domain, oauth looks it up in its records only
// (AuthorizeSignInDomain), and a registered one's IdP host is shown before the
// browser is sent there; an unregistered one says so and lets them try
// another. The page never asks for an email. On a private device the person
// can remember one domain. Its button looks it up again on every use.
//
// On a first company sign-in oauth may return a sealed receipt. The person
// can skip linking, or sign in at a personal provider and see both identities
// before confirming. Only the final mint starts the session.
//
// The account is the person's, not the session's (an AccountManager over
// kernel.UserMint, each call presenting the session credential): the sign-ins
// linked to them and their tenant memberships (GetLinkedAccounts), removing a
// sign-in the session does not hold (DeleteIdentityLink), signing out of every
// session (RevokeSessions) and deleting the account, warned first
// (DeleteAccount).

export interface Provider {
  name: string;
  providerIndex: number;
}

/** The oauth.Auth calls sign-in needs, as plain values. */
export interface LoginAuth {
  listProviders(): Promise<Provider[]>;
  /** Starts the provider's flow; returns the URL to send the browser to. */
  authorize(providerIndex: number, callbackUrl: string, leg?: { binding: true; transactionId: string }): Promise<string>;
  /** Exchanges the provider's return for tokens or a receipt for the binding step. */
  mintCallbackTokens(code: string, state: string): Promise<CallbackTokens | BindingLeg>;
  revokeSession(postLogoutRedirectUrl: string): Promise<void>;
  /** The Custom choice (oauth.Auth.AuthorizeSignInDomain): the company IdP's
   * URL to send the browser to when the domain is registered, null when it is
   * not. Without it the page offers no Custom choice. */
  authorizeSignInDomain?(domain: string, callbackUrl: string, transactionId?: string): Promise<string | null>;
  /** With no confirmation, names the identities. With it, finishes the sign-in. */
  mintBoundSignIn?(req: {
    transactionId: string; companyReceipt: string; personalReceipt: string; confirm: boolean; skipPersonal: boolean;
  }): Promise<{ view: BindingView; session: CallbackTokens | null }>;
}

export interface BindingView {
  tenant: string;
  companyEmail: string;
  personalIdpId: string;
  personalEmail: string;
  personalHasAccount: boolean;
}

export interface BindingLeg {
  bindingPending: true;
  receipt: string;
  transactionId: string;
  view?: BindingView;
}

/** What a provider's return mints (oauth.CallbackResponse). */
export interface CallbackTokens {
  bindingPending?: false;
  /** The session credential. */
  refreshToken: string;
  /** The first access token, in the tenant the login was routed to. */
  accessToken: string;
}

/** The session: the refresh token's home and the mint of tokens from it. The
 * generated w2sm MintTokenProvider satisfies it. */
export interface SessionTokens {
  getRefreshToken(): string | null;
  setRefreshToken(token: string): void;
  clear(): void;
  /** The tenant the refresh -> access mint asks for (tenant_namespace); null for none. */
  setTenantNamespace(ns: string | null): void;
  /** A token for `service` ('' for the access token), minted from the session.
   * The generated TokenProvider's shape: a value or a promise of one. */
  provider(service?: string): string | undefined | Promise<string | undefined>;
}

/** Joins the session's credential with a fresh sign-in's (kernel.UserMint.MergePeople).
 * Returns the joined credential; throws ConfirmNeeded when kernel's warning path
 * applies (the fresh sign-in already belongs to an existing account). */
export interface AccountMerger {
  mergePeople(current: string, added: string, confirm: boolean): Promise<string>;
  /** kernel.UserMint.MergeCredentials joins credentials of the same person and refuses any others. */
  mergeCredentials?(credentials: string[]): Promise<string>;
}

/** What is left of a session after signing out of one provider. */
export interface RemainingSession {
  /** The re-signed session credential, without that provider's proofs. */
  credential: string;
  /** An access token from the remaining proofs: in the bearer's tenant if one
   * still vouches it, else people's. */
  accessToken: string;
}

/** Signs the session out of one provider (kernel.UserMint.RevokeCredentialProof). */
export interface ProofRevoker {
  /** Drops every proof of `idpId` from `credential`; null when none is left
   * (the session is over). */
  revokeProof(credential: string, idpId: string): Promise<RemainingSession | null>;
}

/** A sign-in linked to the person (kernel's IdentityLink). */
export interface LinkedSignIn {
  idpId: string;
  /** The provider's own subject for the person. */
  subject: string;
  /** When it was linked, in ms since the epoch. */
  addedAtMs: number;
}

/** A tenant the person is a member of (kernel's PersonMembership). */
export interface Membership {
  /** The tenant's namespace, /tenants/<name>. */
  tenant: string;
  joinedAtMs: number;
  /** 0 while the membership is live. */
  revokedAtMs: number;
}

export interface LinkedAccounts {
  signIns: LinkedSignIn[];
  memberships: Membership[];
}

/** A linked sign-in, and whether the session's credential holds it (kernel
 * refuses removing one it does). */
export interface AccountSignIn extends LinkedSignIn {
  inSession: boolean;
}

/** The person's account (kernel.UserMint). Each write presents the session
 * credential, as kernel asks. */
export interface AccountManager {
  /** GetLinkedAccounts: the bearer's own sign-ins and memberships. */
  linkedAccounts(): Promise<LinkedAccounts>;
  /** DeleteIdentityLink: removes a sign-in the credential does not hold. */
  deleteIdentityLink(credential: string, idpId: string, subject: string): Promise<void>;
  /** RevokeSessions: every credential of the person, this one included, mints nothing more. */
  revokeSessions(credential: string): Promise<void>;
  /** DeleteAccount: without `confirm` kernel only warns, which is ConfirmNeeded
   * with kernel's message; with it the account is gone. */
  deleteAccount(credential: string, confirm: boolean): Promise<void>;
}

/** Kernel's warning path: the added sign-in belongs to an account with its own
 * history, or deleting the account, which says what would be lost. */
export class ConfirmNeeded extends Error {}

/** The kernel.proto PersonalLinkRefusal names this page recognizes. */
export const PERSONAL_LINK_REFUSALS = [
  'PERSONAL_LINK_REFUSAL_COMPANY_BORN_PERSON',
  'PERSONAL_LINK_REFUSAL_NO_PERSONAL_PROOF',
  'PERSONAL_LINK_REFUSAL_ANCHOR_PROOF_STALE',
  'PERSONAL_LINK_REFUSAL_COMPANY_LEG',
  'PERSONAL_LINK_REFUSAL_NOT_PERSONAL_ACCOUNT',
  'PERSONAL_LINK_REFUSAL_NO_OPEN_LINK',
  'PERSONAL_LINK_REFUSAL_LEG_ALREADY_RECORDED',
  'PERSONAL_LINK_REFUSAL_LEG_NOT_FRESH',
  'PERSONAL_LINK_REFUSAL_NO_LEG_YET',
  'PERSONAL_LINK_REFUSAL_LINKED_TO_ANOTHER_PERSON',
  'PERSONAL_LINK_REFUSAL_ALREADY_LINKED',
  'PERSONAL_LINK_REFUSAL_TRANSACTION_IN_USE',
] as const;
export type PersonalLinkRefusal = (typeof PERSONAL_LINK_REFUSALS)[number];

/** Kernel starts a refusal with the enum name and ": ". Only that name is stable. */
export function personalLinkRefusal(message: string): PersonalLinkRefusal | null {
  const end = message.indexOf(': ');
  if (end < 0) return null;
  const prefix = message.slice(0, end);
  return PERSONAL_LINK_REFUSALS.find((name) => name === prefix) ?? null;
}

/** The one place a reason becomes the words the person reads. An unknown reason uses GENERIC_REFUSAL. */
export const REFUSAL_MESSAGES: Record<PersonalLinkRefusal, string> = {
  PERSONAL_LINK_REFUSAL_COMPANY_BORN_PERSON: "Your account was started with a company sign-in and has no personal account yet, so another sign-in can't be added to it here.",
  PERSONAL_LINK_REFUSAL_NO_PERSONAL_PROOF: 'To add a sign-in, first sign in with the personal account you already use here (Apple, Google or Microsoft).',
  PERSONAL_LINK_REFUSAL_ANCHOR_PROOF_STALE: 'To add a sign-in, first sign in again with the personal account you already use here. It has been more than 10 minutes.',
  PERSONAL_LINK_REFUSAL_COMPANY_LEG: 'That sign-in went through a company. Choose a personal account (Apple, Google or Microsoft).',
  PERSONAL_LINK_REFUSAL_NOT_PERSONAL_ACCOUNT: "That account is managed by a company, so it can't be added as a personal account. Choose a personal account.",
  PERSONAL_LINK_REFUSAL_NO_OPEN_LINK: 'This step has expired or was already used. Start again.',
  PERSONAL_LINK_REFUSAL_LEG_ALREADY_RECORDED: 'This step already has its new sign-in. Start again to add a different one.',
  PERSONAL_LINK_REFUSAL_LEG_NOT_FRESH: 'That sign-in was not fresh. Start again and sign in when asked.',
  PERSONAL_LINK_REFUSAL_NO_LEG_YET: 'Sign in with the account to add before confirming.',
  PERSONAL_LINK_REFUSAL_LINKED_TO_ANOTHER_PERSON: "That account already belongs to another person here, so it can't be added to yours.",
  PERSONAL_LINK_REFUSAL_ALREADY_LINKED: 'That account is already one of your sign-ins.',
  PERSONAL_LINK_REFUSAL_TRANSACTION_IN_USE: 'Another sign-in step is in progress in this browser. Start again.',
};
/** What the page says when it cannot identify the reason kernel refused a sign-in. */
export const GENERIC_REFUSAL = "The sign-in was refused for a reason this page doesn't know. Start again, and if it keeps happening, contact your administrator.";
/** What the page says when the sign-in used for reauthentication belongs to another account. */
export const REAUTH_OTHER_ACCOUNT = "That isn't an account already linked to you. Sign in with the personal account you already use here, then try again.";

/** A refused sign-in, with its reason when known and a message for the person. */
export class SignInRefused extends Error {
  readonly reason: PersonalLinkRefusal | null;
  constructor(reason: PersonalLinkRefusal | null, message = reason ? REFUSAL_MESSAGES[reason] : GENERIC_REFUSAL) {
    super(message);
    this.reason = reason;
  }
}

/** Reads the refusal reason from an error's message and looks up the words to show. */
export function refusalOf(err: unknown): SignInRefused {
  const message = (err as { message?: unknown } | null)?.message;
  return new SignInRefused(typeof message === 'string' ? personalLinkRefusal(message) : null);
}

function hasGrpcCode(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' && Number.isInteger(code) && code >= 1 && code <= 16;
}

/** Adding a sign-in needs fresh proof of the person's existing personal account. */
export class ReauthNeeded extends Error {
  readonly reason: 'PERSONAL_LINK_REFUSAL_NO_PERSONAL_PROOF' | 'PERSONAL_LINK_REFUSAL_ANCHOR_PROOF_STALE';
  constructor(reason: ReauthNeeded['reason']) {
    super(REFUSAL_MESSAGES[reason]);
    this.reason = reason;
  }
}

/** Kernel refused a tenant no live proof vouches for: sign in with that tenant's
 * identity provider (startAdding with the tenant) and the switch completes. */
export class StepUpNeeded extends Error {
  readonly tenant: string;
  constructor(tenant: string, message: string) {
    super(message);
    this.tenant = tenant;
  }
}

export class LinkPersonalNeeded extends Error {
  readonly view?: BindingView;
  constructor(view?: BindingView) {
    super('Link your personal account');
    this.view = view;
  }
}

export class BindingConfirmNeeded extends Error {
  readonly view: BindingView;
  constructor(view: BindingView) {
    super('Confirm your sign-in');
    this.view = view;
  }
}

export class BindingFailed extends Error {}

/** A domain the page refuses before asking anyone: not a domain name. */
export class InvalidDomain extends Error {}

/** oauth has no company registered for the domain: the person may try another. */
export class CompanyNotRegistered extends Error {
  readonly domain: string;
  constructor(domain: string) {
    super(`${domain}: your company isn't registered. Check the domain, or try another.`);
    this.domain = domain;
  }
}

/** A registered company's sign-in, waiting for the person to continue to it. */
export interface CompanySignIn {
  /** The domain as looked up. */
  domain: string;
  /** The IdP's host, from the redirect URL's authority: shown before redirecting. */
  host: string;
  redirectUrl: string;
}

/** The domain a person typed, as the lookup takes it: trimmed, lower case,
 * without a trailing dot, an internationalized name in its ASCII (punycode)
 * form. Throws InvalidDomain for anything that is not a domain name with at
 * least two labels: an email address, a URL, an IP address, an empty field. */
export function normalizeDomain(input: string): string {
  const typed = input.trim().toLowerCase().replace(/\.$/, '');
  if (typed === '') throw new InvalidDomain('Enter your company\'s domain, like example.com.');
  if (typed.includes('@')) throw new InvalidDomain('Enter only your company\'s domain, like example.com, not an email address.');
  let domain = '';
  // A scheme, port, path, query or space is more than a domain; what is left the
  // URL parser turns into its ASCII form, refusing what no host can be.
  if (!/[\s/\\:?#%]/.test(typed)) {
    try {
      domain = new URL(`https://${typed}/`).hostname;
    } catch {
      domain = '';
    }
  }
  const labels = domain.split('.');
  const ok = domain.length > 0 && domain.length <= 253 && labels.length >= 2
    && labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))
    && !/^[0-9]+$/.test(labels[labels.length - 1]);
  if (!ok) throw new InvalidDomain(`${input.trim()} is not a domain. Enter your company's domain, like example.com.`);
  return domain;
}

/** The provider kinds the signed-out page offers beside Custom. */
export const START_KINDS = ['apple', 'google', 'microsoft'] as const;
export type StartKind = (typeof START_KINDS)[number];

/** A provider's kind by its configured name ("Google", "Sign in with Apple"),
 * as providerIcon matches its mark; null for any other provider. */
export function providerKind(name: string): StartKind | null {
  const n = name.toLowerCase();
  return START_KINDS.find((k) => n.includes(k)) ?? null;
}

/** The providers the signed-out page offers: of `providers` (ListProviders',
 * in its order, the fleet's own first), the first of each kind Apple, Google
 * and Microsoft, in ListProviders' order. A kind the fleet does not have is
 * left out; any other provider is not offered there. */
export function startProviders(providers: Provider[]): Provider[] {
  const seen = new Set<StartKind>();
  return providers.filter((p) => {
    const kind = providerKind(p.name);
    if (!kind || seen.has(kind)) return false;
    seen.add(kind);
    return true;
  });
}

/** One sign-in the session holds, as the credential's proofs record it. */
export interface SignedInWith {
  idpId: string;
  /** The provider's subject (the proof's `sub`). */
  subject?: string;
  email?: string;
}

/** A JWT's claims: its base64url payload, decoded as the UTF-8 JSON it is.
 * Throws for a token with no payload, or one that is not UTF-8 or not JSON. */
function claimsOf(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length < 2) throw new Error('not a JWT');
  const bytes = Uint8Array.from(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  // fatal: bytes that are not UTF-8 throw; ignoreBOM: a byte order mark is kept, and JSON.parse refuses it.
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) as Record<string, unknown>;
}

/** The proofs a session credential carries; empty for any other token. */
function proofsOf(credential: string | null): Array<Record<string, unknown>> {
  if (!credential) return [];
  try {
    const claims = claimsOf(credential);
    return Array.isArray(claims.proofs) ? (claims.proofs as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

/** The sign-ins a session credential holds; empty for any other token. */
export function signedInWith(credential: string | null): SignedInWith[] {
  return proofsOf(credential).map((p) => {
    const c = (p.claims ?? {}) as Record<string, unknown>;
    return {
      idpId: String(p.idp_id ?? ''),
      subject: typeof p.sub === 'string' ? p.sub : undefined,
      email: typeof c.email === 'string' ? c.email : undefined,
    };
  });
}

/** A provider the fleet offers, and the idp_id of the session's sign-in with it
 * when the session holds one. */
export interface ProviderState {
  provider: Provider;
  held?: string;
}

/** Which of `providers` the sign-ins hold. A provider's configured name is
 * matched to a sign-in's idp_id (kernel's fixed people providers: google,
 * apple, microsoft) by name, as providerIcon matches its mark. */
export function providerStates(providers: Provider[], signins: SignedInWith[]): ProviderState[] {
  return providers.map((provider) => {
    const name = provider.name.toLowerCase();
    const held = signins.find((s) => s.idpId !== '' && name.includes(s.idpId.toLowerCase()));
    return held ? { provider, held: held.idpId } : { provider };
  });
}

/** The tenants a session credential's proofs vouch for, each once, in proof order. */
export function vouchedTenants(credential: string | null): string[] {
  const tenants = proofsOf(credential).flatMap((p) =>
    Array.isArray(p.tenants) ? p.tenants.filter((t): t is string => typeof t === 'string') : []);
  return [...new Set(tenants)];
}

// sessionStorage keeps the id, stage and sealed receipts across redirects in
// this tab and dies with it. A cookie would ride every gateway request.
const BINDING_KEY = 'tp-login-binding';
type BindingStage = 'company' | 'link' | 'personal' | 'confirm';
interface BindingTransaction {
  id: string;
  stage: BindingStage;
  companyReceipt?: string;
  personalReceipt?: string;
}

function validReceipt(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096;
}

function newTransactionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const ADDING_KEY = 'tp-login-adding';
const REAUTH_KEY = 'tp-login-reauth';
interface PendingReauth {
  added: string;
  confirm: boolean;
  stage?: 'reauth';
}
/** The tenant an adding sign-in is the step-up for. */
const STEP_UP_KEY = 'tp-login-step-up';
/** The tenant the session's access tokens are minted for; kept across reloads. */
const TENANT_KEY = 'tp-login-tenant';
/** The company domain the person chose to remember on this device: the domain
 * only, never its IdP's URL or host, which every use looks up again. */
const COMPANY_KEY = 'tp-login-company';
/** The gRPC status carried by W2SError.code for a denied sign-in or tenant mint. */
const PERMISSION_DENIED = 7;

/** Who is signed in, as the access token says. */
export interface Identity {
  subject: string;
  email?: string;
  tenant: string;
}

/** Reads an Identity from an access token's base64url payload. No signature
 * check: the token came from the fleet's own mint over TLS, and nothing here
 * grants on it; the fleet checks it on every call. */
export function identityFromToken(token: string): Identity {
  const claims = claimsOf(token);
  const str = (k: string) => (typeof claims[k] === 'string' ? (claims[k] as string) : undefined);
  return { subject: str('sub') ?? '', email: str('email'), tenant: str('namespace') ?? '' };
}

/** True when the page was loaded as the provider's redirect back to it. */
export function isCallback(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.has('error') || (params.has('code') && params.has('state'));
}

export class SignIn {
  private readonly auth: LoginAuth;
  private readonly tokens: SessionTokens;
  /** This page's URL, which the provider returns to; must be one the fleet's
   * oauth config allows (allowed_redirect_uri_prefixes). */
  private readonly callbackUrl: string;
  /** Present when the app lets a person add sign-ins to their session. */
  private readonly merger?: AccountMerger;
  /** Present when the app lets a person sign out of one provider. */
  private readonly revoker?: ProofRevoker;
  /** Present when the app lets a person manage their account. */
  private readonly account?: AccountManager;

  constructor(
    auth: LoginAuth,
    tokens: SessionTokens,
    callbackUrl: string,
    merger?: AccountMerger,
    revoker?: ProofRevoker,
    account?: AccountManager,
  ) {
    this.auth = auth;
    this.tokens = tokens;
    this.callbackUrl = callbackUrl;
    this.merger = merger;
    this.revoker = revoker;
    this.account = account;
  }

  /** A fresh sign-in waiting for the person to confirm the merge. */
  private pendingAdded: { added: string; retried: boolean } | null = null;

  /** Whether this app can add a sign-in to the session. */
  canAdd(): boolean {
    return this.merger !== undefined;
  }

  /** Whether this app can join a fresh proof to the session for a waiting merge. */
  canReauth(): boolean {
    return this.merger?.mergeCredentials !== undefined;
  }

  /** The sign-ins the current session holds. */
  signedInWith(): SignedInWith[] {
    return signedInWith(this.tokens.getRefreshToken());
  }

  /** Whether this app can sign the session out of one provider. */
  canSignOutOfOne(): boolean {
    return this.revoker !== undefined;
  }

  /** The fleet's providers, each with the session's sign-in with it, if any. */
  async providerStates(): Promise<ProviderState[]> {
    return providerStates(await this.providers(), this.signedInWith());
  }

  /** The tenants the current session vouches for. */
  tenants(): string[] {
    return vouchedTenants(this.tokens.getRefreshToken());
  }

  /** The tenant the session's access tokens are minted for; null before any sign-in. */
  activeTenant(): string | null {
    return localStorage.getItem(TENANT_KEY);
  }

  private setActiveTenant(tenant: string): void {
    localStorage.setItem(TENANT_KEY, tenant);
    this.mintFor(tenant);
  }

  /** Has the session's mint name `tenant`. Only a session credential is
   * exchanged per tenant: kernel refuses a legacy refresh token (a tenant IdP's
   * login) that names one, and mints it for its own tenant without. */
  private mintFor(tenant: string | null): void {
    this.tokens.setTenantNamespace(proofsOf(this.tokens.getRefreshToken()).length > 0 ? tenant : null);
  }

  /** Mints an access token for `tenant` and makes it the active one. Throws
   * StepUpNeeded, leaving the active tenant as it was, when kernel refuses it. */
  async switchTenant(tenant: string): Promise<Identity> {
    this.mintFor(tenant);
    let token: string | undefined;
    try {
      token = await Promise.resolve(this.tokens.provider(''));
    } catch (err) {
      this.mintFor(this.activeTenant());
      if ((err as { code?: unknown }).code === PERMISSION_DENIED) {
        throw new StepUpNeeded(tenant, `This session has no sign-in for ${tenant}. Sign in with that tenant's identity provider.`);
      }
      throw err;
    }
    if (!token) {
      this.mintFor(this.activeTenant());
      throw new Error(`No access token for ${tenant}.`);
    }
    this.setActiveTenant(tenant);
    return identityFromToken(token);
  }

  /** Sends the browser to a provider to ADD a sign-in to this session; with
   * `forTenant`, the sign-in is the step-up for it and the switch completes on return. */
  async startAdding(providerIndex: number, forTenant?: string): Promise<void> {
    sessionStorage.setItem(ADDING_KEY, '1');
    if (forTenant) sessionStorage.setItem(STEP_UP_KEY, forTenant);
    else sessionStorage.removeItem(STEP_UP_KEY);
    await this.start(providerIndex);
  }

  /** Completes a merge the person confirmed after ConfirmNeeded. */
  async confirmAdding(): Promise<void> {
    const current = this.tokens.getRefreshToken();
    const pending = this.pendingAdded;
    this.pendingAdded = null;
    if (!current || !pending?.added) throw new Error('Nothing is waiting to be added.');
    await this.mergeAdding(current, pending.added, true, pending.retried);
  }

  /** Drops a fresh sign-in the person chose not to merge. */
  cancelAdding(): void {
    this.pendingAdded = null;
    this.cancelReauth();
  }

  /** Drops the merge waiting for reauthentication and any tenant switch it would complete. */
  cancelReauth(): void {
    sessionStorage.removeItem(REAUTH_KEY);
    sessionStorage.removeItem(STEP_UP_KEY);
  }

  /** Whether this tab has a merge waiting for the person to sign in again. */
  reauthPending(): boolean {
    return sessionStorage.getItem(REAUTH_KEY) !== null;
  }

  private waitingReauth(): PendingReauth | null {
    const stored = sessionStorage.getItem(REAUTH_KEY);
    if (stored === null) return null;
    try {
      const t: PendingReauth = JSON.parse(stored);
      if (typeof t.added === 'string' && t.added && typeof t.confirm === 'boolean'
        && (t.stage === undefined || t.stage === 'reauth')) return t;
    } catch {
      // An unreadable credential cannot be added.
    }
    this.cancelReauth();
    throw new SignInRefused(null);
  }

  /** Starts an ordinary provider sign-in. On return, MergeCredentials joins it to the session and the waiting merge is retried once. */
  async reauthenticate(providerIndex: number): Promise<void> {
    const waiting = this.waitingReauth();
    if (!waiting) throw new Error('Nothing is waiting to be added.');
    sessionStorage.setItem(REAUTH_KEY, JSON.stringify({ ...waiting, stage: 'reauth' }));
    await this.start(providerIndex);
  }

  private async mergeAdding(current: string, added: string, confirm: boolean, retried: boolean): Promise<void> {
    if (!this.merger) throw new Error('Nothing is waiting to be added.');
    let merged: string;
    try {
      merged = await this.merger.mergePeople(current, added, confirm);
    } catch (err) {
      if (err instanceof ConfirmNeeded) {
        if (!confirm || retried) this.pendingAdded = { added, retried };
        throw err;
      }
      const refusal = refusalOf(err);
      const reason = refusal.reason;
      if (!retried && this.canReauth() && (reason === 'PERSONAL_LINK_REFUSAL_NO_PERSONAL_PROOF'
        || reason === 'PERSONAL_LINK_REFUSAL_ANCHOR_PROOF_STALE')) {
        sessionStorage.setItem(REAUTH_KEY, JSON.stringify({ added, confirm }));
        throw new ReauthNeeded(reason);
      }
      this.cancelAdding();
      if (reason || hasGrpcCode(err)) throw refusal;
      throw err;
    }
    this.tokens.setRefreshToken(merged);
    await this.finishStepUp();
  }

  /** Completes the switch an added sign-in was the step-up for. */
  private async finishStepUp(): Promise<void> {
    const tenant = sessionStorage.getItem(STEP_UP_KEY);
    sessionStorage.removeItem(STEP_UP_KEY);
    if (tenant) await this.switchTenant(tenant);
  }

  providers(): Promise<Provider[]> {
    return this.auth.listProviders();
  }

  /** The providers the signed-out page offers beside Custom: Apple, Google and
   * Microsoft, those the fleet has. */
  async startProviders(): Promise<Provider[]> {
    return startProviders(await this.providers());
  }

  /** Sends the browser to the provider. Does not return on success. */
  async start(providerIndex: number): Promise<void> {
    const waiting = sessionStorage.getItem(REAUTH_KEY);
    const url = await this.auth.authorize(providerIndex, this.callbackUrl);
    // Cancel may have discarded the waiting sign-in while oauth was answering.
    if (!waiting || waiting === sessionStorage.getItem(REAUTH_KEY)) window.location.assign(url);
  }

  /** The registered company the person looked up last, until they continue to
   * it or look up another. */
  private company: (CompanySignIn & { transactionId?: string }) | null = null;
  private companyLookup = 0;

  /** Whether this app offers the Custom choice (a company's own IdP by domain). */
  canUseCompany(): boolean {
    return this.auth.authorizeSignInDomain !== undefined;
  }

  /** The domain remembered on this device, if it is still a valid domain. */
  rememberedCompany(): string | null {
    const stored = localStorage.getItem(COMPANY_KEY);
    if (stored === null) return null;
    try {
      return normalizeDomain(stored);
    } catch {
      this.forgetCompany();
      return null;
    }
  }

  /** Forgets the remembered company on this device. */
  forgetCompany(): void {
    localStorage.removeItem(COMPANY_KEY);
  }

  /** A remembered domain gets the same lookup and host confirmation as a typed one. */
  async useRememberedCompany(): Promise<CompanySignIn> {
    const domain = this.rememberedCompany();
    if (!domain) throw new Error('No company is remembered on this device.');
    return this.lookUpCompany(domain);
  }

  /** Custom's lookup: the domain the person typed, checked here first (an
   * InvalidDomain makes no call), then looked up by oauth. A registered one is
   * returned, its IdP host to show, and kept for continueWithCompany; an
   * unregistered one throws CompanyNotRegistered. Never redirects. */
  async lookUpCompany(input: string): Promise<CompanySignIn> {
    this.cancelCompany();
    const lookup = this.companyLookup;
    if (!this.auth.authorizeSignInDomain) throw new Error('This app does not offer sign-in with a company domain.');
    const domain = normalizeDomain(input);
    const transactionId = this.auth.mintBoundSignIn ? newTransactionId() : undefined;
    const redirectUrl = transactionId
      ? await this.auth.authorizeSignInDomain(domain, this.callbackUrl, transactionId)
      : await this.auth.authorizeSignInDomain(domain, this.callbackUrl);
    if (redirectUrl === null) throw new CompanyNotRegistered(domain);
    let url: URL;
    try {
      url = new URL(redirectUrl);
    } catch {
      throw new Error(`The sign-in for ${domain} answered an address that is not a URL.`);
    }
    // oauth answers https only; anything else is not followed.
    if (url.protocol !== 'https:' || url.host === '') throw new Error(`The sign-in for ${domain} answered an address that is not https.`);
    const company = { domain, host: url.host, redirectUrl };
    // A late answer cannot replace the host the person is now looking at.
    if (lookup === this.companyLookup) this.company = { ...company, transactionId };
    return company;
  }

  /** Sends the browser to the company IdP the person looked up and was shown.
   * Does not return on success. */
  async continueWithCompany(remember = false): Promise<void> {
    const company = this.company;
    if (!company) throw new Error('No company sign-in is waiting: enter your company\'s domain first.');
    if (remember) localStorage.setItem(COMPANY_KEY, company.domain);
    if (company.transactionId) this.saveBinding({ id: company.transactionId, stage: 'company' });
    window.location.assign(company.redirectUrl);
  }

  /** Drops a looked-up company the person chose not to continue to. */
  cancelCompany(): void {
    this.company = null;
    this.companyLookup++;
  }

  private saveBinding(transaction: BindingTransaction): void {
    sessionStorage.setItem(BINDING_KEY, JSON.stringify(transaction));
  }

  cancelBinding(): void {
    sessionStorage.removeItem(BINDING_KEY);
  }

  private bindingFailed(): never {
    this.cancelBinding();
    throw new BindingFailed("This sign-in is not this browser's, or it has expired. Sign in again.");
  }

  private binding(): BindingTransaction | null {
    if (!this.auth.mintBoundSignIn) return null;
    const stored = sessionStorage.getItem(BINDING_KEY);
    if (stored === null) return null;
    try {
      const t: BindingTransaction = JSON.parse(stored);
      if (typeof t.id === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(t.id)
        && ['company', 'link', 'personal', 'confirm'].includes(t.stage)
        && (t.stage === 'company' ? t.companyReceipt === undefined : validReceipt(t.companyReceipt))
        && (t.stage === 'confirm' ? validReceipt(t.personalReceipt) : t.personalReceipt === undefined)) return t;
    } catch {
      // An unreadable transaction cannot be continued.
    }
    return this.bindingFailed();
  }

  /** The stage this tab can resume after a redirect or reload. */
  pendingBinding(): BindingStage | null {
    return this.binding()?.stage ?? null;
  }

  async linkPersonal(providerIndex: number): Promise<void> {
    const t = this.binding();
    if (!t?.companyReceipt || t.personalReceipt) this.bindingFailed();
    this.saveBinding({ ...t, stage: 'personal' });
    const url = await this.auth.authorize(providerIndex, this.callbackUrl, { binding: true, transactionId: t.id });
    if (this.binding()?.id === t.id) window.location.assign(url);
  }

  /** Both names come from kernel. Even on reload the page asks for its view. */
  reviewBinding(): Promise<BindingView> {
    return this.mintBinding(false, false);
  }

  async confirmBinding(): Promise<void> {
    await this.mintBinding(true, false);
  }

  async skipBinding(): Promise<void> {
    await this.mintBinding(true, true);
  }

  private async mintBinding(confirm: boolean, skipPersonal: boolean): Promise<BindingView> {
    const t = this.binding();
    const personalReceipt = skipPersonal ? '' : t?.personalReceipt ?? '';
    if (!this.auth.mintBoundSignIn || !t?.companyReceipt || (!skipPersonal && !personalReceipt)) this.bindingFailed();
    try {
      const { view, session } = await this.auth.mintBoundSignIn({
        transactionId: t.id, companyReceipt: t.companyReceipt, personalReceipt, confirm, skipPersonal,
      });
      if (this.binding()?.id !== t.id) throw new Error('This sign-in is no longer pending. Sign in again.');
      if (confirm) {
        if (!session?.refreshToken || !session.accessToken) throw new Error('The company sign-in returned no session. Sign in again.');
        this.startSession(session);
        this.cancelBinding();
      }
      return view;
    } catch (err) {
      if (this.binding()?.id === t.id) this.cancelBinding();
      throw new BindingFailed(err instanceof Error ? err.message : String(err));
    }
  }

  private async completeBinding(leg: BindingLeg): Promise<never> {
    const t = this.binding();
    if (!t || leg.transactionId !== t.id || !validReceipt(leg.receipt)) this.bindingFailed();
    if (t.stage === 'company') {
      this.saveBinding({ id: t.id, stage: 'link', companyReceipt: leg.receipt });
      throw new LinkPersonalNeeded(leg.view);
    }
    if (t.stage !== 'personal') this.bindingFailed();
    this.saveBinding({ ...t, stage: 'confirm', personalReceipt: leg.receipt });
    throw new BindingConfirmNeeded(await this.reviewBinding());
  }

  /** A new session starts in the tenant its first access token is for. */
  private startSession(session: CallbackTokens): void {
    const tenant = identityFromToken(session.accessToken).tenant;
    this.tokens.setRefreshToken(session.refreshToken);
    this.setActiveTenant(tenant);
  }

  private async mintReturn(params: URLSearchParams): Promise<CallbackTokens | BindingLeg> {
    const error = params.get('error');
    if (error) throw new Error(`Sign-in did not finish (${error}).`);
    return this.auth.mintCallbackTokens(params.get('code') ?? '', params.get('state') ?? '');
  }

  private async completeReauth(params: URLSearchParams, waiting: PendingReauth): Promise<void> {
    // Consume the return before the mint so a reload cannot replay it.
    sessionStorage.removeItem(REAUTH_KEY);
    history.replaceState(null, '', window.location.pathname);
    let joined: string;
    try {
      const fresh = await this.mintReturn(params);
      const current = this.tokens.getRefreshToken();
      if (fresh.bindingPending || !current || !this.merger?.mergeCredentials) throw new SignInRefused(null);
      joined = await this.merger.mergeCredentials([current, fresh.refreshToken]).catch((err) => {
        if (hasGrpcCode(err)) throw new SignInRefused(null, REAUTH_OTHER_ACCOUNT);
        throw err;
      });
    } catch (err) {
      this.cancelReauth();
      const refusal = refusalOf(err);
      if (refusal.reason || hasGrpcCode(err)) throw refusal;
      throw err;
    }
    this.tokens.setRefreshToken(joined);
    await this.mergeAdding(joined, waiting.added, waiting.confirm, true);
  }

  /** Finishes the provider's return and cleans the URL before showing the next step. */
  async complete(search: string): Promise<void> {
    const params = new URLSearchParams(search);
    const waiting = this.waitingReauth();
    if (waiting?.stage === 'reauth') return this.completeReauth(params, waiting);
    const adding = sessionStorage.getItem(ADDING_KEY) !== null;
    sessionStorage.removeItem(ADDING_KEY);
    // Domain sign-in starts a company transaction before OAuth knows
    // whether a link is needed. At this stage there is no receipt to keep.
    const initialSignIn = () => !waiting && !adding && !this.tokens.getRefreshToken()
      && (sessionStorage.getItem(BINDING_KEY) === null || this.pendingBinding() === 'company');
    if (params.get('error') === 'access_denied' && initialSignIn()) {
      this.cancelBinding();
      history.replaceState(null, '', window.location.pathname);
      throw new SignInRefused(null, 'Sign-in was canceled. Go back and try again.');
    }
    const minted = await this.mintReturn(params).catch((err: unknown) => {
      // An ordinary sign-in can be denied by the routed tenant's sign-in settings.
      if (err instanceof Error && 'code' in err && err.code === PERMISSION_DENIED && initialSignIn()) {
        this.cancelBinding();
        history.replaceState(null, '', window.location.pathname);
        throw refusalOf(err);
      }
      throw err;
    });
    history.replaceState(null, '', window.location.pathname);
    if (minted.bindingPending) return this.completeBinding(minted);
    if (this.auth.mintBoundSignIn) this.cancelBinding();
    const current = this.tokens.getRefreshToken();
    if (!adding || !this.merger || !current) {
      sessionStorage.removeItem(STEP_UP_KEY);
      this.startSession(minted);
      return;
    }
    // Adding: the session (still the current credential, which is also what
    // authenticates the call) and the fresh sign-in become one person. The
    // active tenant stays, unless the sign-in was a step-up for another.
    await this.mergeAdding(current, minted.refreshToken, false, false);
  }

  /** The signed-in identity, or null when there is no usable session. */
  async current(): Promise<Identity | null> {
    if (!this.tokens.getRefreshToken()) return null;
    this.mintFor(this.activeTenant());
    try {
      const token = await Promise.resolve(this.tokens.provider(''));
      return token ? identityFromToken(token) : null;
    } catch {
      return null;
    }
  }

  /** Signs the session out of one provider and keeps the other sign-ins. The
   * last one is signing out of all: the session ends. */
  async signOutOf(idpId: string): Promise<void> {
    const current = this.tokens.getRefreshToken();
    const held = signedInWith(current);
    if (!held.some((s) => s.idpId === idpId)) throw new Error(`This session is not signed in with ${idpId}.`);
    if (!this.revoker || !current || held.every((s) => s.idpId === idpId)) return this.signOut();
    const remaining = await this.revoker.revokeProof(current, idpId);
    if (!remaining?.credential) return this.signOut();
    this.tokens.setRefreshToken(remaining.credential);
    // Tenants only that provider vouched for are gone; kernel minted the
    // access token in the one the session is in now.
    this.setActiveTenant(identityFromToken(remaining.accessToken).tenant);
  }

  /** Ends the session on the fleet and forgets it here, whatever the fleet said. */
  async signOut(): Promise<void> {
    try {
      await this.auth.revokeSession(this.callbackUrl);
    } finally {
      this.forget();
    }
  }

  /** Forgets the session here. */
  private forget(): void {
    this.cancelBinding();
    this.cancelAdding();
    this.tokens.clear();
    this.forgetCompany();
    localStorage.removeItem(TENANT_KEY);
    this.tokens.setTenantNamespace(null);
  }

  /** Whether this app lets a person manage their account. */
  canManageAccount(): boolean {
    return this.account !== undefined;
  }

  private requireAccount(): { account: AccountManager; credential: string } {
    const credential = this.tokens.getRefreshToken();
    if (!this.account || !credential) throw new Error('No account to manage: sign in first.');
    return { account: this.account, credential };
  }

  /** The person's linked sign-ins, each marked when this session holds it,
   * and their live tenant memberships. */
  async linkedAccounts(): Promise<{ signIns: AccountSignIn[]; memberships: Membership[] }> {
    const { account } = this.requireAccount();
    const held = this.signedInWith();
    const linked = await account.linkedAccounts();
    return {
      signIns: linked.signIns.map((s) => ({
        ...s,
        inSession: held.some((h) => h.idpId === s.idpId && h.subject === s.subject),
      })),
      memberships: linked.memberships.filter((m) => !m.revokedAtMs),
    };
  }

  /** Removes a sign-in from the person; kernel refuses one this session holds. */
  async removeSignIn(idpId: string, subject: string): Promise<void> {
    const { account, credential } = this.requireAccount();
    await account.deleteIdentityLink(credential, idpId, subject);
  }

  /** Signs the person out of every session, this one included, and forgets it here. */
  async signOutEverywhere(): Promise<void> {
    const { account, credential } = this.requireAccount();
    await account.revokeSessions(credential);
    this.forget();
  }

  /** Deletes the account. Without `confirm` kernel only warns: ConfirmNeeded,
   * with what would be lost. Deleted, the session is forgotten here. */
  async deleteAccount(confirm: boolean): Promise<void> {
    const { account, credential } = this.requireAccount();
    await account.deleteAccount(credential, confirm);
    this.forget();
  }
}
