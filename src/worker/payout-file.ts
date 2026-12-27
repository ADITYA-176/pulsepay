import { createReadStream } from 'node:fs';
import { PAYOUT_COLUMNS, parseCsvLine } from '../shared/csv.ts';

const MAX_LINE_BYTES = 10_000;
const MAX_REF_LENGTH = 255;
const NEWLINE = 0x0a;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export type ValidRow = {
  rowNumber: number;
  externalRef: string;
  recipientId: string;
  amountCents: bigint;
  updatedAt: number;
};
export type InvalidRow = { rowNumber: number; externalRef: string | null; error: string };
export type ParsedRow = ValidRow | InvalidRow;

export const isInvalid = (row: ParsedRow): row is InvalidRow => 'error' in row;

/** Reads the rows after `skip`, `size` at a time. Rows are numbered from 1, without the header. */
export async function* readRows(path: string, skip: number, size: number): AsyncGenerator<ParsedRow[]> {
  let columns: string[] | undefined;
  let rowNumber = 0;
  let rows: ParsedRow[] = [];
  for await (const lines of readLines(path)) {
    for (const line of lines) {
      if (!columns) {
        columns = parseCsvLine(line.replace(/^\uFEFF/, '')).map((name) => name.trim());
        continue;
      }
      if (line === '') continue; // The upload does not count empty lines either.
      rowNumber++;
      if (rowNumber <= skip) continue;
      rows.push(parseRow(line, rowNumber, columns));
      if (rows.length === size) {
        yield rows;
        rows = [];
      }
    }
  }
  if (rows.length > 0) yield rows;
}

/**
 * One external_ref can appear several times in a file, and only its newest row counts.
 * Returns the row numbers of all the others. Holds one entry per reference while it runs.
 */
export async function findSupersededRows(path: string, totalRows: number): Promise<Set<number>> {
  const newestRow = new Map<string, number>();
  const updatedAt = new Float64Array(totalRows + 1);
  const superseded = new Set<number>();
  for await (const rows of readRows(path, 0, 1_000)) {
    for (const row of rows) {
      if (isInvalid(row)) continue;
      updatedAt[row.rowNumber] = row.updatedAt;
      const other = newestRow.get(row.externalRef);
      if (other !== undefined && updatedAt[other]! >= row.updatedAt) {
        superseded.add(row.rowNumber);
        continue;
      }
      if (other !== undefined) superseded.add(other);
      newestRow.set(row.externalRef, row.rowNumber);
    }
  }
  return superseded;
}

/** Splits on line breaks before decoding, so a character is never cut in half. */
async function* readLines(path: string): AsyncGenerator<string[]> {
  let partial = Buffer.alloc(0);
  // Keeps one byte more than allowed, so parseRow can tell that the line was too long.
  const append = (bytes: Buffer) => {
    const room = MAX_LINE_BYTES + 1 - partial.length;
    if (room > 0) partial = Buffer.concat([partial, bytes.subarray(0, room)]);
  };
  const takeLine = () => {
    const line = partial.toString('utf8').replace(/\r$/, '');
    partial = Buffer.alloc(0);
    return line;
  };

  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    const lines: string[] = [];
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      append(chunk.subarray(start, end));
      lines.push(takeLine());
      start = end + 1;
    }
    append(chunk.subarray(start));
    yield lines;
  }
  if (partial.length > 0) yield [takeLine()];
}

function parseRow(line: string, rowNumber: number, columns: string[]): ParsedRow {
  const invalid = (error: string, externalRef: string | null = null) => ({ rowNumber, externalRef, error });
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) return invalid(`The row is longer than ${MAX_LINE_BYTES} bytes`);

  const values = parseCsvLine(line);
  if (values.length !== columns.length) {
    return invalid(`Expected ${columns.length} columns but found ${values.length}`);
  }
  const [ref, recipient, amount, date] = PAYOUT_COLUMNS.map((name) => values[columns.indexOf(name)]!.trim()) as [string, string, string, string];

  // PostgreSQL text cannot hold a NUL character.
  if (ref === '' || ref.length > MAX_REF_LENGTH || ref.includes('\0')) {
    return invalid(`external_ref must have 1 to ${MAX_REF_LENGTH} valid characters`);
  }
  if (!UUID.test(recipient)) return invalid('recipient_account_id must be a UUID', ref);
  if (!/^\d{1,16}$/.test(amount) || Number(amount) < 1 || Number(amount) > Number.MAX_SAFE_INTEGER) {
    return invalid('amount_cents must be a whole number above 0', ref);
  }
  const updatedAt = parseTimestamp(date);
  if (updatedAt === undefined) return invalid('updated_at must be a date and time such as 2026-12-26T10:00:00Z', ref);

  return { rowNumber, externalRef: ref, recipientId: recipient.toLowerCase(), amountCents: BigInt(amount), updatedAt };
}

function parseTimestamp(text: string): number | undefined {
  const match = TIMESTAMP.exec(text);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // Date.parse accepts 30 February and moves it to March.
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const time = Date.parse(text);
  return day <= daysInMonth && time > 0 ? time : undefined;
}
