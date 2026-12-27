import { useState } from 'react';
import { messageOf, send, time, usePolling } from './api.ts';

const MODES = [['200', '200 OK'], ['500', '500 Error'], ['delay', '10s Delay']] as const;
const FILTERS = [['', 'All'], ['DELIVERED', 'Delivered'], ['PENDING', 'Waiting'], ['DEAD', 'Failed']] as const;
type Event = {
  id: string; external_ref: string; payout_status: string; status: string; attempts: number;
  last_error: string | null; latency_ms: number | null; created_at: string;
};

export function Webhooks({ tenantId }: { tenantId: string }) {
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const mode = usePolling<{ mode: string }>(`/mock-webhook/${tenantId}/mode`, 3_000);
  const events = usePolling<{ events: Event[] }>(`/tenants/${tenantId}/webhook-events${filter && `?status=${filter}`}`, 2_000);

  async function run(action: () => Promise<unknown>, reload: () => Promise<void>) {
    setError('');
    try {
      await action();
    } catch (problem) {
      setError(messageOf(problem));
    }
    await reload();
  }

  return (
    <section>
      <h2>Webhooks</h2>
      <div className="row" role="group" aria-label="Mock endpoint mode">
        <span>Mock endpoint answers:</span>
        {MODES.map(([value, label]) => (
          <button
            key={value}
            aria-pressed={mode.data?.mode === value}
            onClick={() => run(() => send('PUT', `/mock-webhook/${tenantId}/mode`, { mode: value }), mode.reload)}
          >{label}</button>
        ))}
      </div>
      <div className="row" role="group" aria-label="Filter events">
        <span>Show:</span>
        {FILTERS.map(([value, label]) => (
          <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>
        ))}
      </div>
      {(error || events.error) && <p className="error" role="alert">{error || events.error}</p>}
      <div className="table">
        <table>
          <thead><tr><th>Payout</th><th>Event</th><th>Delivery</th><th className="number">Tries</th><th className="number">Latency</th><th>Last error</th><th>Created</th><th /></tr></thead>
          <tbody>
            {events.data?.events.map((event) => (
              <tr key={event.id}>
                <td>{event.external_ref}</td>
                <td>{event.payout_status}</td>
                <td className={event.status}>{event.status}</td>
                <td className="number">{event.attempts}</td>
                <td className="number">{event.latency_ms === null ? '–' : `${event.latency_ms}ms`}</td>
                <td>{event.last_error ?? '–'}</td>
                <td>{time(event.created_at)}</td>
                <td>{event.status === 'DEAD' && (
                  <button onClick={() => run(() => send('POST', `/webhook-events/${event.id}/replay`), events.reload)}>Replay</button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {events.data?.events.length === 0 && <p className="hint">No events to show.</p>}
      </div>
    </section>
  );
}
