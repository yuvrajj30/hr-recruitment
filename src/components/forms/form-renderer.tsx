"use client";

import { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { answerInputText, type FieldDef, FORM_LIMITS, validateAnswer } from "@/lib/forms/fields";

// Shows a form the way the person filling it in will see it. In "preview" mode nothing is sent anywhere: "Check answers"
// only runs the same answer rules the server will use. (Later steps add the mode that submits.)

type Answers = Record<string, unknown>;

export function FormRenderer({ fields, mode }: { fields: FieldDef[]; mode: "preview" }) {
  const [answers, setAnswers] = useState<Answers>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [checked, setChecked] = useState(false);
  const set = (key: string, value: unknown) => {
    setAnswers((a) => ({ ...a, [key]: value }));
    if (checked) setErrors((e) => ({ ...e, [key]: "" }));
  };
  const check = () => {
    const next: Record<string, string> = {};
    for (const f of fields) {
      // Uploads are switched off in the preview, so file fields are not checked here.
      if (mode === "preview" && (f.type === "FILE_UPLOAD" || f.type === "RESUME_UPLOAD")) continue;
      const msg = validateAnswer(f, answers[f.key]);
      if (msg) next[f.key] = msg;
    }
    setErrors(next);
    setChecked(true);
  };
  const problems = Object.values(errors).filter(Boolean).length;

  return (
    <div className="space-y-5">
      {fields.map((f) => {
        const id = `ans-${f.key}`;
        const err = errors[f.key];
        if (f.type === "SECTION") {
          return (
            <div key={f.key} className="border-b border-border pb-2 pt-2">
              <h3 className="text-sm font-semibold text-fg">{f.label}</h3>
              {f.description && <p className="mt-0.5 text-[13px] text-fg-muted">{f.description}</p>}
            </div>
          );
        }
        return (
          <div key={f.key} className="space-y-1.5">
            <Label htmlFor={id}>
              {f.label}
              {f.required && <span className="ml-0.5 text-danger" aria-hidden>*</span>}
              {f.required && <span className="sr-only"> (required)</span>}
            </Label>
            {f.description && <p className="text-xs text-fg-muted">{f.description}</p>}
            <Answer field={f} id={id} value={answers[f.key]} onChange={(v) => set(f.key, v)} invalid={Boolean(err)} />
            {err && <p className="text-xs font-medium text-danger">{err}</p>}
          </div>
        );
      })}
      {mode === "preview" && (
        <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
          <Button type="button" variant="secondary" onClick={check}>
            Check answers
          </Button>
          {checked && (problems ? <Alert tone="danger">{problems} answer{problems === 1 ? " needs" : "s need"} attention.</Alert> : <Alert tone="success">All answers are fine. (Nothing was saved.)</Alert>)}
        </div>
      )}
    </div>
  );
}

export function Answer({ field: f, id, value, onChange, invalid }: { field: FieldDef; id: string; value: unknown; onChange: (v: unknown) => void; invalid: boolean }) {
  const text = answerInputText(value);
  const common = { id, "aria-invalid": invalid || undefined };
  switch (f.type) {
    case "SHORT_TEXT":
      return <Input {...common} value={text} maxLength={f.config.maxLength ?? FORM_LIMITS.shortTextMax} onChange={(e) => onChange(e.target.value)} />;
    case "LONG_TEXT":
      return <Textarea {...common} rows={4} value={text} maxLength={f.config.maxLength ?? FORM_LIMITS.longTextMax} onChange={(e) => onChange(e.target.value)} />;
    case "EMAIL":
      return <Input {...common} type="email" value={text} onChange={(e) => onChange(e.target.value)} />;
    case "PHONE":
      return <Input {...common} type="tel" value={text} onChange={(e) => onChange(e.target.value)} />;
    case "URL":
      return <Input {...common} type="url" placeholder="https://" value={text} onChange={(e) => onChange(e.target.value)} />;
    case "NUMBER":
      return <Input {...common} type="number" value={text} min={f.config.min} max={f.config.max} onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} />;
    case "AMOUNT":
      return (
        <div className="flex items-center gap-2">
          <span className="text-sm text-fg-muted" aria-hidden>₹</span>
          <Input {...common} inputMode="decimal" placeholder="0.00" value={text} onChange={(e) => onChange(e.target.value)} className="max-w-48" />
        </div>
      );
    case "DATE":
      return <Input {...common} type="date" value={text} min={f.config.minDate} max={f.config.maxDate} onChange={(e) => onChange(e.target.value)} className="max-w-48" />;
    case "YES_NO":
      return (
        <div role="radiogroup" aria-labelledby={id} className="flex gap-4 text-[13px] text-fg">
          {[true, false].map((b) => (
            <label key={String(b)} className="flex items-center gap-2">
              <input type="radio" name={id} checked={value === b} onChange={() => onChange(b)} />
              {b ? "Yes" : "No"}
            </label>
          ))}
        </div>
      );
    case "DROPDOWN":
      return (
        <Select {...common} value={text} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">Choose…</option>
          {(f.options ?? []).map((o) => (
            <option key={o.key} value={o.key}>
              {o.label}
            </option>
          ))}
        </Select>
      );
    case "RADIO":
      return (
        <div className="space-y-1.5 text-[13px] text-fg">
          {(f.options ?? []).map((o) => (
            <label key={o.key} className="flex items-center gap-2">
              <input type="radio" name={id} checked={value === o.key} onChange={() => onChange(o.key)} />
              {o.label}
            </label>
          ))}
        </div>
      );
    case "CHECKBOXES": {
      const chosen = Array.isArray(value) ? (value as string[]) : [];
      return (
        <div className="space-y-1.5 text-[13px] text-fg">
          {(f.options ?? []).map((o) => (
            <label key={o.key} className="flex items-center gap-2">
              <input type="checkbox" checked={chosen.includes(o.key)} onChange={(e) => onChange(e.target.checked ? [...chosen, o.key] : chosen.filter((x) => x !== o.key))} />
              {o.label}
            </label>
          ))}
        </div>
      );
    }
    case "RATING": {
      const scale = f.config.scale ?? FORM_LIMITS.ratingDefault;
      return (
        <div role="radiogroup" className="flex flex-wrap gap-1.5">
          {Array.from({ length: scale }, (_, i) => i + 1).map((n) => (
            <button key={n} type="button" role="radio" aria-checked={value === n} onClick={() => onChange(n)}
              className={`size-9 rounded-md border text-sm font-medium ${value === n ? "border-accent bg-accent-soft text-accent-fg" : "border-border-strong text-fg hover:bg-surface-muted"}`}>
              {n}
            </button>
          ))}
        </div>
      );
    }
    case "FILE_UPLOAD":
    case "RESUME_UPLOAD":
      return (
        <p className="rounded-md border border-dashed border-border-strong px-3 py-2 text-[13px] text-fg-muted">
          {f.config.kinds?.length === 1 ? (f.config.kinds[0] === "photo" ? "Photo" : "PDF") : "Photo or PDF"}, up to {f.config.maxFiles ?? 1} file
          {(f.config.maxFiles ?? 1) === 1 ? "" : "s"}. (Uploads are switched off in the preview.)
        </p>
      );
    case "SECTION":
      return null;
  }
}
