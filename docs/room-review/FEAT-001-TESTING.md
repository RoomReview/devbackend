# FEAT-001 tests

- **Frontend:** Run `npm test -- --run` in `devfrontend`. Vitest runs the browser tests at the mobile, tablet, and desktop viewports. The API is mocked for the scenario under test.
- **Backend:** Set `TEST_DATABASE_URL` to a disposable PostgreSQL database with the repository SQL migrations applied, then run `npm test` in `devbackend`. Use placeholder Stripe and SendGrid values for the tests that mock those services. The PDF tests require Playwright Chromium or `CHROMIUM_EXECUTABLE_PATH`.

## Manual Stripe Sandbox suite

1. Copy `.env.stripe-sandbox.example` to `.env.stripe-sandbox` in `devbackend`. Set the Sandbox secret key, the expected Stripe account ID, and the URL of a migrated local test database. The Sandbox needs active RoomReview monthly GBP prices for Individual Agent, Professional Agent, Small Team, and Branch with the application's lookup keys.
2. For the browser walkthrough, run the sibling frontend locally with `VITE_API_URL=/api` and set `STRIPE_SANDBOX_FRONTEND_URL` to its loopback URL. The test routes the browser's `/api` traffic to its own Express listener and uses the isolated database from the Sandbox env file. Leave the frontend URL blank to exercise the same billing flow through the API.
3. Run `npm run test:stripe:sandbox` from `devbackend`. This standalone suite is excluded from `npm test` and the deployment scripts.

The suite confirms a £4.50 test payment, a discounted first subscription invoice, the paid immediate upgrade after pausing, a paid immediate downgrade, the paid scheduled renewal, and a declined renewal. It retrieves Stripe-generated invoice events and forwards them to the test app with a per-run signing secret. The renewal checks verify the stored allowance, duplicate delivery handling, and that a decline grants no new reports. The suite refunds its own captured test payments and removes its clock and coupon. Historical Stripe events remain available in the Sandbox.
