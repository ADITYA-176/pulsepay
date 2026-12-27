import { useState } from 'react';
import { messageOf, money, send } from './api.ts';
import type { Tenant } from './api.ts';

type Load = { requests: number; succeeded: number; median_ms: number; slowest_ms: number };

type Props = { tenant: Tenant; other: Tenant; healthy: Tenant; slow: Tenant };

export function Stress({ tenant, other, healthy, slow }: Props) {
  const [running, setRunning] = useState('');
  const [result, setResult] = useState<{ ok: boolean; text: string }>();

  async function run(name: string, simulate: () => Promise<{ ok: boolean; text: string }>) {
    setRunning(name);
    setResult(undefined);
    try {
      setResult(await simulate());
    } catch (problem) {
      setResult({ ok: false, text: messageOf(problem) });
    } finally {
      setRunning('');
    }
  }

  const speed = (load: Load) => `${load.succeeded} of ${load.requests} succeeded, median ${load.median_ms}ms, slowest ${load.slowest_ms}ms.`;

  const simulations = {
    '50 opposing transfers': async () => {
      const r = await send<Load & { total_before_cents: number; total_after_cents: number }>(
        'POST', '/simulations/transfers', { tenant_a: tenant.id, tenant_b: other.id });
      return {
        ok: r.succeeded === r.requests && r.total_before_cents === r.total_after_cents,
        text: `${speed(r)} Total system balance: ${money(r.total_before_cents)} before, ${money(r.total_after_cents)} after.`,
      };
    },
    '100 analytics refreshes': async () => {
      const r = await send<Load & { database_queries: number }>('POST', '/simulations/analytics', { tenant_id: tenant.id });
      return { ok: r.succeeded === r.requests, text: `${speed(r)} Database queries used: ${r.database_queries}.` };
    },
    'Webhook burst': async () => {
      const r = await send<{ events_per_merchant: number; healthy_delivered: number; slow_delivered: number; duration_ms: number }>(
        'POST', '/simulations/webhooks', { slow_tenant: slow.id, healthy_tenant: healthy.id });
      const done = r.healthy_delivered === r.events_per_merchant;
      return {
        ok: done,
        text: `${healthy.name}: ${r.healthy_delivered} of ${r.events_per_merchant} delivered in ${(r.duration_ms / 1000).toFixed(1)}s. `
          + `${slow.name}: ${r.slow_delivered} of ${r.events_per_merchant}. `
          + (done ? '' : 'The worker may be busy with a large file. ')
          + 'The slow one is still set to 10s Delay.',
      };
    },
  };

  return (
    <section>
      <h2>Stress tests</h2>
      <p className="hint">Transfers run between {tenant.name} and {other.name}. The burst uses {healthy.name} and {slow.name}.</p>
      <div className="row">
        {Object.entries(simulations).map(([name, simulate]) => (
          <button key={name} disabled={running !== ''} onClick={() => run(name, simulate)}>{running === name ? 'Running…' : name}</button>
        ))}
      </div>
      <p role="status" className={result && (result.ok ? 'ok' : 'error')}>{result?.text}</p>
    </section>
  );
}
