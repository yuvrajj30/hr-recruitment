"use client";

import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useActionState, useMemo, useState } from "react";
import { saveFieldsAction } from "@/app/(app)/forms/actions";
import { FormMessage } from "@/components/attendance/form-bits";
import { Button } from "@/components/ui/button";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import {
  CHOICE_TYPES, FIELD_TYPE_LABELS, FIELD_TYPES, type FieldConfig, type FieldDef, type FieldType, FORM_LIMITS, parseFieldDefs, relabelOption, type Review, slugKey, voucherRoleLabel,
  VOUCHER_ROLES, type VoucherRole,
} from "@/lib/forms/fields";
import { EMPTY_FORM_STATE } from "@/lib/recruitment/form-state";

// The builder's field list. Everything is edited in the browser and saved in one go as JSON; the server checks it all
// again (src/lib/forms/fields.ts, then the database). Nothing here decides what is allowed.

type Row = FieldDef & { uid: number; keyEdited: boolean };
const ADDABLE = FIELD_TYPES.filter((t) => t !== "RESUME_UPLOAD");
let nextUid = 1;

function blank(type: FieldType, taken: Set<string>): Row {
  const label = FIELD_TYPE_LABELS[type];
  return {
    uid: nextUid++, keyEdited: false, key: slugKey(label, taken), label, description: null, type, required: false,
    options: CHOICE_TYPES.includes(type) ? [{ key: "option_1", label: "Option 1" }] : null,
    config: type === "RATING" ? { scale: 5 } : type === "FILE_UPLOAD" ? { maxFiles: 1, kinds: ["photo", "pdf"] } : {},
  };
}

const numberOrUndefined = (s: string): number | undefined => (s.trim() === "" || !Number.isFinite(Number(s)) ? undefined : Number(s));

// publishedKeys: field keys used by a published version. Their internal name is fixed (answers are matched by it).
export function FieldEditor({ templateId, initial, voucher, review, readOnly, publishedKeys }: {
  templateId: string; initial: FieldDef[]; voucher: boolean; review: Review; readOnly: boolean; publishedKeys: string[];
}) {
  const [rows, setRows] = useState<Row[]>(() => initial.map((f) => ({ ...f, uid: nextUid++, keyEdited: true })));
  const lockedKeys = useMemo(() => new Set(publishedKeys), [publishedKeys]);
  // Choice keys already saved, per field key: they keep their internal name when their label is edited.
  const savedOptionKeys = useMemo(() => new Map(initial.map((f) => [f.key, new Set((f.options ?? []).map((o) => o.key))])), [initial]);
  const [addType, setAddType] = useState<FieldType>("YES_NO");
  const [dirty, setDirty] = useState(false);
  const [state, action, pending] = useActionState(async (prev: typeof EMPTY_FORM_STATE, fd: FormData) => {
    const result = await saveFieldsAction(prev, fd);
    if (result.done) setDirty(false);
    return result;
  }, EMPTY_FORM_STATE);
  const fields: FieldDef[] = useMemo(() => rows.map((r) => ({ key: r.key, label: r.label, description: r.description, type: r.type, required: r.required, options: r.options, config: r.config })), [rows]);
  const local = useMemo(() => parseFieldDefs(fields), [fields]);
  const errors = { ...(local.ok ? {} : local.errors), ...state.fieldErrors };

  const update = (uid: number, change: (r: Row) => Row) => {
    setRows((rs) => rs.map((r) => (r.uid === uid ? change(r) : r)));
    setDirty(true);
  };
  const setConfig = (uid: number, patch: Partial<FieldConfig>) =>
    update(uid, (r) => {
      const config = { ...r.config, ...patch };
      for (const k of Object.keys(config) as (keyof FieldConfig)[]) if (config[k] === undefined) delete config[k];
      return { ...r, config };
    });
  const move = (i: number, by: number) => {
    setRows((rs) => {
      const j = i + by;
      if (j < 0 || j >= rs.length) return rs;
      const copy = [...rs];
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      return copy;
    });
    setDirty(true);
  };

  return (
    <div className="space-y-4">
      {rows.length === 0 && <p className="text-[13px] text-fg-muted">No fields yet. Add the first one below.</p>}
      <ol className="space-y-3">
        {rows.map((r, i) => {
          const err = errors[`fields.${i}`];
          const id = `fld-${r.uid}`;
          return (
            <li key={r.uid} className={`rounded-lg border bg-surface p-4 ${err ? "border-danger" : "border-border"}`}>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-fg-muted">
                  {i + 1}. {FIELD_TYPE_LABELS[r.type]}
                </p>
                {!readOnly && (
                  <div className="flex gap-1">
                    <Button type="button" size="icon" variant="ghost" aria-label={`Move field ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                      <ArrowUp aria-hidden />
                    </Button>
                    <Button type="button" size="icon" variant="ghost" aria-label={`Move field ${i + 1} down`} disabled={i === rows.length - 1} onClick={() => move(i, 1)}>
                      <ArrowDown aria-hidden />
                    </Button>
                    <Button type="button" size="icon" variant="ghost" aria-label={`Remove field ${i + 1}`} onClick={() => { setRows((rs) => rs.filter((x) => x.uid !== r.uid)); setDirty(true); }}>
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                )}
              </div>
              <fieldset disabled={readOnly} className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`${id}-label`}>{r.type === "SECTION" ? "Heading" : "Question"}</Label>
                  <Input id={`${id}-label`} value={r.label} maxLength={FORM_LIMITS.labelMax}
                    onChange={(e) => {
                      const label = e.target.value;
                      update(r.uid, (x) => ({
                        ...x, label,
                        key: x.keyEdited || lockedKeys.has(x.key) ? x.key : slugKey(label || "field", new Set(rows.filter((o) => o.uid !== x.uid).map((o) => o.key))),
                      }));
                    }} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${id}-key`}>Internal name</Label>
                  <Input id={`${id}-key`} value={r.key} maxLength={40} className="font-mono text-[13px]" readOnly={lockedKeys.has(r.key)}
                    onChange={(e) => update(r.uid, (x) => ({ ...x, key: e.target.value, keyEdited: true }))} />
                  <p className="text-xs text-fg-muted">
                    {lockedKeys.has(r.key) ? "Fixed: a published version uses it, and answers are matched by it." : "Used to keep answers matched across versions."}
                  </p>
                </div>
                {r.type !== "SECTION" && (
                  <label className="flex items-center gap-2 self-center text-[13px] text-fg">
                    <input type="checkbox" checked={r.required} onChange={(e) => update(r.uid, (x) => ({ ...x, required: e.target.checked }))} />
                    Required
                  </label>
                )}
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`${id}-help`}>{r.type === "SECTION" ? "Instruction (optional)" : "Help text (optional)"}</Label>
                  <Textarea id={`${id}-help`} rows={1} value={r.description ?? ""} maxLength={FORM_LIMITS.fieldDescriptionMax}
                    onChange={(e) => update(r.uid, (x) => ({ ...x, description: e.target.value || null }))} />
                </div>
                <TypeSettings row={r} id={id} savedOptionKeys={savedOptionKeys.get(r.key) ?? new Set()} setConfig={(p) => setConfig(r.uid, p)}
                  setOptions={(options) => update(r.uid, (x) => ({ ...x, options }))} />
                {voucher && (
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-role`}>Voucher role</Label>
                    <Select id={`${id}-role`} value={r.config.role ?? ""} onChange={(e) => setConfig(r.uid, { role: (e.target.value || undefined) as VoucherRole | undefined })}>
                      <option value="">None</option>
                      {VOUCHER_ROLES.map((role) => (
                        <option key={role} value={role}>
                          {voucherRoleLabel(role, review)}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
              </fieldset>
              {err && (
                <p role="alert" className="mt-2 text-xs font-medium text-danger">
                  {err}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      {!readOnly && (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor="add-type">Add a field</Label>
              <Select id="add-type" value={addType} onChange={(e) => setAddType(e.target.value as FieldType)}>
                {ADDABLE.map((t) => (
                  <option key={t} value={t}>
                    {FIELD_TYPE_LABELS[t]}
                  </option>
                ))}
              </Select>
            </div>
            <Button type="button" variant="secondary" disabled={rows.length >= FORM_LIMITS.fieldsMax}
              onClick={() => { setRows((rs) => [...rs, blank(addType, new Set(rs.map((x) => x.key)))]); setDirty(true); }}>
              <Plus aria-hidden />
              Add
            </Button>
          </div>
          <form action={action} className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
            <input type="hidden" name="templateId" value={templateId} />
            <input type="hidden" name="fields" value={JSON.stringify(fields)} />
            <Button type="submit" disabled={pending || !local.ok}>
              Save fields
            </Button>
            {dirty && <span className="text-[13px] text-warning">Unsaved changes</span>}
            {!local.ok && <span className="text-[13px] text-danger">{local.errors.fields ?? "Fix the highlighted fields before saving."}</span>}
          </form>
          <FormMessage state={state} />
        </>
      )}
    </div>
  );
}

function TypeSettings({ row: r, id, savedOptionKeys, setConfig, setOptions }: {
  row: Row; id: string; savedOptionKeys: ReadonlySet<string>; setConfig: (p: Partial<FieldConfig>) => void; setOptions: (o: FieldDef["options"]) => void;
}) {
  const c = r.config;
  const num = (label: string, key: "maxLength" | "min" | "max" | "minChoices" | "maxChoices", hint?: string) => (
    <div className="space-y-1">
      <Label htmlFor={`${id}-${key}`}>{label}</Label>
      <Input id={`${id}-${key}`} type="number" value={c[key] ?? ""} onChange={(e) => setConfig({ [key]: numberOrUndefined(e.target.value) })} />
      {hint && <p className="text-xs text-fg-muted">{hint}</p>}
    </div>
  );
  switch (r.type) {
    case "SHORT_TEXT":
      return num("Length limit (optional)", "maxLength", `Up to ${FORM_LIMITS.shortTextMax}.`);
    case "LONG_TEXT":
      return num("Length limit (optional)", "maxLength", `Up to ${FORM_LIMITS.longTextMax}.`);
    case "NUMBER":
      return (
        <>
          {num("Minimum (optional)", "min")}
          {num("Maximum (optional)", "max")}
          <label className="flex items-center gap-2 text-[13px] text-fg">
            <input type="checkbox" checked={c.integer === true} onChange={(e) => setConfig({ integer: e.target.checked || undefined })} />
            Whole numbers only
          </label>
        </>
      );
    case "DATE":
      return (
        <>
          {(["minDate", "maxDate"] as const).map((k) => (
            <div key={k} className="space-y-1">
              <Label htmlFor={`${id}-${k}`}>{k === "minDate" ? "Earliest date (optional)" : "Latest date (optional)"}</Label>
              <Input id={`${id}-${k}`} type="date" value={c[k] ?? ""} onChange={(e) => setConfig({ [k]: e.target.value || undefined })} />
            </div>
          ))}
        </>
      );
    case "RATING":
      return (
        <div className="space-y-1">
          <Label htmlFor={`${id}-scale`}>Scale</Label>
          <Select id={`${id}-scale`} value={String(c.scale ?? 5)} onChange={(e) => setConfig({ scale: Number(e.target.value) })}>
            {[3, 4, 5, 6, 7, 8, 9, 10].map((s) => (
              <option key={s} value={s}>
                1 to {s}
              </option>
            ))}
          </Select>
        </div>
      );
    case "FILE_UPLOAD":
      return (
        <>
          <div className="space-y-1">
            <Label htmlFor={`${id}-maxFiles`}>Files allowed</Label>
            <Select id={`${id}-maxFiles`} value={String(c.maxFiles ?? 1)} onChange={(e) => setConfig({ maxFiles: Number(e.target.value) })}>
              {[1, 2, 3].map((n) => (
                <option key={n} value={n}>
                  Up to {n}
                </option>
              ))}
            </Select>
          </div>
          <div className="flex items-center gap-4 text-[13px] text-fg">
            {(["photo", "pdf"] as const).map((k) => (
              <label key={k} className="flex items-center gap-2">
                <input type="checkbox" checked={(c.kinds ?? []).includes(k)}
                  onChange={(e) => setConfig({ kinds: e.target.checked ? [...new Set([...(c.kinds ?? []), k])] : (c.kinds ?? []).filter((x) => x !== k) })} />
                {k === "photo" ? "Photos" : "PDF"}
              </label>
            ))}
          </div>
        </>
      );
    case "DROPDOWN":
    case "RADIO":
    case "CHECKBOXES":
      return (
        <div className="space-y-2 sm:col-span-2">
          <p className="text-[13px] font-medium text-fg">Choices</p>
          {(r.options ?? []).map((o, j) => (
            <div key={j} className="flex gap-2">
              <Input aria-label={`Choice ${j + 1}`} value={o.label} maxLength={FORM_LIMITS.optionLabelMax}
                onChange={(e) => setOptions(relabelOption(r.options ?? [], j, e.target.value, savedOptionKeys))} />
              <Button type="button" size="icon" variant="ghost" aria-label={`Remove choice ${j + 1}`} disabled={(r.options ?? []).length <= 1}
                onClick={() => setOptions((r.options ?? []).filter((_, k) => k !== j))}>
                <Trash2 aria-hidden />
              </Button>
            </div>
          ))}
          <Button type="button" size="sm" variant="ghost" disabled={(r.options ?? []).length >= FORM_LIMITS.optionsMax}
            onClick={() => {
              const options = r.options ?? [];
              const label = `Option ${options.length + 1}`;
              setOptions([...options, { label, key: slugKey(label, new Set(options.map((x) => x.key))) }]);
            }}>
            <Plus aria-hidden />
            Add a choice
          </Button>
          {r.type === "CHECKBOXES" && (
            <div className="grid gap-3 sm:grid-cols-2">
              {num("At least (optional)", "minChoices")}
              {num("At most (optional)", "maxChoices")}
            </div>
          )}
        </div>
      );
    default:
      return null;
  }
}
