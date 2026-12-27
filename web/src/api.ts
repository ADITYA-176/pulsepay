import { useCallback, useEffect, useRef, useState } from 'react';

export type Tenant = { id: string; name: string };

/** Throws an Error with the API's own message when a request fails. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(body?.error?.message ?? `The server answered ${response.status}`);
  return body as T;
}

export function send<T>(method: 'POST' | 'PUT', path: string, body?: object): Promise<T> {
  return api<T>(path, {
    method,
    headers: {
      'idempotency-key': crypto.randomUUID(),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** Loads `path` now and again every `everyMs`. Answers for an earlier path are ignored. */
export function usePolling<T>(path: string | null, everyMs: number) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const current = useRef(path);
  current.current = path;

  const reload = useCallback(async () => {
    if (path === null) return;
    try {
      const loaded = await api<T>(path);
      if (current.current !== path) return;
      setData(loaded);
      setError('');
    } catch (problem) {
      if (current.current === path) setError(messageOf(problem));
    }
  }, [path]);

  useEffect(() => {
    setData(undefined);
    setError('');
    void reload();
    const timer = setInterval(reload, everyMs);
    return () => clearInterval(timer);
  }, [reload, everyMs]);

  return { data, error, reload };
}

export const messageOf = (problem: unknown) => (problem instanceof Error ? problem.message : String(problem));
export const money = (cents: number) => (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
export const time = (iso: string) => new Date(iso).toLocaleTimeString();
