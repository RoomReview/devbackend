# RoomReview QA scenarios

Start after completing the reset and setup in the [QA setup runbook](QA_RUNBOOK.md). Use an unchecked copy for each run and work through the scenarios in order. Each checkbox tells you what to do or verify. If something unexpected happens, a screenshot is optional.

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
#### Buy and verify each plan

Repeat the checklist for each row. Use a separate session or sign out before switching accounts.

| Plan | Email | Password |
| --- | --- | --- |
| Individual | `qa-individual-01@example.test` | `RoomReview-QA-Local-2026!` |
| Professional | `qa-professional-01@example.test` | `RoomReview-QA-Local-2026!` |
| Small Team | `qa-small-team-01@example.test` | `RoomReview-QA-Local-2026!` |
| Branch | `qa-branch-01@example.test` | `RoomReview-QA-Local-2026!` |

- [ ] [Sign in](http://localhost:3000/login) with the row's email and password.
- [ ] On [Pricing](http://localhost:3000/pricing), start checkout for the matching plan. **Expected:** Stripe shows the monthly GBP price in the plan table.
- [ ] Pay with `4242 4242 4242 4242`, expiry `12/34`, CVC `123`. **Expected:** Stripe takes you back to RoomReview.
- [ ] Open [Account](http://localhost:3000/account). **Expected:** The plan is active with its full allowance and a renewal date.
- [ ] Tick **Agency and Agent team** below the subscription section. **Expected:** **Seats used** shows `0` out of the number in the last column of the plan table.

#### Invite and accept a team member

Requires the Professional purchase above. Keep the owner's session open while the member signs in through a separate browser profile.

- [ ] [Sign in](http://localhost:3000/login) as `qa-professional-01@example.test` / `RoomReview-QA-Local-2026!`.
- [ ] In [Account](http://localhost:3000/account), tick **Agency and Agent team**, enter `qa-member-01@example.test` in **Person's email address** and click **Send invite**. **Expected:** The member appears under pending invitations and **Seats used** changes to `1 / 2`.
- [ ] Run the PowerShell block below. It prints a **sign-in link** for the invitation you just sent. If you changed the run number during setup, update the email in the first line.

  ```powershell
  $memberEmail = 'qa-member-01@example.test'
  $mailLog = Join-Path $env:TEMP 'roomreview-qa-mail-capture.ndjson'
  $message = Get-Content -LiteralPath $mailLog |
    Where-Object { $_.Contains($memberEmail) -and $_.Contains('/team-invite?token=') } |
    Select-Object -Last 1
  $invite = [regex]::Match([string]$message, 'http://localhost:3000/team-invite\?token=([A-Za-z0-9_-]+)')
  if (!$invite.Success) { Write-Error 'Send the invitation first, then try again.' }
  else { "http://localhost:3000/login?teamInviteToken=$($invite.Groups[1].Value)" }
  ```

- [ ] Open the printed URL in the member's separate profile. Sign in as `qa-member-01@example.test` / `RoomReview-QA-Local-2026!` using the existing account. **Expected:** RoomReview resumes and accepts the invite automatically.
- [ ] Refresh the owner's [Account](http://localhost:3000/account) and tick **Agency and Agent team** again. **Expected:** The member appears under **Team members**, the invitation is gone from the pending list and **Seats used** stays `1 / 2`.

#### Verify bonus credits and renewal
- [ ] [Sign in](http://localhost:3000/login) as `roomrevievsuperpuperadmin@roomreview.co.uk` / `RoomReview-QA-Local-2026!`. In [Admin](http://localhost:3000/admin), grant two bonus reports to `qa-professional-01@example.test`.
- [ ] Switch accounts via [Login](http://localhost:3000/login) to `qa-professional-01@example.test` / `RoomReview-QA-Local-2026!` and [generate one report](http://localhost:3000/report?postcode=NW1%206XE#form). In [Account](http://localhost:3000/account), expect 24 subscription reports remaining and two bonus reports.
- [ ] Apply the [renewal procedure](#renewal-procedure) to this Professional subscription, then reopen [Account](http://localhost:3000/account). **Expected:** The subscription allowance resets to 25 and both bonuses remain.
- [ ] Reopen the previously generated report from [Account](http://localhost:3000/account) and download it. **Expected:** The report opens and downloads after renewal.

#### Buy a one-off report

- [ ] [Sign in](http://localhost:3000/login) as `qa-buyer-01@example.test` / `RoomReview-QA-Local-2026!`. Open the [one-off report form](http://localhost:3000/report?purchase=one-off#form), select `NW1 6XE` and start checkout. **Expected:** Stripe shows a one-time £4.50 charge.
- [ ] Go back from Stripe before payment. **Expected:** The PDF stays locked and the order can be resumed.
- [ ] Resume payment and try `4000 0000 0000 0002`, expiry `12/34`, CVC `123`. **Expected:** Stripe declines the payment and the PDF remains locked.
- [ ] Resume payment and pay with `4242 4242 4242 4242`, expiry `12/34`, CVC `123`. **Expected:** After confirmation, the report becomes ready.
- [ ] Refresh [Account](http://localhost:3000/account) and open the paid `NW1 6XE` report. **Expected:** It opens and downloads. Use this report again in scenario 08.

### 02 · First-payment promo code

- [ ] [Sign in](http://localhost:3000/login) as `qa-promo-01@example.test` / `RoomReview-QA-Local-2026!`. Open [Pricing](http://localhost:3000/pricing) and start **Individual Agent** checkout with the code field empty. Go back before paying.
  **Expected:** Stripe shows £35.
- [ ] On [Pricing](http://localhost:3000/pricing), enter `INVALID-QA` and try Individual Agent checkout. **Expected:** RoomReview rejects the code and stays on Pricing.
- [ ] Replace it with `ROOMREVIEW-QA50` and start Individual Agent checkout. **Expected:** Stripe shows £17.50.
- [ ] Pay with `4242 4242 4242 4242`, expiry `12/34`, CVC `123`. **Expected:** The first invoice is paid at £17.50.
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

- [ ] On [NW1 6XE](http://localhost:3000/postcode/nw1-6xe), click **Generate a Report**. **Expected:** The report form opens with `NW1 6XE` prefilled.
- [ ] On [NW1 2DB](http://localhost:3000/postcode/nw1-2db), click **Generate a Report**. **Expected:** The report form opens with `NW1 2DB` prefilled.

### 07 · Homepage search

- [ ] Search for `Camden` in the [homepage](http://localhost:3000/) search bar.
  **Expected:** The Camden borough page opens.
- [ ] Return to the [homepage](http://localhost:3000/) and search for `nw16xe`.
  **Expected:** The `NW1 6XE` postcode detail page opens.
- [ ] Return to the [homepage](http://localhost:3000/) and search for `NW1`.
  **Expected:** The postcode results list opens filtered to `NW1`.

### 08 · Generated report content

Requires the ready `NW1 6XE` one-off report from scenario 01.

- [ ] [Sign in](http://localhost:3000/login) as `qa-buyer-01@example.test` / `RoomReview-QA-Local-2026!` and open the saved `NW1 6XE` report from [Account](http://localhost:3000/account). **Expected:** The web report omits Political Landscape and explains the RoomReview Score, including the 55% borough and 45% postcode blend when both scores are available.
- [ ] Download the PDF from the same report. **Expected:** It includes the Score note and omits Political Landscape.
- [ ] If both buyer and investor views are available, open the other view and download its PDF. **Expected:** The web view and PDF both include the Score note and omit Political Landscape.

## 3. If a check is unexpected or blocked

Share the scenario number, the step you reached and what you saw. Add a screenshot only if it helps show the unexpected behavior. If you share one, redact credentials, invitation links, Checkout session IDs and personal information.
