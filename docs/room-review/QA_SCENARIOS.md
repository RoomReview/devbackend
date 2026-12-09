# RoomReview QA scenarios

Use the running environment from the [QA setup runbook](QA_RUNBOOK.md). Mark each scenario `PASS`, `FAIL` or `BLOCKED` and capture the requested evidence.

## 2. End-to-end scenarios

### Test links and credentials

| Area | Open |
| --- | --- |
| Search and reports | [Homepage](http://localhost:3000/), [Camden](http://localhost:3000/borough/camden), [NW1 6XE](http://localhost:3000/postcode/nw1-6xe), [NW1 2DB](http://localhost:3000/postcode/nw1-2db), [Generate a Report](http://localhost:3000/report) |
| Billing | [Pricing](http://localhost:3000/pricing), [£4.50 report form](http://localhost:3000/report?purchase=one-off#form), [Account](http://localhost:3000/account), [Admin](http://localhost:3000/admin) |
| Articles | [Blog](http://localhost:3000/blog), [Classic WordPress fixture](http://localhost:3000/blog/qa-wordpress-article), [Gutenberg fixture](http://localhost:3000/blog/qa-wordpress-blocks) |
| Sign-in | [Login](http://localhost:3000/login) |

These are the accounts for the prepared local run `01`. If you seeded a new run, replace `01` with its run number. Use the shared password from `%LOCALAPPDATA%\RoomReview\qa-prep\test-account-password.txt` for the prepared run, or the password you entered during setup for a run you seeded yourself.

| Use | Email |
| --- | --- |
| Individual Agent | `qa-individual-01@example.test` |
| Professional Agent | `qa-professional-01@example.test` |
| Small Team | `qa-small-team-01@example.test` |
| Branch | `qa-branch-01@example.test` |
| Eligible promo account | `qa-promo-01@example.test` |
| One-off buyer and ineligible promo check | `qa-buyer-01@example.test` |
| Team invitation recipient | `qa-member-01@example.test` |
| Article editor and bonus credit admin | `roomrevievsuperpuperadmin@roomreview.co.uk` |

| Stripe Sandbox input | Value |
| --- | --- |
| Successful payment | `4242 4242 4242 4242` |
| Declined payment | `4000 0000 0000 0002` |
| Expiry and CVC | `12/34` and `123` |
| First-payment promo code | `ROOMREVIEW-QA50` |

Use a private window or a separate browser profile when switching accounts. For the team invitation, open the latest matching message in `%TEMP%\roomreview-qa-mail-capture.ndjson` and use its link in the member's browser profile.

### 01 · Plans, allowances and the £4.50 report

| Plan | Monthly price | Reports per cycle | Total users | Seats excluding the owner |
| --- | ---: | ---: | ---: | ---: |
| Individual Agent | £35 | 10 | 1 | 0 |
| Professional Agent | £75 | 25 | 3 | 2 |
| Small Team | £149 | 50 | 5 | 4 |
| Branch | £249 | 100 | 10 | 9 |

1. Open `/pricing` while signed out. Check all four cards against the table, the note about unused subscription reports expiring at the end of the cycle and the £4.50 purchase option. Capture `01a-pricing.png`.
2. Buy each plan with its corresponding account. Check the GBP amount in Stripe, then verify the active plan, allowance, remaining reports and renewal date in `/account`. Open team management and check the number of seats excluding the owner. For Professional, invite `qa-member-01@example.test` (substitute your run number) and confirm the invitation and subsequent membership use the same single seat. Capture `01b-<plan>-account.png` and `01c-team.png`.
3. Grant the team owner two bonus reports through `/admin`. Sign in as the owner, generate one report and capture the remaining balance and renewal date. After a paid renewal, expect the new full allowance, both bonus reports and continued access to the previously downloaded report. Capture `01d-before-renewal.png`, `01e-renewal-invoice.png` and `01f-after-renewal.png`. See the renewal instructions in scenario 02.
4. As `buyer`, start a one-off purchase from `/pricing`, select `NW1 6XE` and check that Stripe shows a one-time **£4.50** charge. Go back from Stripe or try the decline card and verify that the PDF remains locked. Resume with the successful card. After payment confirmation, wait for the report to become ready, download the PDF and reopen the report from `/account` after refreshing. Capture `01g-one-off-checkout.png`, `01h-unpaid.png` and `01i-paid-report.png`.

### 02 · First-payment promo code

1. As `promo`, start **Individual Agent** checkout with the code field empty. Expect **£35**. Capture `02a-no-auto-discount.png` and go back before paying.
2. Try an invalid code and verify that checkout does not proceed. Enter `ROOMREVIEW-QA50` as `promo`, verify **£17.50** and pay. Capture `02b-first-invoice.png`. Repeat the code check with a fresh account outside the allowlist and capture `02c-ineligible.png`. If the field is hidden, capture that screen and verify that the checkout shows the full price.
3. Verify that the second paid invoice for the same sandbox subscription is **£35**. Capture `02d-renewal-invoice.png` with the date and amount. [Stripe Test Clocks](https://docs.stripe.com/billing/testing/test-clocks/simulate-subscriptions)

**Renewal procedure.** Open the subscription in Stripe Sandbox and select **Run simulation** if available. Advance to the next billing period and wait for the second invoice to be paid and `invoice.paid` delivery to return `2xx`. Verify the invoice amount in Stripe. For the RoomReview balance, open `/account` once the new billing period has started according to the database clock. Stripe Test Clock advances Stripe time only. If Stripe cannot simulate that subscription or the new period is still in the future for the app, mark the affected check `BLOCKED` and attach the evidence you have. The check requires the invoice from the original subscription.

### 03 · Edit and reformat published articles

1. As `editor`, open `/blog`. Create a draft with a heading, list, link and image. Preview and publish it. Save the URL and capture `03a-published-before.png`.
2. Open **Edit** on the published article. Change a heading, a list and the image size or alignment. Save, open the original URL in a guest tab and refresh. Verify that the article is still published at the same URL, the edits are visible and the text and images fit a viewport about 390 px wide. Capture `03b-edit.png`, `03c-after.png` and `03d-mobile.png`.
3. Create a separate draft and attach a two-page PDF with a recognisable layout. Compare page order and layout against the original in preview and after publication. Edit the article title and verify that the attachment persists. To test a layout change, replace the original PDF. Capture `03e-pdf-preview.png` and `03f-pdf-published.png`.
4. Open `/blog/qa-wordpress-article` and `/blog/qa-wordpress-blocks` on the same backend. Edit the classic and Gutenberg fixtures, save and refresh to confirm the formatting persists. Capture `03g-wordpress.png`. The fixture keeps edits until the backend restarts.

### 04 · Borough page

Search for `Camden` from the homepage and open the result. Verify that the borough page shows a RoomReview Score out of 100 and a **Download Report** button near the top. Download and open the PDF. Confirm the borough name, score and category breakdown. Capture `04a-borough.png` and `04b-borough-pdf.png`.

### 05 · Report page

Open `/report` at the top of the page with no `#form` fragment. Verify that **Generate a Report** is the first section under the page title. Capture `05-report-first-section.png`.

### 06 · Postcode pages

Open `/postcode/nw1-6xe`, click **Generate a Report** and verify that `NW1 6XE` is prefilled. Capture `06a-postcode-cta.png` and `06b-prefilled-report.png`. Repeat at `/postcode/nw1-2db` and verify that the form prefills `NW1 2DB`.

### 07 · Homepage search

Use the main search bar on `/` to submit `Camden`, `nw16xe` and `NW1` separately. Expect the Camden borough page, the `NW1 6XE` detail page and the filtered list for `NW1`, respectively. Capture `07a-home-borough.png`, `07b-home-postcode.png` and `07c-home-outcode.png` with the destination URL visible.

### 08 · Generated report content

Open the finished `NW1 6XE` report in the browser and download its PDF. Verify that the methodology note describes safety, affordability, amenities, health and education, and explains the 55% borough and 45% postcode blend when both scores are available. Inspect both outputs and verify that the Political Landscape section has been removed. Repeat for buyer and investor views where both are available. Save `08a-score-note.png`, `08b-score-note-pdf.png` and the PDFs.

## 3. Evidence to share

Send the named screenshots and the PDFs from scenarios 04 and 08. Include both short commit SHAs, the date, browser and result for each scenario `01–08`. For `FAIL` or `BLOCKED`, give the step, expected and actual result and any relevant HTTP status. Keep the Stripe amounts, currency, dates and status visible. Redact credentials, invitation links, Checkout session IDs and personal information.
