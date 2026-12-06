# Invitation hardening (hand-over §4, "Invitations")

Owner decisions (6 Dec 2026): **sign-in to join + a daily limit**, and a **neutral page with two paths**.

## Goal

1. An existing CafeOS account joins an organisation only **after a normal sign-in**. The invite page never takes an
   existing account's password, so a link is no longer a way to guess one.
2. A new person still creates their account (name + password) on the invite page.
3. The page never says whether an account exists for the invited email. It shows both paths:
   "Already have a CafeOS account? Sign in to accept." and "New here? Create your account."
   Trying to create an account for an email that already has one is refused with "sign in instead".
4. At most **5 invitation links per email per organisation in 24 hours** (create and resend both count), so an
   address cannot be spammed with links.

## Database (one new migration, `20261206010000_invitation_sign_in_to_join`, TEST DB only)

- `app_accept_invitation` (password path): `CREATE OR REPLACE`, a verbatim copy of the live definition
  (`20261116010000_security_hardening`) with one marked block: an existing account is refused with
  `sign_in_required` **before** any password is looked at. A body-equality test checks that nothing else changed.
- New `app_accept_invitation_as_me(token_hash, now, ip, user_agent)`, SECURITY DEFINER, granted to `hr_runtime`.
  The signed-in person comes from the session (`app_session_identity()`, via `staffDb`), never from the app. It locks
  the invitation (same checks as the password path), requires the session user's email to equal the invited email
  (`wrong_account`) and the account to be active, refuses an existing membership, adds the membership and role, marks
  the invitation used, moves the session to the new organisation, and writes `invitation.accepted`
  (`signedIn: true`) and `auth.organization_switched` audit rows.
- New trigger `staff_invitations_daily_limit` (BEFORE INSERT, SECURITY DEFINER function `guard_invitation_daily_limit`,
  not granted): takes an advisory lock per (organisation, email), counts that organisation's rows for the email
  created in the last 24 hours by the database clock (revoked and accepted rows count too), and refuses the 6th with
  `invitation_limit`.
- `app_invitation_lookup` is unchanged; the app simply stops reading `account_exists`.

## App

- `src/lib/users/accept.ts`: `InvitationView` loses `accountExists`. `acceptInvitation` (new account) always validates
  name and password and maps `sign_in_required` and a unique-email race to "sign in instead". The sign-in-limit
  bridging and `authSecret` go. New `acceptInvitationSignedIn(deps, ctx, token)` calls the new function through
  `staffDb`.
- `src/app/invite/actions.ts`: new `joinInvitationAction(token)` for a signed-in person (per-link limiter too).
- `src/app/invite/[token]/page.tsx` + `accept-invitation-form.tsx`:
  - not signed in: the two neutral paths; "Sign in to accept" links to `/login?next=/invite/<token>`;
  - signed in as the invited email: "Join <org>" button;
  - signed in as someone else: says so, and offers signing out to continue.
- `src/lib/users/members.ts`: `invitation_limit` becomes "Too many invitation links for this email today".

## Tests (written first)

- `tests/db/invitation-acceptance.test.ts`: the existing-account tests become "refused with sign in instead, whatever
  the password"; new signed-in tests (joins and switches, wrong account, already member, disabled, used/revoked link,
  two clicks at once); the daily limit (5 pass, 6th refused, other org unaffected, HR Manager cannot see past it);
  the body-equality test; direct misuse of the new function without a session.
- `tests/db/security-hardening.test.ts`: the new definer functions in the allowlist.
- `tests/db/timezone.test.ts`: `AcceptDeps` without `authSecret`.
- Browser check on a test-DB site: both paths, sign-in round trip, the wrong-account message.

## Follow-up from the review (6 Dec)

- **Sign-in with no active organisation.** Sign-in refused an account with no active organisation, so such a person could
  not accept an invitation any more. Owner decision: allow it while the account holds a valid open invitation. Migration
  `20261206020000_sign_in_with_open_invitation` (`app_sign_in`, verbatim copy with one marked block); the session starts
  with no organisation. The dashboard shows "Open your invitation link to join" for that state.
- `/invite/*` is sent with `no-store` and `no-referrer`.
- Left as they are (noted in the hand-over §4): one inviter can use up an email's 5 daily links; the switch audit row
  names the previous organisation's id; `users.email` has no lower-case check.
