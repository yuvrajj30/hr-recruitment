"use server";

import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { type LinkDeps, submitLink, unstageFromLink, uploadToLink } from "@/lib/forms/candidate-link";
import { hashLinkToken } from "@/lib/forms/link-token";
import { checkFormToken, TRAP_FIELD } from "@/lib/recruitment/abuse";
import { singleString } from "@/lib/recruitment/action-helpers";
import { RecruitmentError } from "@/lib/recruitment/errors";
import type { FormState } from "@/lib/recruitment/form-state";
import { getFileStorage } from "@/lib/recruitment/storage";
import { getClientIp } from "@/lib/security/client-ip";
import { logger } from "@/lib/security/logger";

// The candidate's screening form (/f/<token>): no sign-in. Holding the link is the only right, and the database decides
// everything for that one link (src/lib/forms/candidate-link.ts). The token is never logged.

const FILE_MAX = 5 * 1024 * 1024;
const NOT_AVAILABLE = "This link isn't available. It may have been used already, cancelled or expired.";

async function deps(): Promise<{ deps: LinkDeps; ip: string | null }> {
  const rt = getAuthRuntime();
  const h = await headers();
  return {
    deps: { db: rt.db, now: rt.now(), storage: getFileStorage(), secret: rt.authSecret },
    ip: getClientIp(h, { hops: rt.trustedProxyHops, header: rt.clientIpHeader }),
  };
}
function failure(error: unknown, action: string): string {
  unstable_rethrow(error);
  if (error instanceof RecruitmentError) return error.message;
  logger.error("screening.action_failed", { action, errorName: error instanceof Error ? error.name : typeof error });
  return "Something went wrong and nothing was saved. Please try again.";
}

export type UploadResult = { ok: true; fileId: string; name: string } | { ok: false; message: string };

export async function uploadAction(token: string, formData: FormData): Promise<UploadResult> {
  if (!hashLinkToken(token)) return { ok: false, message: NOT_AVAILABLE };
  const fieldKey = singleString(formData, "fieldKey");
  const file = formData.get("file");
  if (!fieldKey || !file || typeof file === "string" || file.size === 0) return { ok: false, message: "Choose a file." };
  if (file.size > FILE_MAX) return { ok: false, message: "That file is larger than 5 MB." };
  try {
    const { deps: d, ip } = await deps();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const fileId = await uploadToLink(d, token, ip, fieldKey, { name: file.name || "file", size: bytes.length, bytes });
    return { ok: true, fileId, name: file.name || "file" };
  } catch (error) {
    return { ok: false, message: failure(error, "upload") };
  }
}

export async function unstageAction(token: string, stageId: string): Promise<{ ok: boolean; message?: string }> {
  if (!hashLinkToken(token)) return { ok: false, message: NOT_AVAILABLE };
  try {
    const { deps: d, ip } = await deps();
    await unstageFromLink(d, token, ip, stageId);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: failure(error, "unstage") };
  }
}

export async function submitAction(token: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const hash = hashLinkToken(token);
  if (!hash) return { message: NOT_AVAILABLE, fieldErrors: {} };
  // The hidden trap field and the signed time stamp, as on the application form.
  if ((singleString(formData, TRAP_FIELD) ?? "x") !== "") return { message: "We could not accept this submission. Please try again.", fieldErrors: {} };
  const rt = getAuthRuntime();
  const stamp = checkFormToken(rt.authSecret, `form:${hash}`, singleString(formData, "formToken"), rt.now());
  if (stamp === "too_fast") return { message: "Please take a moment to check your answers, then submit again.", fieldErrors: {} };
  if (stamp !== "ok") return { message: "This page has been open for too long. Reload it and submit again (your files are kept).", fieldErrors: {} };
  let answers: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(singleString(formData, "answers") ?? "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    answers = parsed as Record<string, unknown>;
  } catch {
    return { message: "The answers could not be read. Reload the page and try again.", fieldErrors: {} };
  }
  try {
    const { deps: d, ip } = await deps();
    const r = await submitLink(d, token, ip, answers);
    if (!r.ok) return { message: "Some answers need attention.", fieldErrors: r.fieldErrors };
    return { message: null, fieldErrors: {}, done: 1 };
  } catch (error) {
    return { message: failure(error, "submit"), fieldErrors: {} };
  }
}
