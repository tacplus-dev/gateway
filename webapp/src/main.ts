// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0

// The gateway's web console: the first consumer of @tacplus-dev/webapp-login,
// under the default brand. It generates its own W2S clients (model/w2sm:
// oauth.Auth, gateway.Mint and kernel.UserMint, declared in
// proto/clients/webapp.proto) and
// hands them to the library through its small interfaces; the library itself
// imports no generated code.
import { create } from '@bufbuild/protobuf';
import { ConfirmNeeded, SignIn, attachTrace, fleetApps, mountSignIn, traceFromLocation, type AccountManager, type AccountMerger, type LoginAuth, type ProofRevoker } from '@tacplus-dev/webapp-login';
import { MintTokenProvider, ServiceManager, W2SError } from '../model/w2sm/index.js';
import {
  DeleteAccountRequestSchema,
  DeleteIdentityLinkRequestSchema,
  GetLinkedAccountsRequestSchema,
  MergePeopleRequestSchema,
  RevokeCredentialProofRequestSchema,
  RevokeSessionsRequestSchema,
} from '../model/types/services/kernel/services/index.js';
import {
  AuthorizeRequestSchema,
  AuthorizeSignInDomainRequestSchema,
  CallbackRequestSchema,
  LogoutRequestSchema,
  SignInDomainResult,
} from '../model/types/services/oauth/services/index.js';
import { TraceRequestSchema } from '../model/types/sys/trace/index.js';

// A link with ?trace_id=<trace token> (sent by whoever watches the trace) puts
// this tab's calls on that trace (#101): taken off the address bar, kept for
// the tab, and attached to every call to the gateway, before the first.
const linkTrace = traceFromLocation();
if (linkTrace) attachTrace(linkTrace);

// Same origin: the gateway serves this page and every route it calls.
const sm = new ServiceManager({ gatewayUrl: '' });
const authClient = sm.grpc().oauth().auth_client();
const tokens = new MintTokenProvider(sm.grpc().gateway().mint_client(), localStorage);
// Calls made as the signed-in person carry tokens minted from the session.
const authed = new ServiceManager({ gatewayUrl: '' }, tokens.provider);
const userMint = authed.grpc().kernel().user_mint_client();

// The generated oauth.Auth client, as the library's LoginAuth.
const auth: LoginAuth = {
  async listProviders() {
    const resp = await authClient.listProviders(create(TraceRequestSchema, {}));
    return resp.providers.map((p) => ({ name: p.name, providerIndex: p.providerIndex }));
  },
  async authorize(providerIndex, callbackUrl) {
    return (await authClient.authorize(create(AuthorizeRequestSchema, { providerIndex, callbackUrl }))).redirectUrl;
  },
  async mintCallbackTokens(code, state) {
    const resp = await authClient.mintCallbackTokens(create(CallbackRequestSchema, { code, state }));
    return { refreshToken: resp.refreshToken, accessToken: resp.accessToken };
  },
  async revokeSession(postLogoutRedirectUrl) {
    await authClient.revokeSession(create(LogoutRequestSchema, { postLogoutRedirectUrl }));
  },
  // The Custom choice: CONTINUE is the company IdP's URL, NOT_REGISTERED null;
  // any other answer is an error, never taken for either.
  async authorizeSignInDomain(domain, callbackUrl) {
    const resp = await authClient.authorizeSignInDomain(create(AuthorizeSignInDomainRequestSchema, { domain, callbackUrl }));
    if (resp.result === SignInDomainResult.CONTINUE && resp.redirectUrl) return resp.redirectUrl;
    if (resp.result === SignInDomainResult.NOT_REGISTERED) return null;
    throw new Error(`The company sign-in lookup answered no result (${resp.result}).`);
  },
};

// kernel.UserMint.MergePeople, as the library's AccountMerger. FAILED_PRECONDITION
// is kernel's warning path: the added sign-in belongs to an existing account.
const FAILED_PRECONDITION = 9;
const merger: AccountMerger = {
  async mergePeople(current, added, confirm) {
    try {
      const resp = await userMint.mergePeople(create(MergePeopleRequestSchema, {
        credentialA: current, credentialB: added, confirm,
      }));
      return resp.credential?.base64 ?? '';
    } catch (e) {
      if (e instanceof W2SError && e.code === FAILED_PRECONDITION) {
        throw new ConfirmNeeded('That sign-in already belongs to another account. '
          + 'Merging moves that account, and everything in it, into this one.');
      }
      throw e;
    }
  },
};

// kernel.UserMint.RevokeCredentialProof, as the library's ProofRevoker: signing
// out of one provider. No credential back means none is left.
const revoker: ProofRevoker = {
  async revokeProof(credential, idpId) {
    const resp = await userMint.revokeCredentialProof(create(RevokeCredentialProofRequestSchema, { credential, idpId }));
    const remaining = resp.credential?.base64 ?? '';
    return remaining ? { credential: remaining, accessToken: resp.accessToken?.base64 ?? '' } : null;
  },
};

// kernel.UserMint's account RPCs, as the library's AccountManager. Each write
// presents the session credential; DeleteAccount without confirm is kernel's
// warning, FAILED_PRECONDITION, its message what would be lost.
const account: AccountManager = {
  async linkedAccounts() {
    const resp = await userMint.getLinkedAccounts(create(GetLinkedAccountsRequestSchema, {}));
    return {
      signIns: resp.links.map((l) => ({ idpId: l.idpId, subject: l.providerSubject, addedAtMs: Number(l.createdAtMs) })),
      memberships: resp.memberships.map((m) => ({
        tenant: m.tenantNamespace, joinedAtMs: Number(m.createdAtMs), revokedAtMs: Number(m.revokedAtMs),
      })),
    };
  },
  async deleteIdentityLink(credential, idpId, providerSubject) {
    await userMint.deleteIdentityLink(create(DeleteIdentityLinkRequestSchema, { credential, idpId, providerSubject }));
  },
  async revokeSessions(credential) {
    await userMint.revokeSessions(create(RevokeSessionsRequestSchema, { credential }));
  },
  async deleteAccount(credential, confirm) {
    try {
      await userMint.deleteAccount(create(DeleteAccountRequestSchema, { credential, confirm }));
    } catch (e) {
      if (e instanceof W2SError && e.code === FAILED_PRECONDITION && !confirm) throw new ConfirmNeeded(e.message);
      throw e;
    }
  },
};

const signIn = new SignIn(auth, tokens, `${window.location.origin}/`, merger, revoker, account);
// Signed in, the page links to the modules the fleet's services contribute
// (/-/apps/<service>/, listed in /-/apps.json): same origin, same session.
mountSignIn(document.getElementById('app') as HTMLElement, signIn, { title: 'Sign in', apps: () => fleetApps() });
