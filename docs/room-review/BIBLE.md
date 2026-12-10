# RoomReview

Infrastructure snapshot verified on 2026-12-08.

## Environment URLs

| Environment | Frontend | API base URL | API check (Camden) |
| --- | --- | --- | --- |
| Production | [https://roomreview.co.uk](https://roomreview.co.uk) | [https://roomreview.co.uk/api/v1](https://roomreview.co.uk/api/v1) | [https://roomreview.co.uk/api/v1/boroughs/slug/camden](https://roomreview.co.uk/api/v1/boroughs/slug/camden) |
| Development (DigitalOcean) | [https://dev-room-review-frontend-56m9w.ondigitalocean.app](https://dev-room-review-frontend-56m9w.ondigitalocean.app) | [https://roomreview-backend-9xpl7.ondigitalocean.app/api/v1](https://roomreview-backend-9xpl7.ondigitalocean.app/api/v1) | [https://roomreview-backend-9xpl7.ondigitalocean.app/api/v1/boroughs/slug/camden](https://roomreview-backend-9xpl7.ondigitalocean.app/api/v1/boroughs/slug/camden) |

## Repositories

| Component | GitHub SSH remote | Local checkout |
| --- | --- | --- |
| Frontend | `git@github.com:RoomReview/devfrontend.git` | `../devfrontend` |
| Backend | `git@github.com:RoomReview/devbackend.git` | `.` |

Keep both checkouts under the same parent directory. The local paths above are relative to the backend checkout. The frontend repository has a `Dockerfile` and `nginx.conf`. The backend repository has a `Dockerfile`.

Develop on feature branches and open a pull request in each affected repository. Link dependent pull requests and review their merge order. Merging to `main` triggers DigitalOcean auto-deploy. A frontend merge also triggers a deployment attempt for `orca-app`.

## DigitalOcean App Platform

The apps are in the `first-project` project, marked **Development**, in London (`lon`). All three are configured to deploy on pushes to `main`. Each routes `/` to its single component.

| App | Source and runtime | Deployment observed |
| --- | --- | --- |
| [dev-room-review-frontend](https://dev-room-review-frontend-56m9w.ondigitalocean.app) | `RoomReview/devfrontend`, static site built with `npm run build` and published from `dist` | Active, commit `0f6b651` |
| [roomreview-backend](https://roomreview-backend-9xpl7.ondigitalocean.app) | `RoomReview/devbackend`, HTTP service on port `5000`, one instance with 1 vCPU and 512 MB RAM | Active, commit `2cef6ce` |
| `orca-app` | `RoomReview/devfrontend`, HTTP service on port `8080`, configured for two instances with 1 vCPU and 1 GB RAM each | Error on commit `07cd361`, no live URL returned |

The frontend has a `VITE_API_URL` build setting and a Stripe public-key setting. Backend configuration includes database access, JWT, CORS, frontend URLs, SendGrid, Google and Facebook OAuth, Stripe, and DigitalOcean Spaces. The App Platform specs listed no custom domains. The team API returned no DigitalOcean DNS zones or Cloud Firewalls.

## PostgreSQL

Two managed PostgreSQL clusters were online in New York (`nyc3`):

- `db-postgresql-nyc3-06836` matches the hostname configured in the backend's `DATABASE_URL`. The backend app runs in London.
- `roomreview-restore-20260922` is a separate cluster. Its current purpose has not been verified.

## RoomReview-CloudServices

The project contains an active Ubuntu Droplet named `RoomReview-CloudServices` (ID `548540727`) in London (`lon1`), with 1 vCPU, 2 GB RAM, and 70 GB disk. Its workloads are unverified. DigitalOcean's resource API provides VM metadata. An attempt to open Web Console as `root` returned `Forbidden` for an account with the team role `Member`. The cause remains unknown.

An operator with existing server access can inventory running services and containers with:

```bash
systemctl list-units --type=service --state=running --no-pager
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'
```

The missing Droplet inventory does not block local work in either repository. Revisit it for changes that depend on services hosted on the VM.

## Infrastructure access

The snapshot used read-only DigitalOcean API requests. For a future targeted inventory, use Custom Scopes such as `project:read`, `app:read`, `droplet:read`, and `database:read`. Add `domain:read` or `firewall:read` when checking DNS or Cloud Firewall. Keep API tokens, database credentials, and environment variable values out of the repository.

## Local Stripe sandbox

The Windows setup keeps `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_WEBHOOK_PUBLIC_URL` in `%LOCALAPPDATA%\RoomReview\feat001-stripe-sandbox.env`, outside both repositories. The public webhook URL records the ngrok address configured in Stripe. The backend accepts deliveries at `/api/v1/payments/webhook` on port `5000`.

Use these cards in Stripe sandbox Checkout. Enter a future expiry date such as `12/34` and any three-digit CVC such as `123`.

| Scenario | Test card |
| --- | --- |
| Successful Visa payment | `4242 4242 4242 4242` |
| Generic decline | `4000 0000 0000 0002` |
| Insufficient funds | `4000 0000 0000 9995` |
| 3D Secure challenge during Checkout | `4000 0025 0000 3155` |

[Stripe testing documentation](https://docs.stripe.com/testing)

## Local demo data

The public DigitalOcean dev snapshot in [dev-demo-data.json](dev-demo-data.json) supplies the charts for Camden, Westminster, `NW1 2DB` and `NW1 6XE`. The local location seed keeps Camden's fictional score inputs. It uses the captured dev profiles and associations for the other locations.

On the migrated local QA database, apply [demo-analytics-tables.sql](demo-analytics-tables.sql), then [dev-demo-locations.sql](dev-demo-locations.sql). Run `node docs/room-review/serve-demo-api.mjs` with the local backend on port 5000, and set `VITE_API_URL=http://localhost:5001/api` for the local frontend. The demo API adds chart responses for the four locations. All payments, reports and article edits use the local backend. The sample article sources are the DOCX and PDF in this directory, loaded by [seed-demo-blog.mjs](seed-demo-blog.mjs).
