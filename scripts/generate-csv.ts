// Usage: npm run generate:csv -- [rows] [file]     (default: 500000 payouts.csv)
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DEMO_RECIPIENT_IDS } from './demo-accounts.ts';

const rows = Number(process.argv[2] ?? 500_000);
const file = process.argv[3] ?? 'payouts.csv';
if (!Number.isInteger(rows) || rows < 1) throw new Error('rows must be a whole number above 0');

const NOW = new Date().toISOString();
const YESTERDAY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
const run = Date.now().toString(36); // Makes the references of each generated file new.
const counts = { valid: 0, duplicate: 0, stale: 0, malformed: 0 };

function row(i: number): string {
  const ref = `PAY-${run}-${i}`;
  const recipient = DEMO_RECIPIENT_IDS[i % DEMO_RECIPIENT_IDS.length]!;
  const amount = 100 + ((i * 7_919) % 9_900); // 1.00 to 99.99

  // In every 100 rows: one repeats an earlier row, one repeats it with an older date, one is broken.
  switch (i % 100) {
    case 25:
      counts.duplicate++;
      return `PAY-${run}-${i - 10},${recipient},${amount},${NOW}`;
    case 50:
      counts.stale++;
      return `PAY-${run}-${i - 10},${recipient},${amount},${YESTERDAY}`;
    case 75: {
      const broken = [
        `${ref},${recipient},-5,${NOW}`,
        `${ref},not-an-account,${amount},${NOW}`,
        `${ref},${recipient},${amount},yesterday`,
        `,${recipient},${amount},${NOW}`,
        `${ref},${recipient}`,
      ];
      return broken[counts.malformed++ % broken.length]!;
    }
    default:
      counts.valid++;
      return `${ref},${recipient},${amount},${NOW}`;
  }
}

function* lines(): Generator<string> {
  yield 'external_ref,recipient_account_id,amount_cents,updated_at\n';
  for (let i = 0; i < rows; i++) yield `${row(i)}\n`;
}

await pipeline(Readable.from(lines()), createWriteStream(file));
console.log(`Wrote ${rows} rows to ${file}:`, counts);
