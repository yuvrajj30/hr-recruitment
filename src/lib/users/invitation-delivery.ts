import type { EmailSender } from "@/lib/email/sender";

// How an invitation link reaches the invited person. There are exactly three states:
//
//   email       The link is emailed to the invited address and shown to nobody else. Opening it proves the person
//               controls that address. This is the only state for real use.
//   test-links  TEST ONLY. No email is sent; the link is shown to the person who made it. It proves nothing about
//               the address, so the database marks these invitations MANUAL, never marks the account's email as
//               verified, and refuses to hold an open one outside a database whose name ends in "_test".
//   off         No email service is set up. Invitations cannot be created at all.

export type InvitationDelivery = { mode: "email"; sender: EmailSender } | { mode: "test-links" } | { mode: "off" };

// An email service always wins. Test links are only reachable with no service, and the settings check has already
// refused that switch anywhere but a test database (src/lib/env.ts); the database refuses it again by itself.
export function chooseInvitationDelivery(
  settings: { EMAIL_PROVIDER: "none" | "smtp"; INVITATION_TEST_LINKS: "on" | "off" },
  makeSender: () => EmailSender,
): InvitationDelivery {
  if (settings.EMAIL_PROVIDER === "smtp") return { mode: "email", sender: makeSender() };
  if (settings.INVITATION_TEST_LINKS === "on") return { mode: "test-links" };
  return { mode: "off" };
}

export const INVITATIONS_OFF =
  "Invitations are switched off because no email service is set up yet. An invitation link must be emailed to the person, so nobody can be invited until then.";

export const EMAIL_NOT_SENT =
  "The invitation email could not be sent, so no invitation is open. Check the address and try again. If it keeps failing, the email service needs attention.";
