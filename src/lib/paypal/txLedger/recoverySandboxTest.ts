import 'server-only';

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getShopOpsDataTargetView } from '@/lib/prisma/shop/shopOpsDataTarget';

const FIXTURE_PATH = 'src/lib/paypal/txLedger/recoveryInterruption.test.ts';
const RUN_DEADLINE_MS = 35_000;
const steps = ['preview', 'interrupted', 'resumed', 'replay_blocked'] as const;
type RecoverySandboxTestStep = (typeof steps)[number];
export type RecoverySandboxTestReport = {
  state: 'idle' | 'running' | 'passed' | 'failed';
  steps: RecoverySandboxTestStep[];
};

export function isRecoverySandboxTestAvailable() {
  const target = getShopOpsDataTargetView();
  return (
    process.env.NODE_ENV === 'development' &&
    process.env.SHOP_RECOVERY_TEST_HARNESS_ENABLED === 'true' &&
    target.aligned &&
    target.target === 'dev' &&
    process.allowedNodeEnvironmentFlags.has('--allow-net')
  );
}

function reportPaths() {
  const workspace = createHash('sha256').update(process.cwd()).digest('hex').slice(0, 20);
  const directory = join(tmpdir(), `codex-christi-recovery-test-${workspace}`);
  return {
    directory,
    report: join(directory, 'latest.tap'),
    startLock: join(directory, 'launch.lock'),
  };
}

export async function readRecoverySandboxTest(): Promise<RecoverySandboxTestReport> {
  const { report } = reportPaths();
  try {
    const info = await stat(report);
    if (info.size > 64 * 1024) return { state: 'failed', steps: [] };
    const content = await readFile(report, 'utf8');
    const reached = steps.filter((step) => content.includes(`# recovery-step: ${step}\n`));
    const passed = /^# pass 1$/mu.test(content) && /^# fail 0$/mu.test(content);
    const failed = /^not ok /mu.test(content) || Date.now() - info.birthtimeMs > RUN_DEADLINE_MS;
    return {
      state: passed && reached.length === steps.length ? 'passed' : failed ? 'failed' : 'running',
      steps: reached,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'idle', steps: [] };
    throw error;
  }
}

/** The fixture process receives no checkout identifier, deploy settings or provider credentials. */
export async function startRecoverySandboxTest() {
  const { directory, report, startLock } = reportPaths();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let launch;
  try {
    launch = await open(startLock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readRecoverySandboxTest();
    throw error;
  }
  const temporaryReport = join(directory, 'launch.tap');
  try {
    const previous = await readRecoverySandboxTest();
    if (previous.state === 'running') return previous;
    const output = await open(temporaryReport, 'wx', 0o600);
    try {
      const child = spawn(
        process.execPath,
        [
          '--permission',
          '--allow-fs-read=*',
          '--allow-worker',
          '--allow-child-process',
          '--require',
          'next/dist/server/node-environment',
          '--conditions=react-server',
          '--import',
          'tsx',
          '--test',
          '--test-isolation=none',
          '--test-timeout=15000',
          '--test-reporter=tap',
          FIXTURE_PATH,
        ],
        {
          cwd: process.cwd(),
          env: { NODE_ENV: 'test', TSX_DISABLE_CACHE: '1', AWS_EC2_METADATA_DISABLED: 'true' },
          detached: true,
          stdio: ['ignore', output.fd, output.fd],
        },
      );
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      await rename(temporaryReport, report);
    } finally {
      await output.close();
    }
    return readRecoverySandboxTest();
  } finally {
    await launch.close();
    await unlink(temporaryReport).catch(() => {});
    await unlink(startLock);
  }
}
