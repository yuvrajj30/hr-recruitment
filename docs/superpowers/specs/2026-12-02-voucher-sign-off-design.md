# Voucher sign-off (Form Builder step 3b): short design

Date: 2 Dec 2026. It builds on step 3 (vouchers, commit cecf96e), on branch milestone-6-step3.

## Why

Cafés use vouchers for two different things.

- **Payment vouchers:** money goes out, and someone must pay it. Examples are petty cash expenses, staff advances and cash paid to a vendor. Step 3 built this: raise → approve → pay.
- **Sign-off vouchers:** nobody is paid. Someone with authority confirms that something happened, and their sign-off ends the voucher. Examples:
  - stock transfer or kitchen issue between store, central kitchen and outlets (confirming the goods' path);
  - wastage or spoilage;
  - complimentary or staff meals;
  - cash handover or shortage at shift end;
  - damage or breakage.

Today every voucher must have an amount and a date spent, and it waits in "To pay" after approval. Sign-off vouchers would get stuck there for ever.

## Goals

- Each voucher form says whether it **needs payment**. A sign-off form ends at **Signed off**.
- Sign-off vouchers keep every step 3 rule:
  - VCH number;
  - nobody signs their own voucher, using the same self-dealing identities;
  - the decision is bound to the revision;
  - history is append-only;
  - files can be attached;
  - changes can be requested, and the voucher can be rejected or cancelled while it waits.
- The "signature" is the sign-off record: who signed, when, and which revision of the answers. It is shown on the voucher as "Signed off by X on <date and time>".

## Non-goals (not now)

- Drawn or scanned signatures.
- Approval limits by amount, such as a manager up to ₹X and the owner above.
- Outlet staff who are not HR Managers signing. Signers stay the holders of `voucher:approve` (Super Admin and HR Manager), as in step 3. Letting a receiving outlet's supervisor sign would need a new permission scope; that is a separate decision.
- Changing payment vouchers in any way.

## Approach (owner picked A)

- **A. A setting on each voucher form: "Needs payment" yes or no.** Chosen. It reuses all of step 3: one migration and small screen changes.
- B. A separate form kind for sign-offs. Rejected: it duplicates the approval system.
- C. Reuse HR-review general forms. Rejected: only HR reviews them, and they get no VCH number and no self-signing rule.

## How it works

- **The form setting.**
  - A voucher form gets "Needs payment", which defaults to yes so that existing forms keep working.
  - It is chosen in the form's settings and saved on the template.
  - When a voucher is **started**, the value is copied onto that voucher. Changing the form later never changes vouchers already in flight.
- **Required questions.**
  - Payment forms are unchanged: amount, date spent, what it was for, category and receipt, all required.
  - Sign-off forms require only "what it was for". Amount, date, category and receipt may be added, as required or optional questions. When an amount is present it is still read into the record and shown, for example as the value of wasted stock.
  - The date role is labelled "Date" on sign-off forms instead of "Date spent".
  - The database's publish check follows the same rule as the app.
- **The lifecycle of a sign-off voucher:**
  - raise → Waiting for sign-off → Signed off (final);
  - it can also be rejected, sent back for changes, or cancelled while waiting.
  - In the database it reuses the APPROVED status. Its final-ness and labels come from the voucher's needs-payment flag, so no new status is needed.
  - Marking it paid is refused. HR cannot cancel it once signed off.
- **Screens.**
  - The /vouchers queue puts signed-off vouchers under "Done", never under "To pay".
  - Buttons read "Sign off" instead of "Approve".
  - The voucher shows "Signed off by …".
  - The form editor shows the "Needs payment" switch for voucher forms.
- **Notifications.** "Voucher VCH-… signed off". The amount is shown only when there is one.

## Left to the builder

- The exact column names: one on the template, one on the submission, with a CHECK that it is set only for vouchers.
- How check_voucher_revision and voucher_amount_text handle a voucher without an amount.
- Test layout: DB tests for the lifecycle, the refusals and the publish rule; pure tests for labels and the queue split; a browser check of a wastage voucher.
- Ask the owner before applying the migration to the TEST DB. The real DB is untouched.
