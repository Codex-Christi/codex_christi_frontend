'use client';

import type { SettingsActions } from './types';
import type { AuthFailureCode } from '@/lib/auth/errors';

const failureCodes = new Set<AuthFailureCode>([
  'sign_in_required', 'unavailable', 'forbidden', 'not_found', 'invalid_input',
]);

async function submitPasswordChange(
  input: unknown,
): ReturnType<SettingsActions['completePasswordChange']> {
  try {
    const response = await fetch('/next-api/account/security/password', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(35_000),
    });
    const result: unknown = await response.json();
    if (
      response.ok &&
      result &&
      typeof result === 'object' &&
      'success' in result &&
      result.success === true &&
      'data' in result &&
      result.data &&
      typeof result.data === 'object' &&
      'signInRequired' in result.data &&
      result.data.signInRequired === true
    )
      return { success: true, data: { signInRequired: true } };
    return {
      success: false,
      code:
        result && typeof result === 'object' && 'code' in result &&
        typeof result.code === 'string' && failureCodes.has(result.code as AuthFailureCode)
          ? result.code as AuthFailureCode
          : 'unavailable',
      error:
        result &&
        typeof result === 'object' &&
        'error' in result &&
        typeof result.error === 'string'
          ? result.error.slice(0, 250)
          : 'Unable to confirm the password change. Check the details and try again.',
      ...(result &&
      typeof result === 'object' &&
      'securityCode' in result &&
      typeof result.securityCode === 'string' &&
      /^[A-Z_]{1,64}$/.test(result.securityCode)
        ? { securityCode: result.securityCode }
        : {}),
    };
  } catch {
    return {
      success: false,
      code: 'unavailable',
      error:
        'Unable to confirm the result. Try signing in with your new password before requesting another change.',
      securityCode: 'RESULT_UNCERTAIN',
    };
  }
}

export const completeAccountPasswordChange: SettingsActions['completePasswordChange'] = (input) =>
  submitPasswordChange(input);

export const reconcileAccountPasswordChange: SettingsActions['reconcilePasswordChange'] = (input) =>
  submitPasswordChange({ operation: 'reconcile', ...input });
