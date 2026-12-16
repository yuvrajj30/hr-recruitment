# Candidate privacy notice: proposed wording changes (17 Dec 2026)

For the owner and the legal reviewer. The notice now in the application is version `2026-12-2`
(`src/app/careers/[orgSlug]/privacy/page.tsx`). **Nothing on that page has been changed.** Every factual sentence was
compared with what the software does; these are the sentences that promise more, or say less, than is true. `{who}` is
the organisation's name.

| # | Section | Now | Proposed | Why |
| --- | --- | --- | --- | --- |
| P1 | What we collect | "we do not record your IP address or browser when you apply" | "We do not record your IP address or browser when you apply. To stop misuse we keep a coded fingerprint of your connection's address and of your email address; a daily clean-up deletes it, usually within about a day." | The fingerprints exist. Until 17 Dec they were deleted only when the next person applied; the daily job now deletes them (migration `20261217000000_apply_rate_rows_daily_delete`) |
| P2 | What we collect | "Notes {who}'s HR staff add while considering your application." | "Notes {who}'s HR staff add while considering your application, the decision made and the reasons for it. If you are interviewed: the date, time, place or meeting link, and the instructions sent to you." | Decision reasons and interview arrangements are stored but not mentioned |
| P3 | Why we use it | "Only to consider you for the job you applied for and to contact you about it." | "To consider you for the job you applied for, and for other jobs at {who} while your details are kept, and to contact you about them. HR may use your phone number to notice that the same person applied twice." | HR sees all of a person's applications together, and the app points out a matching phone number |
| P4 | How long we keep it | "Copies in security backups are deleted within a further 30 days." | Add: "If our backups stop working, the last good backup is kept until they work again." | The newest verified backup is kept on purpose (owner's decision, 21 Nov) |
| P5 | How long we keep it | "... with nothing that identifies you." | "... They no longer hold your name, contact details, resume or any notes. Your application reference number and a log of the actions taken on the application stay; someone who knows your reference number could still find that record." | The reference number, dates, stages, interview times, decision outcome and the action log remain |
| P6 | How long we keep it | "any yes/no answers to screening questions" | "any yes/no answers and ratings in screening questions" | Ratings are kept as well |
| P7 | How long we keep it | "{months} months after your last application with {who} was closed" | No change needed, but it depends on people: an application nobody closes is kept without limit | HR must close applications |
| P8 | How long we keep it | "If you are hired, your details become part of your employee records." | "If you are hired, your application stays with {who} while you work there, and HR uses your details to set up your employee record. Ask {who} if you want it corrected or removed." | Nothing is transferred; the candidate record is kept, including interview feedback, and is not removed automatically |
| P9 | Your choices | "correct anything that is wrong" | Keep. It needs a way to do it: see below | HR has no screen to correct a candidate's details |

## Questions for the reviewer

1. Is keeping a hired person's interview feedback for as long as they work there acceptable, or must it have an end date?
2. Is the Data Protection Board of India the right body to name, and is it taking complaints?
3. Must the notice name the hosting, email and backup providers, or the country of the server?
4. May the reference number stay after removal (P5), or should it be removed as well?

## What the owner must arrange (the software cannot)

- A contact address that someone reads, and a person who answers requests within a fixed time.
- **Corrections (P9).** Until there is a screen for it, a wrong email, phone number or name can only be corrected by
  removing the candidate and having them apply again. A "correct details" form for HR is the recommended next piece of
  work, because the notice already promises it.
- An agreement with each organisation that uses the system, if others ever do ("on its behalf").

After the wording is approved: change the page, and raise `PRIVACY_NOTICE_VERSION` in
`src/lib/recruitment/privacy-rules.ts`, so each application records the version it was made under.
