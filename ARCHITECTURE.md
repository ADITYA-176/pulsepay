# PulsePay architecture

One codebase, two processes: the **API** answers requests, and the **worker** processes CSV files and sends webhooks. They share only PostgreSQL, the source of truth, and a volume for uploaded files. Redis holds only data we can afford to lose.

## Key decisions

- **Money moves in one transaction.** Wallets are locked in ID order (`FOR NO KEY UPDATE`), so opposing transfers cannot deadlock, and a database check stops balances going below zero. Locking suits us better than optimistic retries because the merchant and escrow wallets are always busy.
- **Idempotency keys live in PostgreSQL**, in the same transaction as the work. A crash cannot save one without the other, which Redis could not promise.
- **Uploads are streamed to disk**, so memory does not grow with file size. The worker settles 1,000 rows per transaction, which also saves the webhook events and the position in the file.
- **PostgreSQL is the job queue.** One file can create a million webhook events, too many for 128MB of Redis, and events are saved together with the payout they describe.
- **Slow merchants are isolated** by a limit of 10 open requests each. Delivery is at least once: events carry an ID to skip repeats and a version to ignore late, older news.
- **Payout pages follow a `(created_at, id)` cursor**, so new rows never shift a page. **Analytics** are cached for 5 seconds, and simultaneous requests share one query.

Where the brief is silent: the merchant pays the 1% fee on top; settled payouts are final; a newer row retries a failed payout; volume excludes fees.

## If the worker is force-killed

PostgreSQL undoes the unfinished transaction: payouts, money, events and file position together. Docker restarts the worker, which resumes the interrupted batch from its saved position. An event that was being sent becomes due again within 30 seconds, so a merchant may see it twice but never miss it. Tested by killing the worker during a 500,000-row file: 58 seconds in total, every payout settled once, and the total balance unchanged.

## What breaks first at 100×

1. **Webhooks.** At about 340 events per second per merchant, a full file takes around 50 minutes to announce. Send events in groups, raise the limit per merchant, and run several senders, which already never share an event.
2. **The escrow wallet.** Every chunk locks this one row, so several workers would queue behind it. Split it into many rows and add them up when reading.
3. **One worker, one file at a time.** Small files wait behind large ones. More workers need an expiring lease on each batch.
4. **The shared volume** ties both processes to one machine. Use object storage such as S3.
5. **Analytics** scan a day of payouts. Keep totals per minute, updated in the chunk's transaction.

## Left out on purpose

Login, encryption of webhook secrets, blocking of internal webhook addresses (the mock receiver needs them), and deletion of finished CSV files and old events. All would be needed in production.
