import { Redis } from 'ioredis';

/** Redis is only an optimisation here: if it is slow or down, every call acts as if nothing is cached. */
export class Cache {
  readonly #redis: Redis;

  constructor(url: string) {
    this.#redis = new Redis(url, {
      lazyConnect: true,
      connectTimeout: 500,
      commandTimeout: 500,
      enableOfflineQueue: false, // Fail at once while disconnected instead of waiting.
    });
    this.#redis.on('error', () => {}); // Without a listener, a lost connection would crash the API.
  }

  async connect(): Promise<void> {
    await this.#redis.connect().catch(() => {}); // It keeps reconnecting in the background.
  }

  async get<T>(key: string): Promise<T | undefined> {
    const text = await this.#redis.get(key).catch(() => null);
    return text === null ? undefined : (JSON.parse(text) as T);
  }

  async set(key: string, value: unknown, ttlMs: number): Promise<void> {
    await this.#redis.set(key, JSON.stringify(value), 'PX', ttlMs).catch(() => {});
  }

  close(): void {
    this.#redis.disconnect();
  }
}
