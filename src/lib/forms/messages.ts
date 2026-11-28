// Form Builder: the database's refusal codes (raised by the app_form_* functions, migration
// 20261128000100_form_builder_definitions) and the messages people see. Only PostgreSQL's own message is matched.

export const FORM_DB_MESSAGES: Record<string, string> = {
  not_found: "That form was not found. It may have been deleted.",
  form_family_not_available: "Recruitment forms are not available yet. Choose an internal form.",
  form_archived: "This form is archived. Restore it before changing it.",
  form_not_archived: "This form is not archived.",
  form_published_cannot_delete: "A form that has been published cannot be deleted, because its versions are kept. Archive it instead.",
  form_no_fields: "Add at least one question before publishing.",
  form_too_many_fields: "A form can have at most 60 fields.",
  form_too_many_file_fields: "A form can have at most 5 file fields.",
  form_bad_field: "One of the fields is not valid. Check the fields and try again.",
  form_duplicate_key: "Two fields have the same internal name.",
  form_key_type_changed: "A field's type cannot change once it has been published. Add a new field instead.",
  form_voucher_fields_missing: "A voucher form needs one required field for each of: amount, date spent, what it was for, category and receipt.",
  form_field_not_allowed: "Résumé uploads belong to recruitment forms. Use a photo or PDF field instead.",
  form_title_invalid: "Enter a title of up to 120 characters.",
  form_bad_option: "A choice field needs between 1 and 30 choices, each with a label.",
  form_bad_config: "One of the fields has settings that do not fit its type. Check the fields and try again.",
  form_too_large: "This form is too large to save. Shorten some labels, help texts or choices.",
  form_answers_too_large: "These answers are too long to save. Shorten some of them.",
  form_bad_answers: "The answers could not be read. Reload the page and try again.",
  form_bad_settings: "These form settings do not fit together. Only voucher forms are approved, and vouchers are always started by staff.",
};

const CODES = Object.keys(FORM_DB_MESSAGES).sort((a, b) => b.length - a.length);

export function formRefusal(message: string): string | null {
  for (const code of CODES) if (new RegExp(`\\b${code}\\b`).test(message)) return code;
  return null;
}
