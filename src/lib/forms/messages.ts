// Form Builder: the database's refusal codes (raised by the app_form_* functions, migration
// 20261128000100_form_builder_definitions) and the messages people see. Only PostgreSQL's own message is matched.

export const FORM_DB_MESSAGES: Record<string, string> = {
  not_found: "That form was not found. It may have been deleted.",
  form_family_not_available: "This kind of recruitment form is not available yet. Choose a screening form or an internal form.",
  form_sensitive_question: "Candidate forms can't ask about date of birth, identity numbers or health.",
  form_archived: "This form is archived. Restore it before changing it.",
  form_not_archived: "This form is not archived.",
  form_published_cannot_delete: "A form that has been published cannot be deleted, because its versions are kept. Archive it instead.",
  form_no_fields: "Add at least one question before publishing.",
  form_too_many_fields: "A form can have at most 60 fields.",
  form_too_many_file_fields: "A form can have at most 5 file fields.",
  form_bad_field: "One of the fields is not valid. Check the fields and try again.",
  form_duplicate_key: "Two fields have the same internal name.",
  form_key_type_changed: "A field's type cannot change once it has been published. Add a new field instead.",
  form_voucher_fields_missing: "A payment voucher form needs one required field for each of: amount, date spent, what it was for, category and receipt. A sign-off voucher form needs a required “what it was for” field.",
  voucher_mode_locked: "This voucher form is published, so whether it needs payment can no longer change. Make a new form instead.",
  voucher_mode_fixed: "Whether this voucher is paid was fixed when it was started.",
  form_field_not_allowed: "That kind of question is not allowed on this form. Candidate forms can't have ratings, amounts or résumé uploads, and internal forms can't have résumé uploads.",
  form_title_invalid: "Enter a title of up to 120 characters.",
  form_bad_option: "A choice field needs between 1 and 30 choices, each with a label.",
  form_bad_config: "One of the fields has settings that do not fit its type. Check the fields and try again.",
  form_too_large: "This form is too large to save. Shorten some labels, help texts or choices.",
  form_answers_too_large: "These answers are too long to save. Shorten some of them.",
  form_bad_answers: "The answers could not be read. Reload the page and try again.",
  // Internal forms (step 2: audits, supervision checks, general forms; migrations 20261129000300 and 20261129000400).
  // Vouchers (step 3; migrations 20261130000200 and 20261130000300).
  own_voucher: "You cannot decide or pay a voucher you raised or that is your own expense. Another approver must do it.",
  employee_has_login: "That employee has a login, so they raise their own vouchers.",
  voucher_bad_payment: "Enter the date it was paid (today or earlier) and a payment reference of up to 100 characters.",
  voucher_amount_mismatch: "The amount or date does not match the answers. Reload the page and try again.",
  form_review_locked: "Work has already started on this form, so whether HR reviews it can no longer change. Make a new form instead.",
  form_voucher_not_available: "Vouchers are not available yet.",
  form_not_published: "This form is not published, so no new work can start on it.",
  form_not_assignable: "This form is not started that way. HR assigns some forms; staff start others themselves.",
  form_bad_subject: "Choose what the form is about: an outlet for an audit, an employee for a supervision check.",
  employee_no_login: "That employee has no active login, so they cannot fill in forms.",
  employee_not_active: "That employee is no longer active.",
  outlet_not_active: "That outlet is closed.",
  form_not_yours: "Only the person filling in this form can change or submit it.",
  form_not_editable: "This form can no longer be changed.",
  form_bad_transition: "This form has moved on. Reload the page to see where it stands.",
  stale_revision: "This changed since you opened it. Reload the page and try again.",
  form_answer_invalid: "Some answers need attention. Check the answers and try again.",
  form_file_not_allowed: "That kind of file is not allowed for this question.",
  form_bad_file: "That file could not be stored. Choose it again.",
  form_files_too_many: "This question already has the most files it can hold. Remove one first.",
  form_files_too_large: "A form can hold at most 15 MB of files. Use smaller photos.",
  filler_unavailable: "You can no longer submit this form. Ask HR to reassign it.",
  form_filler_is_subject: "A supervision check cannot be filled in by the person it is about. Choose someone else.",
  own_form: "You cannot review a form you filled in, or a check about yourself. Another reviewer must do it.",
  reason_required: "Give a reason.",
  text_too_long: "Keep it to 1000 characters.",
  // Candidate screening links (step 4; migrations 20261204000200 and 20261204000300).
  form_link_unavailable: "This link isn't available. It may have been used already, cancelled or expired. Ask the company for a new link if you still need one.",
  form_link_expired: "This link has expired. Ask the company for a new link if you still need one.",
  form_link_used: "This form has already been submitted. Thank you.",
  application_closed: "This application is closed, so screening forms can no longer be sent or filled in.",
  candidate_removed: "This candidate's personal data has been removed.",
  form_file_kind: "That kind of file is not allowed for this question.",
  form_file_limit: "That file goes over a limit: 5 MB per file, the number of files the question allows, and 15 MB for the whole form. Remove a file first.",
  form_bad_link: "Choose how many days the link stays open: 1 to 30.",
  form_bad_settings: "These form settings do not fit together. Only voucher forms are approved, vouchers are always started by staff, an outlet audit is about an outlet, and a supervision check is about an employee.",
};

const CODES = Object.keys(FORM_DB_MESSAGES).sort((a, b) => b.length - a.length);

export function formRefusal(message: string): string | null {
  for (const code of CODES) if (new RegExp(`\\b${code}\\b`).test(message)) return code;
  return null;
}
