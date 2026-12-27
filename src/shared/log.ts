export function log(level: 'info' | 'error', msg: string, extra: object = {}): void {
  console.log(JSON.stringify({ level, time: Date.now(), msg, ...extra }));
}
