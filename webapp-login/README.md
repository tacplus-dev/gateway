# @tacplus-dev/webapp-login

Sign-in for a tacplus fleet's web app, as a library. Two layers:

- `SignIn` (flow.ts): the oauth flow — providers, start, complete the provider's return,
  current identity, sign out — over two small interfaces the consumer implements with its
  own generated W2S clients (`LoginAuth` over `oauth.Auth`, `SessionTokens` over the
  generated `MintTokenProvider`). The library imports no generated package, so every app's
  model stays its own.
- Signed out (#19): the page offers Apple, Google and Microsoft (`startProviders()`: the first
  provider of each kind ListProviders lists, matched by name; a kind the fleet lacks is left
  out) and Company sign-in (Custom in the code), and never asks for an email. Custom is offered when the consumer's
  `LoginAuth` has `authorizeSignInDomain` (over `oauth.Auth.AuthorizeSignInDomain`): the person
  types their company's domain, `lookUpCompany` refuses what is not a domain on the page
  (`InvalidDomain`, no call), oauth looks it up, and a registered one's IdP host (the redirect
  URL's authority, https only) is shown with "Continue to <host>" before
  `continueWithCompany()` sends the browser there; an unregistered one is
  `CompanyNotRegistered`, "<domain>: your company isn't registered", and the field stays to try
  another. A failed lookup (oauth's rate limit, say) shows its own error.
  On a private device, ticking "Remember my company on this device" before continuing saves
  just the normalized domain in localStorage (`tp-login-company`), replacing any earlier one.
  Leave the box unchecked on shared or public devices. The remembered company has its own
  sign-in button that looks it up again and shows the current host before each redirect.
  Forget removes the domain, as does ending the session.
- First company sign-in (#19). An app opts in with `LoginAuth.mintBoundSignIn`. The domain
  lookup gets a fresh transaction id. Continue keeps it in this tab's sessionStorage
  (`tp-login-binding`) across the provider redirects, along with the stage and oauth's sealed
  receipts. A pending callback starts no session. The person can skip linking or make a fresh
  personal sign-in with Apple, Google or Microsoft. Before confirming, the page shows the
  company email and tenant, the personal email and provider, and whether that personal sign-in
  already has an account here. Reloading resumes the prompt. Confirm and Skip start the session
  in the tenant of its first access token. Cancel, sign-out and a refused binding discard the
  transaction. An already-bound company signs in directly.
- Tenants: a session credential's proofs vouch for tenants (an org sign-in the fleet routed
  vouches for the org and `people`, a personal one for `people`). `SignIn` keeps the tenant
  access tokens are minted for across refreshes and reloads, starting with the sign-in's first
  access token's (the org's, when it was routed to one), lists the vouched tenants
  (`tenants()`), and switches (`switchTenant`). A tenant kernel refuses is `StepUpNeeded`:
  signing in with that tenant's provider (`startAdding(i, tenant)`) adds it and finishes the
  switch.
- Sign-ins per provider: `providerStates()` says, for each provider the fleet offers, whether
  the session holds a sign-in with it (matched by name to the proof's `idp_id`). With a
  `ProofRevoker` (over `kernel.UserMint.RevokeCredentialProof`), `signOutOf(idpId)` drops that
  provider's sign-ins and keeps the session in the tenant kernel's new access token is for;
  signing out of the last one is `signOut()`, which ends the session. The page offers "Sign out
  of <provider>" for a held provider, "Add <provider>" for the others, and "Sign out of all".
- When kernel refuses an added sign-in, the exact `PersonalLinkRefusal` name before the first
  `": "` selects the page's message from `REFUSAL_MESSAGES` in flow.ts. An unknown reason gets
  a generic message. If proof of an existing personal sign-in is missing or older than ten
  minutes, an app with `AccountMerger.mergeCredentials` can ask the person to sign in again
  with that account. This tab keeps the sign-in being added in sessionStorage while kernel
  joins the fresh proof to the same person's session, then retries the original merge once.
- The account: with an `AccountManager` (over kernel.UserMint, each write presenting the session
  credential), `linkedAccounts()` lists the person's linked sign-ins (marking those the session
  holds) and live tenant memberships, `removeSignIn(idpId, subject)` removes one the session does
  not hold (DeleteIdentityLink), `signOutEverywhere()` ends every session (RevokeSessions) and
  forgets this one, and `deleteAccount(confirm)` is two steps: without `confirm` kernel's warning
  (`ConfirmNeeded`, its message what would be lost), with it the account is gone. The page lists
  "Linked accounts" with Remove, offers each membership's tenant to switch to (one the session has
  no sign-in for is the step-up), "Sign out everywhere", and "Delete account", which shows kernel's
  warning and deletes only on a second click.
- `mountSignIn` (page.ts): a page that renders the flow into a container under a `Brand`
  (title, subtitle, logo, accent, labels, footer, and what to do once signed in). A clicked
  provider button says "Signing in with <provider>…" (`providerPendingLabel`), or "Adding
  <provider>…", until the browser leaves for the provider, and its fellow buttons are disabled;
  a redirect that fails puts them back, with the error. Signed in, it links to the brand's
  `apps`: the gateway's console passes `fleetApps`, the modules the fleet's services contribute
  (read from `/-/apps.json`, each at its own `/-/apps/<service>/`). An app that wants its own
  markup uses `SignIn` and skips this.

The gateway's own console (`../webapp`) is the first consumer, with the default brand;
a company's web app brings its own `Brand` and its own clients.

`npm test` type-checks and runs the tests (node's runner, no browser: the page's tests run
it in a DOM of happy-dom's, a dev dependency pinned exactly). The sources are
erasable TypeScript (`erasableSyntaxOnly`: no parameter properties, enums or namespaces), so
node runs them by stripping the types, with no flag.

Anyone the fleet's providers vouch for can sign in; what they may then do is their
entitlements, which the fleet decides by tenant membership. Signing in grants nothing.
