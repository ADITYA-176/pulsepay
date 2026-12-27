export type Cursor = { createdAt: string; id: string };

const CONTENT = /^([12]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** `createdAt` stays text: a JavaScript date would drop the microseconds and skip rows. */
export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.createdAt}|${cursor.id}`).toString('base64url');
}

export function decodeCursor(text: string): Cursor | undefined {
  const match = CONTENT.exec(Buffer.from(text, 'base64url').toString());
  if (!match) return undefined;
  const [, createdAt, id] = match as unknown as [string, string, string];
  // Refuses dates that look right but do not exist, such as 30 February.
  const time = new Date(createdAt);
  const exists = !Number.isNaN(time.getTime()) && time.toISOString().slice(0, 19) === createdAt.slice(0, 19);
  return exists ? { createdAt, id } : undefined;
}
