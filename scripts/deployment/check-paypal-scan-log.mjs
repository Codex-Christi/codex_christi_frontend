import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const LEGACY_RUN_HEADER = 'PayPal reconciliation then recovery (curl exit / HTTP)';
const TIMED_RUN_HEADER =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})) PayPal reconciliation then recovery$/u;
const MAX_AGE_MS = 35 * 60_000;
const MAX_TAIL_BYTES = 4096;

/**
 * Read one bounded snapshot of the existing cron log without invoking either job.
 * @param {string} path
 * @param {() => number} [now]
 */
export function checkPayPalScanLog(path, now = Date.now) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd);
    if (!before.isFile()) return { status: 'unreadable' };
    if (before.size === 0) return { status: 'missing' };
    const offset = Math.max(0, before.size - MAX_TAIL_BYTES);
    const bytes = Buffer.alloc(before.size - offset);
    const count = readSync(fd, bytes, 0, bytes.length, offset);
    const after = fstatSync(fd);
    if (count !== bytes.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      return { status: 'incomplete' };
    }
    const tail = bytes.toString('utf8');
    const lines = tail.trimEnd().split('\n');
    const header = lines.at(-3) ?? '';
    const timestamp = header.match(TIMED_RUN_HEADER)?.[1];
    const updatedAt = timestamp ? Date.parse(timestamp) : after.mtimeMs;
    const age = now() - updatedAt;
    if (!Number.isFinite(age) || age < 0) return { status: 'invalid-clock' };
    const updatedUtc = new Date(updatedAt).toISOString();
    if (age >= MAX_AGE_MS) return { status: 'overdue', updatedUtc };
    if (!tail.endsWith('\n')) return { status: 'incomplete', updatedUtc };
    if (
      [
        'PayPal scanner or credential unavailable',
        'PayPal container settings check failed',
      ].includes(lines.at(-1))
    ) {
      return { status: 'failed', updatedUtc };
    }
    if (header !== LEGACY_RUN_HEADER && !timestamp) return { status: 'incomplete', updatedUtc };
    const codes = lines.slice(-2);
    if (codes.some((line) => !/^[0-9]{1,3} (?:000|[1-5][0-9]{2})$/u.test(line))) {
      return { status: 'incomplete', updatedUtc };
    }
    const outcome = (line) => (line === '0 200' ? 'ok' : line === '0 207' ? 'partial' : 'failed');
    const [reconciliation, recovery] = codes.map(outcome);
    const status = [reconciliation, recovery].includes('failed')
      ? 'failed'
      : [reconciliation, recovery].includes('partial')
        ? 'partial'
        : 'ok';
    return { status, updatedUtc, reconciliation, recovery };
  } catch (error) {
    return { status: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const path = process.argv[2];
  if (!path || process.argv.length !== 3) {
    console.error('Usage: node scripts/deployment/check-paypal-scan-log.mjs <cron-log-path>');
    process.exitCode = 2;
  } else {
    const result = checkPayPalScanLog(path);
    console.log(JSON.stringify(result));
    process.exitCode = result.status === 'ok' ? 0 : 1;
  }
}
