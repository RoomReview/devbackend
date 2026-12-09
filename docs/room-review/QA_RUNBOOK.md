# RoomReview · `feat-001` end-to-end QA

Run both `feat-001` checkouts against local PostgreSQL and Stripe Sandbox. Mark each scenario `PASS`, `FAIL` or `BLOCKED` and capture the requested evidence. The fixtures cover **Camden**, **NW1 2DB** and **NW1 6XE**.

## 1. Local setup

Start Docker Desktop and use Git Bash (`C:\Program Files\Git\bin\bash.exe`). You also need Node.js, npm, ngrok and access to Stripe Sandbox. Run each long-running service in its own terminal tab.

### Clear the previous QA run

Stop the previous RoomReview QA frontend, backend and ngrok tunnel with `Ctrl+C` in their own terminals. Save any screenshots, PDFs or captured invitations you need from that run before resetting it. The commands below delete the dedicated QA container and its PostgreSQL data, along with the captured QA mail. On a first run with empty Docker, the container step is skipped.

```sh
if docker container inspect roomreview-e2e-postgres >/dev/null 2>&1; then
  docker stop roomreview-e2e-postgres && docker rm -v roomreview-e2e-postgres
fi
rm -f -- "$(cygpath -u "$TEMP")/roomreview-qa-mail-capture.ndjson"
```

Choose an unused `RR_QA_RUN` for the new accounts and use it in both the backend and account setup commands. Existing Stripe Sandbox invoices and subscriptions remain available as evidence of earlier runs. Start the browser checks in a fresh private window or browser profile to clear the previous RoomReview session.

### Check out the code and install dependencies

```sh
cd /c/Users/AdamMudrak/ProgrammingProjects/dotcode/all_room_review/devbackend
git status --short --branch
git rev-parse --short HEAD
git -C ../devfrontend status --short --branch
git -C ../devfrontend rev-parse --short HEAD
npm.cmd ci
npm.cmd exec -- playwright-core install chromium
(cd ../devfrontend && npm.cmd ci)
```

### Create PostgreSQL and seed test data

Run this block once from `devbackend`. It creates `roomreview-e2e-postgres` on `127.0.0.1:55433`, applies the repository SQL in migration order and adds Camden and two postcodes. `qa_local_only` is the password for this local fixture database. To restart an existing container, run `docker start roomreview-e2e-postgres`.

```sh
(
  set -e
  docker run -d --name roomreview-e2e-postgres -p 127.0.0.1:55433:5432 \
    -e POSTGRES_USER=roomreview_qa -e POSTGRES_PASSWORD=qa_local_only \
    -e POSTGRES_DB=roomreview_qa postgres:16-alpine
  for attempt in {1..30}; do
    docker exec roomreview-e2e-postgres pg_isready -q -h 127.0.0.1 -U roomreview_qa -d roomreview_qa && break
    sleep 1
  done
  docker exec roomreview-e2e-postgres pg_isready -h 127.0.0.1 -U roomreview_qa -d roomreview_qa
  for migration in prisma/migrations/*/migration.sql; do
    printf '%s\n' "$migration"
    docker exec -i roomreview-e2e-postgres psql -X -q -v ON_ERROR_STOP=1 -U roomreview_qa -d roomreview_qa < "$migration"
  done
  docker exec -i roomreview-e2e-postgres psql -X -v ON_ERROR_STOP=1 -U roomreview_qa -d roomreview_qa <<'SQL'
INSERT INTO boroughs (borough_id, name, slug, description, latitude, longitude, metrics, updated_at)
VALUES ('qa-camden', 'Camden', 'camden', 'Camden test data for local QA.', 51.541, -0.143,
        '{"safetyScore":73,"affordabilityScore":58,"amenitiesScore":81,"healthScore":72,"educationScore":78}', now());
INSERT INTO postcodes (postcode_id, code, outcode, incode, latitude, longitude, borough_id, metrics, updated_at)
VALUES ('qa-nw1-6xe', 'NW1 6XE', 'NW1', '6XE', 51.524, -0.164, 'qa-camden',
        '{"safetyScore":74,"affordabilityScore":59,"amenitiesScore":82,"healthScore":73,"educationScore":79}', now()),
       ('qa-nw1-2db', 'NW1 2DB', 'NW1', '2DB', 51.529, -0.128, 'qa-camden',
        '{"safetyScore":67,"affordabilityScore":56,"amenitiesScore":84,"healthScore":72,"educationScore":76}', now());
SELECT current_database(), to_regclass('subscription_report_periods'), to_regclass('blog_post_pdfs');
SELECT code FROM postcodes ORDER BY code;
SQL
)
```

Expect the `roomreview_qa` database, both tables and postcode rows for `NW1 2DB` and `NW1 6XE`.

### Backend and Stripe

On this PC, Stripe Sandbox settings live in `%LOCALAPPDATA%\RoomReview\feat001-stripe-sandbox.env`. If needed, create this file outside the repository with `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_WEBHOOK_PUBLIC_URL`. Use a sandbox key, the endpoint signing secret and the public tunnel URL ending in `/api/v1/payments/webhook`. The command supplies the local database separately, creates email and WordPress fixtures and enables `ROOMREVIEW-QA50` for the test email.

```sh
cd /c/Users/AdamMudrak/ProgrammingProjects/dotcode/all_room_review/devbackend
export RR_QA_ENV="$(cygpath -m "$LOCALAPPDATA")/RoomReview/feat001-stripe-sandbox.env"
export RR_QA_FIXTURES="$(cygpath -m "$TEMP")/roomreview-e2e-fixtures.mjs"
export RR_QA_RUN=01
export DATABASE_URL='postgresql://roomreview_qa:qa_local_only@127.0.0.1:55433/roomreview_qa?schema=public'
cat > "$RR_QA_FIXTURES" <<'JS'
import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalFetch = globalThis.fetch;
const wpText = (raw) => ({ raw, rendered: raw.replace(/<!--[\s\S]*?-->/g, '') });
const wpPosts = [
  [5317, 'qa-wordpress-article', 'Local WordPress classic', '<h2>Classic subtitle</h2><p>Local QA text.</p>'],
  [5318, 'qa-wordpress-blocks', 'Local WordPress blocks', '<!-- wp:paragraph --><p>Local Gutenberg text.</p><!-- /wp:paragraph -->'],
].map(([id, slug, title, content]) => ({
  id, slug, title: wpText(title), content: wpText(content), excerpt: wpText('Local QA article'),
  date: '2026-01-01T10:00:00', status: 'publish', author: 0, categories: [], tags: [], featured_media: 0,
  link: `http://localhost:3000/blog/${slug}`,
}));

globalThis.fetch = (request, options) => {
  const url = typeof request === 'string' ? request : request.url ?? request.href;
  if (url === 'https://api.sendgrid.com/v3/mail/send') {
    appendFileSync(join(tmpdir(), 'roomreview-qa-mail-capture.ndjson'), `${options?.body}\n`);
    return Promise.resolve(new Response(null, { status: 202 }));
  }
  if (url.startsWith('http://127.0.0.1:55434/wp-json/wp/v2/')) {
    const target = new URL(url);
    const id = target.pathname.split('/').at(-1);
    if (id === 'posts') {
      const slug = target.searchParams.get('slug');
      const posts = wpPosts.filter((post) => !slug || post.slug === slug);
      return Promise.resolve(Response.json(posts, { headers: { 'X-WP-Total': String(posts.length), 'X-WP-TotalPages': '1' } }));
    }
    const post = wpPosts.find((entry) => String(entry.id) === id);
    if (!post) return Promise.resolve(Response.json({ code: 'not_found' }, { status: 404 }));
    if (options?.method === 'POST') {
      const update = JSON.parse(options.body);
      for (const field of ['title', 'content', 'excerpt']) {
        if (typeof update[field] === 'string') post[field] = wpText(update[field]);
      }
    }
    return Promise.resolve(Response.json(post));
  }
  return originalFetch(request, options);
};
JS
test -f "$RR_QA_ENV" && test -f "$RR_QA_FIXTURES" && \
node --env-file="$RR_QA_ENV" -e 'if (!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") || !process.env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")) { process.stderr.write("Expected a Stripe test key and webhook signing secret.\n"); process.exitCode = 1; }' && \
NODE_ENV=development PORT=5000 FRONTEND_URL=http://localhost:3000 \
STRIPE_SUCCESS_URL='http://localhost:3000/checkout/success?session_id={CHECKOUT_SESSION_ID}' \
STRIPE_CANCEL_URL=http://localhost:3000/checkout/cancel \
STRIPE_FIRST_MONTH_PROMO_CODE=ROOMREVIEW-QA50 \
STRIPE_FIRST_MONTH_PROMO_EMAILS="qa-promo-$RR_QA_RUN@example.test" \
SENDGRID_API_KEY=SG.roomreview.local.fixture EMAIL_FROM=qa@example.test \
WORDPRESS_API_URL=http://127.0.0.1:55434/wp-json/wp/v2 WORDPRESS_USERNAME=qa WORDPRESS_APPLICATION_PASSWORD=local-fixture \
CHROMIUM_EXECUTABLE_PATH="$(node --input-type=module -e 'import { chromium } from "playwright-core"; process.stdout.write(chromium.executablePath());')" \
node --env-file="$RR_QA_ENV" --import "$RR_QA_FIXTURES" --import tsx --watch src/index.ts
```

### Stripe webhook routing

This local setup uses Stripe Sandbox → ngrok → Express on port 5000. The repository's nginx configuration serves the built frontend and has no webhook proxy. Start ngrok directly against the backend port. Keep Vite on port 3000 for Checkout return URLs.

```sh
rr_qa_env="$(cygpath -m "$LOCALAPPDATA")/RoomReview/feat001-stripe-sandbox.env"
rr_hook_origin=$(node --env-file="$rr_qa_env" -p 'new URL(process.env.STRIPE_WEBHOOK_PUBLIC_URL).origin')
ngrok http 5000 --url "$rr_hook_origin"
```

With both the backend and tunnel running, verify the local and public routes from another tab. Both should return the backend's JSON message `Stripe webhook endpoint is ready; send Stripe events with POST`.

```sh
rr_qa_env="$(cygpath -m "$LOCALAPPDATA")/RoomReview/feat001-stripe-sandbox.env"
rr_hook_url=$(node --env-file="$rr_qa_env" -p 'new URL(process.env.STRIPE_WEBHOOK_PUBLIC_URL).href')
curl -fsS http://localhost:5000/api/v1/payments/webhook
printf '\n'
curl -fsS -H 'ngrok-skip-browser-warning: 1' "$rr_hook_url"
printf '\n'
```

In Stripe Sandbox, confirm the endpoint uses that domain and `/api/v1/payments/webhook`. Subscribe to `checkout.session.completed`, `checkout.session.expired`, `payment_intent.payment_failed`, `invoice.paid`, `customer.subscription.updated` and `customer.subscription.deleted`. After the first payment, check for a `2xx` response in Event deliveries. Use `4242 4242 4242 4242` for a successful payment and `4000 0000 0000 0002` for a decline, with expiry `12/34` and CVC `123`. [Stripe test cards](https://docs.stripe.com/testing)

### Frontend

```sh
cd /c/Users/AdamMudrak/ProgrammingProjects/dotcode/all_room_review/devfrontend
VITE_API_URL=http://localhost:5000/api npm.cmd run dev -- --host localhost --port 3000 --strictPort
```

```sh
curl -fsS http://localhost:5000/health
curl -fsS http://localhost:5000/api/v1/payments/subscription/plans
```

Open `http://localhost:3000`. If the PDF fails to render, check the Chromium path in the backend command. The email fixture saves messages to `%TEMP%\roomreview-qa-mail-capture.ndjson`. Open team invitation links from that file in a separate browser profile. Share screenshots with private links redacted.

### Test accounts

This block creates or updates accounts in the local QA database and gives the agent accounts test teams. It checks the database address before writing. Enter a shared password for the fixture accounts. For a fresh set of buyers, choose a new `RR_QA_RUN` and use the same value in the backend launch command.

```sh
cd /c/Users/AdamMudrak/ProgrammingProjects/dotcode/all_room_review/devbackend
export RR_QA_RUN=01
export DATABASE_URL='postgresql://roomreview_qa:qa_local_only@127.0.0.1:55433/roomreview_qa?schema=public'
read -r -s -p 'Choose a password for the local QA accounts: ' RR_QA_PASSWORD
printf '\n'
RR_QA_PASSWORD="$RR_QA_PASSWORD" node --import tsx --input-type=module <<'JS'
const url = new URL(process.env.DATABASE_URL ?? '');
if (url.hostname !== '127.0.0.1' || url.port !== '55433' || url.pathname !== '/roomreview_qa') {
  process.exitCode = 1;
  process.stderr.write('Expected local roomreview_qa on port 55433.\n');
} else {
  const { default: prisma } = await import('./src/config/database.ts');
  const { hashPassword } = await import('./src/utils/password.ts');
  const password = process.env.RR_QA_PASSWORD ?? '';
  const run = process.env.RR_QA_RUN ?? '';
  try {
    if (password.length < 12 || !/^\d+$/.test(run)) {
      process.exitCode = 1;
      process.stderr.write('Use at least 12 password characters and a numeric run ID.\n');
    } else {
      const passwordHash = await hashPassword(password);
      const fixtures = [
        ['individual', 'AGENT'], ['professional', 'AGENT'], ['small-team', 'AGENT'],
        ['branch', 'AGENT'], ['promo', 'AGENT'], ['buyer', 'TENANT'],
        ['member', 'AGENT'], ['editor', 'ADMIN'],
      ];
      for (const [label, role] of fixtures) {
        const email = label === 'editor' ? 'roomrevievsuperpuperadmin@roomreview.co.uk' : `qa-${label}-${run}@example.test`;
        const profile = { firstName: 'QA', lastName: label.replaceAll('-', ' '), role, passwordHash, isActive: true, isEmailVerified: true, verifiedAt: new Date() };
        const user = await prisma.user.upsert({ where: { email }, create: { email, ...profile }, update: profile });
        if (role === 'AGENT' && label !== 'member') {
          await prisma.agency.upsert({
            where: { ownerUserId: user.userId },
            create: { ownerUserId: user.userId, name: `QA ${label} ${run}`, isVerified: true },
            update: {},
          });
        }
        process.stdout.write(`${label}: ${email}\n`);
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}
JS
unset RR_QA_PASSWORD
```

Use `individual`, `professional`, `small-team` and `branch` to buy the four plans. `promo` is eligible for the first-payment code, `buyer` has no subscription and `member` receives the team invitation. `editor` is a local copy of an allowlisted admin and can edit published articles and grant report credits through `/admin`. The email fixture captures mail for the `example.test` accounts.

## 2. End-to-end scenarios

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
