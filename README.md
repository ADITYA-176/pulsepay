# PulsePay

A multi-tenant bulk payout and webhook platform. Design decisions are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Run it

```bash
docker compose up --build
```

Then open **http://localhost:3000**. The first start creates the tables and five demo merchants. To start again from nothing, run `docker compose down -v`.

## Try it

You need Node 22.18 or newer for these commands. Run `npm install` first.

| What | Command |
|---|---|
| Create a 500,000-row CSV with duplicates, old timestamps and broken rows | `npm run generate:csv` |
| Send real traffic and check that the money adds up | `npm run load` |
| Force-kill the worker during an upload; Docker restarts it | `docker compose exec worker pkill -9 -f src/worker/main.ts` |

Upload the generated `payouts.csv` for **Acme**, which can afford all of it. In `500 Error` mode, an event is marked failed after five attempts, about 2.5 minutes.

## CSV format

| Column | Rule |
|---|---|
| `external_ref` | Your own ID for the payment, 1 to 255 characters. Use a new one for every payment |
| `recipient_account_id` | UUID of an existing account |
| `amount_cents` | Whole number above 0 |
| `updated_at` | Date and time with a time zone, such as `2026-12-27T10:00:00Z` |

Columns can be in any order. Each row must be on one line. Row numbers in the error report do not count the header.

## API

Endpoints marked * need an `Idempotency-Key` header.

| Endpoint | Purpose |
|---|---|
| `POST /transfers` * | Move money between two accounts |
| `GET /tenants`, `GET /tenants/:id/accounts`, `GET /system/balance` | Merchants, wallets and the total balance |
| `POST /tenants/:id/payout-batches` * | Upload a CSV as the request body (`Content-Type: text/csv`) |
| `GET /payout-batches/:id`, `GET /payout-batches/:id/errors.csv` | Progress and the error report |
| `GET /tenants/:id/payouts?limit=&cursor=` | Payouts, newest first |
| `GET /tenants/:id/analytics` | Volume, failure rate and top 10 recipients for the last 24 hours |
| `PUT /tenants/:id/webhook` | Set the webhook URL; returns the signing secret |
| `GET /tenants/:id/webhook-events?status=` | The newest 50 events |
| `POST /webhook-events/:id/replay` * | Send a failed event again |
| `POST /mock-webhook/:id`, `GET` and `PUT /mock-webhook/:id/mode` | The mock receiver: `200`, `500` or `delay` |
| `POST /simulations/transfers`, `/analytics`, `/webhooks` | The dashboard's stress tests |
| `GET /metrics` | Prometheus metrics. The worker has its own on port 9100, inside the Docker network |

To verify a webhook, calculate `sha256=` + HMAC-SHA256(secret, `X-PulsePay-Timestamp` + `.` + body) in hex and compare it with `X-PulsePay-Signature`.

## Tests

The tests need PostgreSQL and Redis on local ports, which the dev setup opens:

```bash
npm install
npm run infra:up
npm test
```
