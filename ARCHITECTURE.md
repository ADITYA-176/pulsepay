# PulsePay architecture

One codebase, two processes: the **API** answers requests, and the **worker** processes CSV files and sends webhooks. They share only PostgreSQL, the source of truth, and a volume for uploaded files. Redis holds only data we can afford to lose.

```mermaid
flowchart LR
  UI["Dashboard"] --> API["API"]
  API --> R[("Redis<br/>analytics cache")]
  API <--> PG[("PostgreSQL<br/>wallets, payouts, jobs, events")]
  API -- "saves CSV" --> V[("Shared volume")]
  V -- "reads CSV" --> W["Worker"]
  W <--> PG
  W -- "signed webhooks" --> M["Merchant server<br/>or mock receiver"]
```

## Key decisions

- **Money moves in one transaction.** Wallets are locked in ID order (`FOR NO KEY UPDATE`), so opposing transfers cannot deadlock, and a database check stops balances going below zero. Locking suits us better than optimistic retries because the merchant and escrow wallets are always busy.
- **Idempotency keys live in PostgreSQL**, in the same transaction as the work. A crash cannot save one without the other, which Redis could not promise.
- **Uploads are streamed to disk**, so memory does not grow with file size. The worker settles 1,000 rows per transaction, which also saves the webhook events and the position in the file.
- **PostgreSQL is the job queue.** One file can create a million webhook events, too many for 128MB of Redis, and events are saved together with the payout they describe.
- **Slow merchants are isolated** by a limit of 10 open requests each. Delivery is at least once: events carry an ID to skip repeats and a version to ignore late, older news.
- **Payout pages follow a `(created_at, id)` cursor**, so new rows never shift a page. **Analytics** are cached for 5 seconds, and simultaneous requests share one query.

Where the brief is silent: the merchant pays the 1% fee on top; settled payouts are final; a newer row retries a failed payout; volume excludes fees.

## A payout batch, including a worker crash

```mermaid
sequenceDiagram
  participant C as Dashboard
  participant A as API
  participant D as PostgreSQL
  participant W as Worker
  participant M as Merchant
  C->>A: Upload CSV with Idempotency-Key
  A->>D: Save batch as PENDING
  A-->>C: 202 with batch ID
  W->>D: Claim batch, mark PROCESSING
  loop Every 1,000 rows, one transaction
    W->>D: Payouts, money, events, file position
  end
  Note over D,W: Killed mid-chunk: that chunk is undone
  W->>D: After restart, resume from saved position
  W->>D: Mark batch COMPLETED
  W->>M: Send signed webhook
  M-->>W: 2xx, otherwise retry and then mark DEAD
```
