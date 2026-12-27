import { createHash } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { PAYOUT_COLUMNS, parseCsvLine } from '../shared/csv.ts';
import { errorResponse } from '../shared/idempotency.ts';
import type { ApiResponse } from '../shared/idempotency.ts';

const MAX_ROWS = 500_000;
const MAX_HEADER_BYTES = 10_000;
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

export class UploadRejected extends Error {
  readonly response: ApiResponse;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.response = errorResponse(status, code, message);
  }
}

/**
 * Saves the upload to `path` one chunk at a time, so memory use does not depend on file size.
 * Checks only the header and the number of rows; the worker checks the rows themselves.
 * If anything fails, including a lost connection, the partial file is deleted.
 */
export async function receiveCsv(source: Readable, directory: string, path: string) {
  await mkdir(directory, { recursive: true });
  const file = await open(path, 'wx');
  try {
    const hash = createHash('sha256');
    const counter = new RowCounter();
    // Keep the connection open if we stop early, so the client still receives our error.
    for await (const chunk of source.iterator({ destroyOnReturn: false })) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      counter.add(bytes);
      hash.update(bytes);
      await file.writeFile(bytes);
    }
    const rowCount = counter.finish();
    await file.sync();
    return { rowCount, sha256: hash.digest('hex') };
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  } finally {
    await file.close();
  }
}

/** Counts non-empty lines after the header, which it validates as soon as it is complete. */
class RowCounter {
  #header: Buffer | undefined = Buffer.alloc(0); // undefined once validated
  #rows = 0;
  #lineHasContent = false;

  add(bytes: Buffer): void {
    let start = 0;
    if (this.#header) {
      const end = bytes.indexOf(NEWLINE);
      this.#header = Buffer.concat([this.#header, bytes.subarray(0, end === -1 ? undefined : end)]);
      if (this.#header.length > MAX_HEADER_BYTES) {
        throw new UploadRejected(400, 'INVALID_CSV_HEADER', 'The first line is too long to be a CSV header');
      }
      if (end === -1) return;
      validateHeader(this.#header);
      this.#header = undefined;
      start = end + 1;
    }

    for (let end = bytes.indexOf(NEWLINE, start); end !== -1; end = bytes.indexOf(NEWLINE, start)) {
      this.#see(bytes, start, end);
      this.#endLine();
      start = end + 1;
    }
    this.#see(bytes, start, bytes.length);
  }

  finish(): number {
    if (this.#header) validateHeader(this.#header);
    this.#endLine(); // The last line may have no line break.
    if (this.#rows === 0) throw new UploadRejected(400, 'EMPTY_FILE', 'The file has no payout rows');
    return this.#rows;
  }

  #see(bytes: Buffer, start: number, end: number): void {
    const length = end - start;
    if (length > 1 || (length === 1 && bytes[start] !== CARRIAGE_RETURN)) this.#lineHasContent = true;
  }

  #endLine(): void {
    if (!this.#lineHasContent) return;
    this.#lineHasContent = false;
    this.#rows++;
    if (this.#rows > MAX_ROWS) {
      throw new UploadRejected(413, 'TOO_MANY_ROWS', `A file can have at most ${MAX_ROWS} rows`);
    }
  }
}

function validateHeader(header: Buffer): void {
  const line = header.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (line === '') throw new UploadRejected(400, 'EMPTY_FILE', 'The file is empty or has no header line');

  const columns = parseCsvLine(line).map((name) => name.trim());
  const problems = [
    ['Missing', PAYOUT_COLUMNS.filter((name) => !columns.includes(name))],
    ['Unknown', columns.filter((name) => !PAYOUT_COLUMNS.includes(name))],
    ['Repeated', PAYOUT_COLUMNS.filter((name) => columns.indexOf(name) !== columns.lastIndexOf(name))],
  ] as const;
  const message = problems
    .filter(([, names]) => names.length > 0)
    .map(([problem, names]) => `${problem} columns: ${names.join(', ')}.`)
    .join(' ');
  if (message) {
    throw new UploadRejected(400, 'INVALID_CSV_HEADER', `${message} Expected: ${PAYOUT_COLUMNS.join(', ')}`);
  }
}
