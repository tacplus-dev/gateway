// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0

// The gateway's web console: the first consumer of @tacplus-dev/webapp-login,
// under the default brand. It generates its own W2S clients (model/w2sm:
// oauth.Auth, gateway.Mint and kernel.UserMint, declared in
// proto/clients/webapp.proto) and
// hands them to the library through its small interfaces; the library itself
// imports no generated code.
import { create } from '@bufbuild/protobuf';
import { ConfirmNeeded, SignIn, attachTrace, fleetApps, mountSignIn, personalLinkRefusal, traceFromLocation, type AccountManager, type AccountMerger, type BindingView, type LoginAuth, type ProofRevoker } from '@tacplus-dev/webapp-login';
import { MintTokenProvider, ServiceManager, W2SError } from '../model/w2sm/index.js';
import {
  DeleteAccountRequestSchema,
  DeleteIdentityLinkRequestSchema,
  GetLinkedAccountsRequestSchema,
  MergeCredentialsRequestSchema,
  MergePeopleRequestSchema,
  RevokeCredentialProofRequestSchema,
  RevokeSessionsRequestSchema,
} from '../model/types/services/kernel/services/index.js';
import {
  AuthorizeRequestSchema,
  AuthorizeSignInDomainRequestSchema,
  BoundSignInRequestSchema,
  CallbackRequestSchema,
  LogoutRequestSchema,
  SignInDomainResult,
  SignInLeg,
  type SignInBindingView,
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

const PERMISSION_DENIED = 7;
const FAILED_PRECONDITION = 9;
const UNAUTHENTICATED = 16;
// MintBoundSignIn's refusals: a receipt that is expired or sealed for another
// browser, receipts of different sign-ins or a personal sign-in that is not
// fresh, and a binding kernel or oauth will not complete (expired, re-bind).
const BINDING_REFUSALS: Record<number, string> = {
  [UNAUTHENTICATED]: "This sign-in has expired or is not this browser's. Sign in again.",
  [PERMISSION_DENIED]: 'The personal sign-in does not belong to this company sign-in, or is not fresh. Sign in again.',
  [FAILED_PRECONDITION]: 'This sign-in can no longer be completed. Sign in again.',
};

function bindingView(view: SignInBindingView): BindingView {
  return {
    tenant: view.tenantNamespace, companyEmail: view.companyEmail,
    personalIdpId: view.personalIdpId, personalEmail: view.personalEmail, personalHasAccount: view.personalHasAccount,
  };
}

// The generated oauth.Auth client, as the library's LoginAuth.
const auth: LoginAuth = {
  async listProviders() {
    const resp = await authClient.listProviders(create(TraceRequestSchema, {}));
    return resp.providers.map((p) => ({ name: p.name, providerIndex: p.providerIndex }));
  },
  async authorize(providerIndex, callbackUrl, leg) {
    return (await authClient.authorize(create(AuthorizeRequestSchema, {
      providerIndex, callbackUrl, leg: leg ? SignInLeg.BINDING : SignInLeg.UNSPECIFIED, transactionId: leg?.transactionId,
    }))).redirectUrl;
  },
  async mintCallbackTokens(code, state) {
    const resp = await authClient.mintCallbackTokens(create(CallbackRequestSchema, { code, state }));
    if (resp.bindingPending) {
      return {
        bindingPending: true, receipt: resp.bindingReceipt, transactionId: resp.transactionId,
        view: resp.binding && bindingView(resp.binding),
      };
    }
    return { refreshToken: resp.refreshToken, accessToken: resp.accessToken };
  },
  async mintBoundSignIn(req) {
    try {
      const resp = await authClient.mintBoundSignIn(create(BoundSignInRequestSchema, req));
      if (!resp.binding) throw new Error('The company sign-in returned no binding details. Sign in again.');
      return {
        view: bindingView(resp.binding),
        session: resp.signedIn ? { refreshToken: resp.refreshToken, accessToken: resp.accessToken } : null,
      };
    } catch (e) {
      // oauth's refusals of the binding step, each said as what it means; the
      // server's own words follow when the client carries them.
      const why = e instanceof W2SError ? BINDING_REFUSALS[e.code] : undefined;
      if (why) throw new Error(why + (e instanceof W2SError && e.message ? ` (${e.message})` : ''));
      throw e;
    }
  },
  async revokeSession(postLogoutRedirectUrl) {
    await authClient.revokeSession(create(LogoutRequestSchema, { postLogoutRedirectUrl }));
  },
  // The Custom choice: CONTINUE is the company IdP's URL, NOT_REGISTERED null;
  // any other answer is an error, never taken for either.
  async authorizeSignInDomain(domain, callbackUrl, transactionId) {
    const resp = await authClient.authorizeSignInDomain(create(AuthorizeSignInDomainRequestSchema, { domain, callbackUrl, transactionId }));
    if (resp.result === SignInDomainResult.CONTINUE && resp.redirectUrl) return resp.redirectUrl;
    if (resp.result === SignInDomainResult.NOT_REGISTERED) return null;
    throw new Error(`The company sign-in lookup answered no result (${resp.result}).`);
  },
};

// kernel.UserMint.MergePeople and MergeCredentials, as the library's AccountMerger.
// FAILED_PRECONDITION is kernel's warning path (the added sign-in belongs to an
// existing account) unless its message starts with a PersonalLinkRefusal name
// (kernel#26 K3), which reaches the library as it came. MergeCredentials joins
// one person's credentials: the re-sign-in K3 asks for, before the merge's retry.
const merger: AccountMerger = {
  async mergePeople(current, added, confirm) {
    try {
      const resp = await userMint.mergePeople(create(MergePeopleRequestSchema, {
        credentialA: current, credentialB: added, confirm,
      }));
      return resp.credential?.base64 ?? '';
    } catch (e) {
      if (e instanceof W2SError && e.code === FAILED_PRECONDITION && personalLinkRefusal(e.message) === null) {
        throw new ConfirmNeeded('That sign-in already belongs to another account. '
          + 'Merging moves that account, and everything in it, into this one.');
      }
      throw e;
    }
  },
  async mergeCredentials(credentials) {
    const resp = await userMint.mergeCredentials(create(MergeCredentialsRequestSchema, { credentials }));
    const credential = resp.credential?.base64 ?? '';
    if (!credential) throw new Error('MergeCredentials returned no session credential.');
    return credential;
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
