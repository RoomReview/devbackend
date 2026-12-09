# RoomReview QA scenarios

Use the running environment from the [QA setup runbook](QA_RUNBOOK.md). Follow each step and compare what you see with the expected result. Tick the step when it matches. If something unexpected happens, a screenshot is optional.

## 2. End-to-end scenarios

### Test links and credentials

| Area | Open |
| --- | --- |
| Search and reports | [Homepage](http://localhost:3000/), [Camden](http://localhost:3000/borough/camden), [NW1 6XE](http://localhost:3000/postcode/nw1-6xe), [NW1 2DB](http://localhost:3000/postcode/nw1-2db), [Generate a Report](http://localhost:3000/report) |
| Billing | [Pricing](http://localhost:3000/pricing), [£4.50 report form](http://localhost:3000/report?purchase=one-off#form), [Account](http://localhost:3000/account), [Admin](http://localhost:3000/admin) |
| Articles | [Blog](http://localhost:3000/blog), [Classic WordPress fixture](http://localhost:3000/blog/qa-wordpress-article), [Gutenberg fixture](http://localhost:3000/blog/qa-wordpress-blocks) |
| Sign-in | [Login](http://localhost:3000/login) |

These are the accounts for the prepared local run `01`. If you seeded a new run, replace `01` with its run number. Every account uses the local QA password `RoomReview-QA-Local-2026!`.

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

- [ ] Open [Pricing](http://localhost:3000/pricing) while signed out.
  **Expected:** All four cards match the table. The page says unused subscription reports expire at the end of the cycle and offers a one-off report for £4.50.
- [ ] [Sign in](http://localhost:3000/login) with each account below, open [Pricing](http://localhost:3000/pricing) and buy the matching plan with `4242 4242 4242 4242`, expiry `12/34`, CVC `123`. After checkout, open [Account](http://localhost:3000/account).
  **Expected:** Stripe charges the listed GBP amount. Account shows the plan as active, the full report allowance and the renewal date. Team management shows the seat cap from the table.

   | Plan | Email | Password |
   | --- | --- | --- |
   | Individual | `qa-individual-01@example.test` | `RoomReview-QA-Local-2026!` |
   | Professional | `qa-professional-01@example.test` | `RoomReview-QA-Local-2026!` |
   | Small Team | `qa-small-team-01@example.test` | `RoomReview-QA-Local-2026!` |
   | Branch | `qa-branch-01@example.test` | `RoomReview-QA-Local-2026!` |

- [ ] [Sign in](http://localhost:3000/login) as `qa-professional-01@example.test` / `RoomReview-QA-Local-2026!`. In [Account](http://localhost:3000/account), invite `qa-member-01@example.test`. Open the invitation from `%TEMP%\roomreview-qa-mail-capture.ndjson` in a separate browser profile and sign in as `qa-member-01@example.test` / `RoomReview-QA-Local-2026!` if prompted. Return to the owner's [Account](http://localhost:3000/account).
  **Expected:** The pending invitation occupies one seat. Accepting it turns that seat into an active membership, leaving one of the two team seats free.
- [ ] [Sign in](http://localhost:3000/login) as `roomrevievsuperpuperadmin@roomreview.co.uk` / `RoomReview-QA-Local-2026!`. In [Admin](http://localhost:3000/admin), grant two bonus reports to `qa-professional-01@example.test`. Switch accounts via [Login](http://localhost:3000/login) to `qa-professional-01@example.test` / `RoomReview-QA-Local-2026!`, [generate one report](http://localhost:3000/report?postcode=NW1%206XE#form) and check [Account](http://localhost:3000/account). Apply the [renewal procedure](#renewal-procedure) to this Professional subscription, then reopen Account.
  **Expected:** Before renewal, the balance consists of 24 subscription reports and two bonus reports. After renewal, it consists of 25 subscription reports and two bonus reports. The previously generated report still opens and downloads.
- [ ] [Sign in](http://localhost:3000/login) as `qa-buyer-01@example.test` / `RoomReview-QA-Local-2026!`. Open [Pricing](http://localhost:3000/pricing), choose the [one-off report](http://localhost:3000/report?purchase=one-off#form) and select `NW1 6XE`. In Stripe, go back or try `4000 0000 0000 0002`. Resume with `4242 4242 4242 4242`, expiry `12/34`, CVC `123`. After the report is ready, refresh [Account](http://localhost:3000/account) and reopen it.
  **Expected:** Stripe shows a one-time £4.50 charge. The PDF stays locked after cancellation or decline. After confirmed payment, the report is available to open and download from Account.

### 02 · First-payment promo code

- [ ] [Sign in](http://localhost:3000/login) as `qa-promo-01@example.test` / `RoomReview-QA-Local-2026!`. Open [Pricing](http://localhost:3000/pricing) and start **Individual Agent** checkout with the code field empty. Go back before paying.
  **Expected:** Stripe shows £35.
- [ ] On [Pricing](http://localhost:3000/pricing), try an invalid code, then enter `ROOMREVIEW-QA50` and pay with `4242 4242 4242 4242`, expiry `12/34`, CVC `123`.
  **Expected:** The invalid code shows an error. The valid code reduces the first charge to £17.50.
- [ ] In a separate session, [sign in](http://localhost:3000/login) as `qa-buyer-01@example.test` / `RoomReview-QA-Local-2026!`. Open [Pricing](http://localhost:3000/pricing) and start Individual Agent checkout. Go back before paying.
  **Expected:** The code is unavailable and Stripe shows £35.
- [ ] Apply the renewal procedure to the discounted Individual Agent subscription and open its second paid invoice.
  **Expected:** The second invoice is £35.

#### Renewal procedure

Open the original subscription in Stripe Sandbox and select **Run simulation** if available. Advance to the next billing period and wait for the second invoice to be paid and `invoice.paid` delivery to return `2xx`. Verify the invoice amount in Stripe. For the RoomReview balance, open [Account](http://localhost:3000/account) once the new billing period has started according to the database clock. Stripe Test Clock advances Stripe time only. If the simulation is unavailable or the period is still in the future for the app, mark the affected check `BLOCKED`. [Stripe Test Clocks](https://docs.stripe.com/billing/testing/test-clocks/simulate-subscriptions)

### 03 · Edit and reformat published articles

- [ ] [Sign in](http://localhost:3000/login) as `roomrevievsuperpuperadmin@roomreview.co.uk` / `RoomReview-QA-Local-2026!`. Open [Blog](http://localhost:3000/blog), create a draft with a heading, list, link and image, then preview and publish it. Keep the article URL for the next step.
  **Expected:** The preview and published page both show the heading, list, working link and image.
- [ ] Open **Edit** on the published article. Change a heading, list and image size or alignment. Save, then open the original URL in a guest window and check it at about 390 px wide.
  **Expected:** The article stays public at the same URL, the edits are visible after a refresh, and the content fits the narrow viewport.
- [ ] In [Blog](http://localhost:3000/blog), create a second draft with a two-page PDF. Preview and publish it, then edit the article title and save again.
  **Expected:** Both pages match the original layout and page order in preview and after publication. The PDF is still there after editing the title.
- [ ] Open the [classic WordPress article](http://localhost:3000/blog/qa-wordpress-article) and the [Gutenberg article](http://localhost:3000/blog/qa-wordpress-blocks) as the same admin. Change some formatting, save and refresh both pages.
  **Expected:** Both pages show the saved formatting at their original URLs. The local fixture keeps edits until the backend restarts.

### 04 · Borough page

- [ ] Open [Camden](http://localhost:3000/borough/camden), click **Download Report** and open the PDF.
  **Expected:** The page shows a RoomReview Score out of 100 near the top. The PDF names Camden, shows the same score and includes the category breakdown.

### 05 · Report page

- [ ] Open [Report](http://localhost:3000/report) at the top of the page.
  **Expected:** **Generate a Report** is the first section under the page title.

### 06 · Postcode pages

- [ ] Click **Generate a Report** on both [NW1 6XE](http://localhost:3000/postcode/nw1-6xe) and [NW1 2DB](http://localhost:3000/postcode/nw1-2db).
  **Expected:** Both pages have the button. Each opens the report form with its own postcode prefilled.

### 07 · Homepage search

- [ ] Search for `Camden` in the [homepage](http://localhost:3000/) search bar.
  **Expected:** The Camden borough page opens.
- [ ] Return to the [homepage](http://localhost:3000/) and search for `nw16xe`.
  **Expected:** The `NW1 6XE` postcode detail page opens.
- [ ] Return to the [homepage](http://localhost:3000/) and search for `NW1`.
  **Expected:** The postcode results list opens filtered to `NW1`.

### 08 · Generated report content

- [ ] [Sign in](http://localhost:3000/login) as `qa-buyer-01@example.test` / `RoomReview-QA-Local-2026!`. Open the finished `NW1 6XE` report from [Account](http://localhost:3000/account) and inspect the web report and downloaded PDF. Repeat for buyer and investor views where both are available.
  **Expected:** Both outputs omit Political Landscape and include a RoomReview Score note covering safety, affordability, amenities, health and education. When both location scores are available, the note explains the 55% borough and 45% postcode blend.

## 3. If a check is unexpected or blocked

Share the scenario number, the step you reached and what you saw. Add a screenshot only if it helps show the unexpected behavior. If you share one, redact credentials, invitation links, Checkout session IDs and personal information.
