"use server";

import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { completePasswordReset, looksLikeEmail, normalizeEmail, requestPasswordReset, RESET_LINK_NOT_VALID } from "@/lib/auth/password-reset";
import { createRateLimiter, type RateLimiter } from "@/lib/recruitment/abuse";
import { singleString } from "@/lib/recruitment/action-helpers";
import { RecruitmentError } from "@/lib/recruitment/errors";
import type { FormState } from "@/lib/recruitment/form-state";
import { getClientIp } from "@/lib/security/client-ip";
import { logger } from "@/lib/security/logger";
import { rateAddress } from "@/lib/security/rate-address";
import { hashIdentifier, hashToken, isWellFormedToken } from "@/lib/security/tokens";
import { invitationDelivery } from "@/lib/users/runtime";

// "Forgot password" (src/lib/auth/password-reset.ts). Both actions are public: the person cannot sign in.

const globalForLimit = globalThis as unknown as { __hrResetAskLimiter?: RateLimiter; __hrResetLinkLimiter?: RateLimiter };
// Asking: per network address and per email, in this server process (the database limits each account again).
const askLimiter = () => (globalForLimit.__hrResetAskLimiter ??= createRateLimiter(5, 15 * 60_000));
// Using a link: attempts per link.
const linkLimiter = () => (globalForLimit.__hrResetLinkLimiter ??= createRateLimiter(8, 15 * 60_000));

const SENT_NOTICE =
  "If that email belongs to a CafeOS account, a link to choose a new password is on its way. It works for 30 minutes. Check your spam folder if it does not arrive in a few minutes.";

export async function requestResetAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const typed = singleString(formData, "email") ?? "";
  const email = normalizeEmail(typed);
  if (!looksLikeEmail(email)) return { message: "Enter the email address of your work account.", fieldErrors: { email: "Enter a valid email address." }, values: { email: typed } };
  try {
    const rt = getAuthRuntime();
    const now = rt.now();
    const h = await headers();
    const ipAddress = getClientIp(h, { hops: rt.trustedProxyHops, header: rt.clientIpHeader });
    const byAddress = rateAddress(ipAddress);
    // Over a limit: the same answer, and nothing is sent (people who really need a link can try again later).
    const allowed = askLimiter().hit(`email:${hashIdentifier(email, rt.authSecret)}`, now) && (!byAddress || askLimiter().hit(`ip:${byAddress}`, now));
    if (allowed) {
      const delivery = invitationDelivery();
      // After the answer has been sent: the time taken does not show whether the account exists.
      rt.runLater(async () => {
        try {
          await requestPasswordReset({ db: rt.db, now, appOrigin: rt.appOrigin, delivery, ipAddress }, email);
        } catch (error) {
          logger.error("password_reset.request_failed", { errorName: error instanceof Error ? error.name : typeof error });
        }
      });
    }
  } catch (error) {
    unstable_rethrow(error);
    logger.error("password_reset.request_failed", { errorName: error instanceof Error ? error.name : typeof error });
  }
  return { message: null, fieldErrors: {}, notice: SENT_NOTICE, done: Date.now() };
}

export async function completeResetAction(token: string, _prev: FormState, formData: FormData): Promise<FormState> {
  try {
    if (!isWellFormedToken(token)) return { message: RESET_LINK_NOT_VALID, fieldErrors: {} };
    const rt = getAuthRuntime();
    const now = rt.now();
    if (!linkLimiter().hit(hashToken(token), now)) return { message: "Too many attempts with this link. Wait a few minutes and try again.", fieldErrors: {} };
    const h = await headers();
    await completePasswordReset(
      {
        db: rt.db,
        now,
        authSecret: rt.authSecret,
        client: { ipAddress: getClientIp(h, { hops: rt.trustedProxyHops, header: rt.clientIpHeader }), userAgent: h.get("user-agent") },
      },
      token,
      { password: singleString(formData, "password") ?? "", confirmPassword: singleString(formData, "confirmPassword") ?? undefined },
    );
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof RecruitmentError) return { message: error.message, fieldErrors: error.fieldErrors ?? {} };
    logger.error("password_reset.complete_failed", { errorName: error instanceof Error ? error.name : typeof error });
    return { message: "Something went wrong and your password was not changed. Please try again.", fieldErrors: {} };
  }
  redirect("/login?reason=password_reset");
}
