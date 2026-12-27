import { createHmac } from 'node:crypto';

export type WebhookEvent = {
  id: string;
  tenant_id: string;
  payout_id: string;
  external_ref: string;
  payout_status: string;
  version: number;
  created_at: Date;
  webhook_url: string;
  webhook_secret: string;
};
/** `error` is null when the merchant's server accepted the event. */
export type SendResult = { id: string; error: string | null; latencyMs: number };

const MAX_REPLY_BYTES = 64_000;

/** Never throws: every problem becomes a result with an `error`. */
export async function sendWebhook(event: WebhookEvent, timeoutMs: number): Promise<SendResult> {
  const body = JSON.stringify({
    event_id: event.id,
    payout_id: event.payout_id,
    external_ref: event.external_ref,
    status: event.payout_status,
    version: event.version,
    occurred_at: event.created_at.toISOString(),
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', event.webhook_secret).update(`${timestamp}.${body}`).digest('hex');

  const startedAt = performance.now();
  const result = (error: string | null) => ({ id: event.id, error, latencyMs: Math.round(performance.now() - startedAt) });
  try {
    const response = await fetch(event.webhook_url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pulsepay-timestamp': String(timestamp),
        'x-pulsepay-signature': `sha256=${signature}`,
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const answer = result(response.ok ? null : `HTTP ${response.status}`);
    await discardReply(response).catch(() => {});
    return answer;
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') return result(`Timed out after ${timeoutMs}ms`);
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    return result(`Could not connect: ${cause ?? String(error)}`);
  }
}

/** Reading a small reply lets the connection be reused. A large one is dropped to protect our memory. */
async function discardReply(response: Response): Promise<void> {
  const length = Number(response.headers.get('content-length') ?? Infinity);
  if (length <= MAX_REPLY_BYTES) await response.arrayBuffer();
  else await response.body?.cancel();
}
