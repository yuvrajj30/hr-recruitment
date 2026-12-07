import "server-only";
import { createSmtpSender, type EmailSender } from "@/lib/email/sender";
import { getEnv } from "@/lib/env";
import { chooseInvitationDelivery, type InvitationDelivery } from "./invitation-delivery";

// How invitation links reach people on this server, from its settings (src/lib/env.ts checks them at start-up).

const globalForMail = globalThis as unknown as { __hrEmailSender?: EmailSender };

export function invitationDelivery(): InvitationDelivery {
  const env = getEnv();
  return chooseInvitationDelivery(env, () => {
    // One connection set-up for the whole server process (kept on globalThis so development reloads reuse it).
    globalForMail.__hrEmailSender ??= createSmtpSender({
      host: env.SMTP_HOST!,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE ? env.SMTP_SECURE === "true" : env.SMTP_PORT === 465,
      user: env.SMTP_USER,
      password: env.SMTP_PASSWORD,
      from: env.EMAIL_FROM!,
    });
    return globalForMail.__hrEmailSender;
  });
}
