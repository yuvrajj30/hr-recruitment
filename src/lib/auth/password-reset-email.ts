import type { EmailMessage } from "@/lib/email/sender";

// The "forgot password" email. Pure: no database, no settings. The link in it is the only copy of the reset token, so
// whoever can read this mailbox can set the password: that is the point, and the reason it works once, for 30 minutes.

export type PasswordResetEmailInput = { to: string; name: string; link: string; minutes: number };

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const tidy = (value: string, max: number) => value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

export function buildPasswordResetEmail(input: PasswordResetEmailInput): EmailMessage {
  const name = tidy(input.name, 120);
  const hello = name ? `Hello ${name},` : "Hello,";
  const what = "Someone asked to reset the password of your CafeOS account. If it was you, open this link to choose a new one.";
  const how = `It works once and stops working after ${input.minutes} minutes. Choosing a new password signs you out on every device.`;
  const ignore = "If you did not ask for this, ignore this email: your password stays as it is. Do not forward it.";
  return {
    to: input.to,
    subject: "Reset your CafeOS password",
    text: [hello, "", what, how, "", input.link, "", ignore, ""].join("\n"),
    html: [
      `<p>${escapeHtml(hello)}</p>`,
      `<p>${escapeHtml(what)}<br>${escapeHtml(how)}</p>`,
      `<p><a href="${escapeHtml(input.link)}">Choose a new password</a></p>`,
      `<p>If the button does not work, copy this address into your browser:<br>${escapeHtml(input.link)}</p>`,
      `<p>${escapeHtml(ignore)}</p>`,
    ].join("\n"),
  };
}
