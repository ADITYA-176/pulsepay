import { StrictMode, useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { money, usePolling } from './api.ts';
import type { Tenant } from './api.ts';
import { AnalyticsPanel, Payouts } from './Payouts.tsx';
import { Stress } from './Stress.tsx';
import './style.css';
import { Upload } from './Upload.tsx';
import { Webhooks } from './Webhooks.tsx';

function App() {
  const { data, error } = usePolling<{ tenants: Tenant[] }>('/tenants', 30_000);
  const [chosen, setChosen] = useState<string>();
  const tenant = data?.tenants.find((each) => each.id === chosen) ?? data?.tenants[0];
  const other = data?.tenants.find((each) => each.id !== tenant?.id);

  if (!data) return <main><p role="status">{error || 'Loading…'}</p></main>;
  if (!tenant || !other) return <main><p>No merchants yet. Run <code>npm run seed</code> to create the demo ones.</p></main>;
  // The key gives every merchant a fresh dashboard, with no pages or uploads left from the last one.
  // The seed creates two merchants for the webhook burst, last in the list.
  const [healthy = tenant, slow = other] = data.tenants.slice(-2);
  return <Dashboard key={tenant.id} tenant={tenant} other={other} healthy={healthy} slow={slow} tenants={data.tenants} onChoose={setChosen} />;
}

function Dashboard(props: { tenant: Tenant; other: Tenant; healthy: Tenant; slow: Tenant; tenants: Tenant[]; onChoose: (id: string) => void }) {
  const { tenant, other, healthy, slow, tenants, onChoose } = props;
  const wallet = usePolling<{ accounts: { balance_cents: number }[] }>(`/tenants/${tenant.id}/accounts`, 2_000);
  const system = usePolling<{ total_balance_cents: number }>('/system/balance', 2_000);
  const reloadWallet = wallet.reload;
  const onFinished = useCallback(() => void reloadWallet(), [reloadWallet]);
  const balance = wallet.data?.accounts[0]?.balance_cents;

  return (
    <>
      <header>
        <h1>PulsePay</h1>
        <label>Merchant{' '}
          <select value={tenant.id} onChange={(event) => onChoose(event.target.value)}>
            {tenants.map((each) => <option key={each.id} value={each.id}>{each.name}</option>)}
          </select>
        </label>
        <dl className="stats">
          <div><dt>Wallet balance</dt><dd>{balance === undefined ? '…' : money(balance)}</dd></div>
          <div><dt>Total System Balance</dt><dd>{system.data ? money(system.data.total_balance_cents) : '…'}</dd></div>
        </dl>
      </header>
      <main>
        <div className="columns">
          <Upload tenantId={tenant.id} onFinished={onFinished} />
          <AnalyticsPanel tenantId={tenant.id} />
        </div>
        <Stress tenant={tenant} other={other} healthy={healthy} slow={slow} />
        <Payouts tenantId={tenant.id} />
        <Webhooks tenantId={tenant.id} />
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
