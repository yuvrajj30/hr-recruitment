import "server-only";
import { createHash } from "node:crypto";
import { databaseMessage } from "@/lib/attendance/rules";
import type { Db } from "@/lib/db";
import { candidateFormDb } from "@/lib/db-context";
import { PRIVACY_NOTICE_VERSION } from "@/lib/recruitment/privacy-rules";
import { invalid, RecruitmentError } from "@/lib/recruitment/errors";
import { type FileStorage, newStorageKey } from "@/lib/recruitment/storage";
import { hashIdentifier } from "@/lib/security/tokens";
import { checkEvidence } from "@/lib/tasks/evidence";
import { type FieldDef, validateAnswers } from "./fields";
import type { Upload } from "./internal";
import { FORM_DB_MESSAGES, formRefusal } from "./messages";
import { candidateCode, rateAddress } from "./screening-rules";

// Form Builder, step 4: the candidate's side of a screening link (/f/<token>), with no sign-in. Everything goes through
// the candidate_form database context: the raw token travels in app.form_token, and only the app_rform_* functions answer,
// for that one link (migration 20261204000200). The browser never sends an organisation, application or template id.
// Each action is first counted by app_rform_allowed in its own transaction, so refused attempts are counted too. The
// visitor's address is only ever sent as an HMAC with the app secret. Files are checked by content and stored first, and
// removed again if the database refuses them (design 5.6: no file I/O while the database holds its locks).

export type LinkDeps = { db: Db; now: Date; storage: FileStorage; secret: string };
export type StagedFile = { id: string; fieldKey: string; name: string; size: number };
export type LinkView =
  | { state: "open"; organizationName: string; jobTitle: string; formTitle: string; fields: FieldDef[]; privacyPath: string; staged: StagedFile[] }
  | { state: "expired" | "unavailable" | "rate_limited" };
export type LinkSubmitResult = { ok: true } | { ok: false; fieldErrors: Record<string, string> };

export const RATE_LIMITED_MESSAGE = "Too many attempts from your connection. Wait a few minutes and try again.";

const addressHash = (secret: string, ip: string | null) => {
  const address = rateAddress(ip); // IPv6 counted per /64
  return address ? hashIdentifier(`form-address:${address}`, secret) : null;
};

async function allowed(deps: LinkDeps, token: string, ip: string | null, action: "open" | "upload" | "submit"): Promise<boolean> {
  const [row] = await candidateFormDb(deps.db, token).$queryRaw<{ ok: boolean }[]>`SELECT app_rform_allowed(${action}, ${addressHash(deps.secret, ip)}) AS ok`;
  return row?.ok === true;
}

function friendly(error: unknown): Error {
  if (error instanceof RecruitmentError) return error;
  const msg = databaseMessage(error);
  const refused = msg ? formRefusal(msg) : null;
  if (!refused) return error as Error;
  const code = candidateCode(refused);
  if (code === "not_found") return invalid("That file was not found. Reload the page.");
  if (code === "form_file_kind") return invalid(FORM_DB_MESSAGES.form_file_not_allowed!);
  return invalid(FORM_DB_MESSAGES[code]!);
}
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw friendly(e);
  }
}

type OpenRow = { state: string; organization_name: string | null; job_title: string | null; form_title: string | null; fields: unknown;
  privacy_path: string | null; staged: StagedFile[] | null };
async function view(deps: LinkDeps, token: string): Promise<LinkView> {
  const [r] = await candidateFormDb(deps.db, token).$queryRaw<OpenRow[]>`SELECT * FROM app_rform_open()`;
  if (!r || r.state !== "open") return { state: r?.state === "expired" ? "expired" : "unavailable" };
  return { state: "open", organizationName: r.organization_name!, jobTitle: r.job_title!, formTitle: r.form_title!,
    fields: r.fields as FieldDef[], privacyPath: r.privacy_path!, staged: r.staged ?? [] };
}

export async function openLink(deps: LinkDeps, token: string, ipAddress: string | null): Promise<LinkView> {
  if (!(await allowed(deps, token, ipAddress, "open"))) return { state: "rate_limited" };
  return view(deps, token);
}

// One file per request (design 8). Returns the staged file's id, which the submit lists under its question.
export async function uploadToLink(deps: LinkDeps, token: string, ipAddress: string | null, fieldKey: string, file: Upload): Promise<string> {
  if (!(await allowed(deps, token, ipAddress, "upload"))) throw invalid(RATE_LIMITED_MESSAGE);
  const check = checkEvidence(file, file.bytes);
  if (!check.ok) throw invalid(check.message);
  // Nothing is written to disk for a link that is not open (the database checks again, under its locks).
  const v = await view(deps, token);
  if (v.state !== "open") throw invalid(FORM_DB_MESSAGES[v.state === "expired" ? "form_link_expired" : "form_link_unavailable"]!);
  const key = newStorageKey("screening", deps.now);
  await deps.storage.put(key, file.bytes);
  try {
    return await run(async () => (await candidateFormDb(deps.db, token).$queryRaw<{ id: string }[]>`SELECT app_rform_upload(${fieldKey}, ${key},
      ${check.safeName}, ${check.kind.mimeType}, ${file.bytes.length}::int, ${createHash("sha256").update(file.bytes).digest("hex")})::text AS id`)[0]!.id);
  } catch (e) {
    await deps.storage.remove(key).catch(() => undefined); // anything left behind is swept by the daily job
    throw e;
  }
}

export async function unstageFromLink(deps: LinkDeps, token: string, ipAddress: string | null, stageId: string): Promise<void> {
  if (!(await allowed(deps, token, ipAddress, "upload"))) throw invalid(RATE_LIMITED_MESSAGE);
  if (!/^[0-9a-f-]{36}$/i.test(stageId)) throw invalid("That file was not found. Reload the page.");
  const key = await run(async () => (await candidateFormDb(deps.db, token).$queryRaw<{ key: string }[]>`SELECT app_rform_unstage(${stageId}::uuid) AS key`)[0]!.key);
  await deps.storage.remove(key).catch(() => undefined);
}

export const FILE_EXPIRED_MESSAGE = "A file you added earlier has expired. Remove it and upload it again.";

// Checks the answers with the full rules first (a message per question), then submits; the database checks them again
// against the link's pinned version. Staged files the answers do not use are removed afterwards. Reading the form
// counts as an "open"; only answers that pass the page's own checks use up one of the few submits, so a candidate
// correcting their answers is not locked out.
export async function submitLink(deps: LinkDeps, token: string, ipAddress: string | null, answers: Record<string, unknown>): Promise<LinkSubmitResult> {
  if (!(await allowed(deps, token, ipAddress, "open"))) throw invalid(RATE_LIMITED_MESSAGE);
  const v = await view(deps, token);
  if (v.state !== "open") throw invalid(FORM_DB_MESSAGES[v.state === "expired" ? "form_link_expired" : "form_link_unavailable"]!);
  const counts = Object.fromEntries(Object.entries(answers).map(([k, x]) => [k, Array.isArray(x) ? x.length : 0]));
  const fieldErrors = validateAnswers(v.fields, answers, counts);
  // Uploads are kept for 24 hours; one cleared since the page was opened gets a message under its question.
  const staged = new Set(v.staged.map((f) => `${f.fieldKey}:${f.id}`));
  for (const f of v.fields) {
    const ids = f.type === "FILE_UPLOAD" ? answers[f.key] : undefined;
    if (!fieldErrors[f.key] && Array.isArray(ids) && ids.some((id) => !staged.has(`${f.key}:${String(id)}`))) fieldErrors[f.key] = FILE_EXPIRED_MESSAGE;
  }
  if (Object.keys(fieldErrors).length) return { ok: false, fieldErrors };
  if (!(await allowed(deps, token, ipAddress, "submit"))) throw invalid(RATE_LIMITED_MESSAGE);
  const leftover = await run(async () => (await candidateFormDb(deps.db, token).$queryRaw<{ leftover_keys: string[] }[]>`SELECT * FROM app_rform_submit(${JSON.stringify(answers)}::jsonb, ${PRIVACY_NOTICE_VERSION})`)[0]!.leftover_keys);
  for (const key of leftover ?? []) await deps.storage.remove(key).catch(() => undefined);
  return { ok: true };
}
