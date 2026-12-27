// Fixed IDs, so the seed can run again safely and generated CSVs always point at real accounts.
export const DEMO_TENANTS = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'Acme (can afford a full file)', balanceCents: 5_000_000_000 },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Globex', balanceCents: 100_000_000 },
  { id: '33333333-3333-4333-8333-333333333333', name: 'Initech (runs out of money quickly)', balanceCents: 1_000_000 },
  // Used by the webhook burst. A merchant with a large file still being announced would make it wait.
  { id: '44444444-4444-4444-8444-444444444444', name: 'Burst test (healthy)', balanceCents: 10_000_000 },
  { id: '55555555-5555-4555-8555-555555555555', name: 'Burst test (slow)', balanceCents: 10_000_000 },
];

export const DEMO_RECIPIENT_IDS = Array.from(
  { length: 20 },
  (_, i) => `aaaaaaaa-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
);
