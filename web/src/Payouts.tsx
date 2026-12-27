import { useState } from 'react';
import { money, time, usePolling } from './api.ts';

type Payout = {
  id: string; external_ref: string; recipient_account_id: string; amount_cents: number; fee_cents: number;
  status: string; failure_reason: string | null; created_at: string;
};
type Analytics = {
  total_volume_cents: number; failure_rate: number;
  top_recipients: { recipient_account_id: string; total_cents: number }[];
};

export function Payouts({ tenantId }: { tenantId: string }) {
  // The cursors of the pages opened so far; the last one is the page on screen.
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const path = `/tenants/${tenantId}/payouts?limit=20${cursor ? `&cursor=${cursor}` : ''}`;
  const { data, error } = usePolling<{ payouts: Payout[]; next_cursor: string | null }>(path, 3_000);

  return (
    <section>
      <div className="row between">
        <h2>Payouts</h2>
        <div className="row">
          <button onClick={() => setCursors([])} disabled={!cursor}>Newest</button>
          <button onClick={() => setCursors(cursors.slice(0, -1))} disabled={!cursor}>Previous</button>
          <span>Page {cursors.length + 1}</span>
          <button onClick={() => setCursors([...cursors, data!.next_cursor!])} disabled={!data?.next_cursor}>Next</button>
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="table">
        <table>
          <thead><tr><th>Reference</th><th>Recipient</th><th className="number">Amount</th><th className="number">Fee</th><th>Status</th><th>Created</th></tr></thead>
          <tbody>
            {data?.payouts.map((payout) => (
              <tr key={payout.id}>
                <td>{payout.external_ref}</td>
                <td title={payout.recipient_account_id}>…{payout.recipient_account_id.slice(-6)}</td>
                <td className="number">{money(payout.amount_cents)}</td>
                <td className="number">{money(payout.fee_cents)}</td>
                <td className={payout.status}>{payout.status}{payout.failure_reason && `: ${payout.failure_reason}`}</td>
                <td>{time(payout.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data?.payouts.length === 0 && <p className="hint">No payouts yet. Upload a CSV to create some.</p>}
      </div>
    </section>
  );
}

export function AnalyticsPanel({ tenantId }: { tenantId: string }) {
  const { data, error } = usePolling<Analytics>(`/tenants/${tenantId}/analytics`, 5_000);
  return (
    <section>
      <h2>Last 24 hours</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {data && (
        <>
          <dl className="stats">
            <div><dt>Settled volume</dt><dd>{money(data.total_volume_cents)}</dd></div>
            <div><dt>Failure rate</dt><dd>{(data.failure_rate * 100).toFixed(1)}%</dd></div>
          </dl>
          <h3>Top recipients</h3>
          <ol>
            {data.top_recipients.map((top) => (
              <li key={top.recipient_account_id}>…{top.recipient_account_id.slice(-6)}: {money(top.total_cents)}</li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
