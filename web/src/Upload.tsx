import { useEffect, useRef, useState } from 'react';
import { api, messageOf, usePolling } from './api.ts';

type Batch = {
  id: string; status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  total_rows: number; processed_rows: number; error_rows: number; rows_per_second: number;
};

const SAMPLE = `external_ref,recipient_account_id,amount_cents,updated_at
SALARY-JAN-EMP1,aaaaaaaa-0000-4000-8000-000000000001,500000,2026-12-27T10:00:00Z
SALARY-JAN-EMP2,aaaaaaaa-0000-4000-8000-000000000002,450000,2026-12-27T10:00:00Z
`;

export function Upload({ tenantId, onFinished }: { tenantId: string; onFinished: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  // One key per chosen file, so pressing Upload again after a lost reply cannot create a second batch.
  const key = useRef('');
  const { data: batch } = usePolling<Batch>(batchId && `/payout-batches/${batchId}`, 1_000);
  const finished = batch?.status === 'COMPLETED' || batch?.status === 'FAILED';

  useEffect(() => { if (finished) onFinished(); }, [finished, onFinished]);

  function choose(chosen: File | null) {
    setFile(chosen);
    setError('');
    key.current = crypto.randomUUID();
  }

  async function upload() {
    setUploading(true);
    setError('');
    try {
      const created = await api<{ id: string }>(`/tenants/${tenantId}/payout-batches`, {
        method: 'POST',
        headers: { 'content-type': 'text/csv', 'idempotency-key': key.current },
        body: file,
      });
      setBatchId(created.id);
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setUploading(false);
    }
  }

  return (
    <section>
      <h2>Batch upload</h2>
      <div className="row">
        <input type="file" accept=".csv,text/csv" aria-label="CSV file" onChange={(event) => choose(event.target.files?.[0] ?? null)} />
        <button onClick={upload} disabled={!file || uploading}>{uploading ? 'Uploading…' : 'Upload'}</button>
        <a href={`data:text/csv;charset=utf-8,${encodeURIComponent(SAMPLE)}`} download="sample-payouts.csv">Sample CSV</a>
      </div>
      <p className="hint">
        Columns: <code>external_ref</code> (your own ID for the payment), <code>recipient_account_id</code> (UUID),{' '}
        <code>amount_cents</code> (whole number), <code>updated_at</code> (such as 2026-12-27T10:00:00Z). Up to 500,000 rows.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      {batch && (
        <>
          <progress max={batch.total_rows} value={batch.processed_rows} aria-label="Rows processed" />
          <dl className="stats">
            <div><dt>Status</dt><dd>{batch.status}</dd></div>
            <div><dt>Rows processed</dt><dd>{batch.processed_rows.toLocaleString()} of {batch.total_rows.toLocaleString()}</dd></div>
            <div><dt>Errors</dt><dd>{batch.error_rows.toLocaleString()}</dd></div>
            <div><dt>Rows per second</dt><dd>{batch.rows_per_second.toLocaleString()}</dd></div>
          </dl>
          {batch.error_rows > 0 && <a href={`/payout-batches/${batch.id}/errors.csv`} download>Download error CSV</a>}
        </>
      )}
    </section>
  );
}
