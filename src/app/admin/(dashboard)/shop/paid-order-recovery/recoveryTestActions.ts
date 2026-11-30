'use server';

import { headers } from 'next/headers';
import { requireAdminAction } from '@/lib/admin/require-admin';
import {
  isRecoverySandboxTestAvailable,
  readRecoverySandboxTest,
  startRecoverySandboxTest,
} from '@/lib/paypal/txLedger/recoverySandboxTest';

async function requireLocalRecoveryTest() {
  await requireAdminAction('shop.recovery.run');
  const requestHeaders = await headers();
  const host = requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host') ?? '';
  if (
    !isRecoverySandboxTestAvailable() ||
    !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/iu.test(host)
  ) {
    throw new Error('The local recovery test is disabled.');
  }
}

export async function inspectRecoveryTestAction() {
  await requireLocalRecoveryTest();
  return readRecoverySandboxTest();
}

export async function runRecoveryTestAction() {
  await requireLocalRecoveryTest();
  return startRecoverySandboxTest();
}
