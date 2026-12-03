import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const RUN_HEADER = 'PayPal reconciliation then recovery (curl exit / HTTP)';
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
    const updatedUtc = after.mtime.toISOString();
    const age = now() - after.mtimeMs;
    if (!Number.isFinite(age) || age < 0) return { status: 'invalid-clock', updatedUtc };
    if (age >= MAX_AGE_MS) return { status: 'overdue', updatedUtc };

    const tail = bytes.toString('utf8');
    if (!tail.endsWith('\n')) return { status: 'incomplete', updatedUtc };
    const lines = tail.trimEnd().split('\n');
    if (lines.at(-1) === 'PayPal scanner or credential unavailable') {
      return { status: 'failed', updatedUtc };
    }
    if (lines.at(-3) !== RUN_HEADER) return { status: 'incomplete', updatedUtc };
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
