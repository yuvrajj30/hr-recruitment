import type { EmailMessage } from "@/lib/email/sender";

// The invitation email. Pure: no database, no settings. The link in it is the ONLY copy of the invitation's token
// outside the person's mailbox, which is what makes opening it proof that they control the address.

export type InvitationEmailInput = {
  to: string;
  inviteeName: string;
  organizationName: string;
  roleLabel: string;
  link: string;
  days: number;
};

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// Names are typed by people: keep them to one short line wherever they appear.
const tidy = (value: string, max: number) => value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// "an Employee", "an HR Manager" (said "aitch-ar"), "a Super Admin".
export const roleArticle = (roleLabel: string) => (/^([AEIOU]|HR\b)/i.test(roleLabel) ? "an" : "a");

export function buildInvitationEmail(input: InvitationEmailInput): EmailMessage {
  const org = tidy(input.organizationName, 120) || "your organisation";
  const name = tidy(input.inviteeName, 120);
  const article = roleArticle(input.roleLabel);
  const hello = name ? `Hello ${name},` : "Hello,";
  const what = `You have been invited to join ${org} on CafeOS as ${article} ${input.roleLabel}.`;
  const how = `Open this link to accept. It works once and stops working after ${input.days} days:`;
  const care = "Do not forward this email: the link is your personal key to the invitation.";
  const ignore = "If you were not expecting this, you can ignore this email. Nothing happens unless the link is opened.";
  return {
    to: input.to,
    subject: `Your invitation to join ${org} on CafeOS`,
    text: [hello, "", what, "", how, input.link, "", care, ignore, ""].join("\n"),
    html: [
      `<p>${escapeHtml(hello)}</p>`,
      `<p>${escapeHtml(what)}</p>`,
      `<p>${escapeHtml(how)}</p>`,
      `<p><a href="${escapeHtml(input.link)}">Accept the invitation</a></p>`,
      `<p>If the button does not work, copy this address into your browser:<br>${escapeHtml(input.link)}</p>`,
      `<p>${escapeHtml(care)}<br>${escapeHtml(ignore)}</p>`,
    ].join("\n"),
  };
}
