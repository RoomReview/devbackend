# RoomReview implementation TODO

## 1. Partial borough and postcode search

- [x] Keep case-insensitive borough matching and exact postcode navigation on the homepage. Send partial postcodes to the postcode results page.
- [x] Filter the full postcode before sorting and pagination. Support both compact and spaced stored codes and preserve the existing outward-code filter for API callers.
- [ ] Run the search against the seeded QA database with `Cam`, `NW1`, `NW1 6`, `nw16`, and the exact postcode `NW1 6XE`.

## 2. Borough report paywall

- [x] Replace the borough page's public PDF link with a choice between using the report allowance and buying for £4.50.
- [x] Extend report orders, checkout, generation, and My reports to support borough-only reports. Enforce ownership and entitlement on the server, including at the old PDF URL. Repeat downloads of an unlocked report reuse its entitlement.
- [x] Confirmed pricing matches postcode reports at £4.50 or one report from the subscription allowance.
- [x] Verify signed-out and owner-only download paths, repeat downloads, concurrent allowance deduction, checkout price and reuse, and signed webhook settlement in local tests with Stripe mocked.

## 3. Score calculation and methodology

- [x] Use Safety 20%, Affordability 20%, Transport 18%, Amenities 16%, Health 13%, and Education 13%.
- [x] Use an explicit `transportScore` from 0 to 100. Transport observations stay separate from the score. Align buyer and investor web reports and PDFs, the borough PDF, and the score summary PDF.
- [x] Reweight available categories proportionally. Use a baseline only when all categories are missing so the six category weights account for the entire score. Keep the 55% borough / 45% postcode calculation and preserve the methodology of saved reports.
- [x] Verify all six weights, the score preview and saved report, the web methodology, and current and legacy PDF output.

## 4. Admin location metrics

- [x] Add a dedicated Location scores screen with borough and postcode lookup, six editable inputs, and a score preview.
- [x] Validate and audit edits on the server. Preserve source metrics and reject saves from stale edits.
- [x] Add an accessible info button and modal that explain weights, input ranges and direction, missing inputs, and combined scores.
- [x] Verify permissions, search, the methodology modal, the score preview, audited saves, stale revisions, and updated scores in newly generated reports.

## 5. Self-service subscriptions

- [x] Add Pause, Resume, Schedule cancellation, and Undo scheduled cancellation in Account. Show status and effective dates.
- [x] Add a subscription-owner billing endpoint, persist lifecycle dates, and reconcile from Stripe when subscription webhooks arrive.
- [x] Start cancellation at 00:00 UTC on the selected future date. Pause future collection, the cycle allowance and team seats immediately. Resume collection on the normal schedule and restore any remaining allowance for the current paid cycle. Preserve team memberships and already unlocked reports.
- [x] Verify owner access, allowance and seat changes, pause and resume, cancellation, and signed webhook reconciliation against local PostgreSQL with Stripe requests mocked.

## 6. Admin promo codes

- [x] Add a dedicated Promo codes screen to list, create, activate and deactivate codes, and manage eligible email addresses.
- [x] Save first-payment percentage discounts and import the existing configured 50% campaign once per code during rollout.
- [x] Validate eligibility when a code is entered and again at Checkout. Record one redemption per account after payment succeeds and use a Stripe discount that applies to the first invoice only.
- [x] Verify admin changes, legacy import, Checkout reuse, payment and renewal webhooks with local PostgreSQL and mocked Stripe calls, plus the promo manager in the browser.

Update the QA runbook and client demo once the corresponding flows are verified.
