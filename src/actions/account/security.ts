'use server';

import { z } from 'zod';
import { getAccountSecurityContext } from '@/lib/account-security/binding';
import {
  startEmail,
  verifyEmailCode,
  confirmEmailPassword as confirmPassword,
  commitEmail,
  cancelChallenge,
  startPassword,
  getPendingChallenges,
  checkEmailChange as checkEmail,
  AccountSecurityError,
  type SecurityChallengeSummary as ServiceChallengeSummary,
} from '@/lib/account-security/service';
import { accountSecurityStore } from '@/lib/account-security/store';
import { requestAccountPasswordCode, readSecurityProfile } from '@/lib/account-security/django';
import type { PendingSecurityChange, SecurityChallengeSummary } from '@/lib/account-security/types';
import { AccountRequestError, accountFailure, type AccountResult } from '@/lib/auth/errors';
import { emailSchema } from '@/lib/formSchemas/auth-fields';
import type { UserProfileDataInterface } from '@/lib/types/user-profile/main-user-profile';

function failure(error: unknown): AccountResult<never> {
  if (error instanceof z.ZodError)
    return {
      success: false,
      code: 'invalid_input',
      error: 'Check the email, code and password fields.',
    };
  if (error instanceof AccountSecurityError)
    return {
      success: false,
      code:
        error.status === 401
          ? 'sign_in_required'
          : error.status === 403
            ? 'forbidden'
            : error.status >= 500
              ? 'unavailable'
              : 'invalid_input',
      error: error.message,
      securityCode: error.code,
    };
  return accountFailure(error);
}

const summary = (value: ServiceChallengeSummary): SecurityChallengeSummary => ({
  challengeId: value.id,
  email: value.email,
  expiresAt: value.expiresAt,
  resendAt: value.resendAt,
});

export async function beginEmailChange(
  input: unknown,
): Promise<AccountResult<SecurityChallengeSummary>> {
  try {
    const context = await getAccountSecurityContext(true);
    const { newEmail } = z.object({ newEmail: emailSchema }).strict().parse(input);
    return { success: true, data: summary(await startEmail(context, { email: newEmail })) };
  } catch (error) {
    return failure(error);
  }
}

export async function verifyEmailChange(
  input: unknown,
): Promise<AccountResult<{ verified: true }>> {
  try {
    await verifyEmailCode(await getAccountSecurityContext(), input);
    return { success: true, data: { verified: true } };
  } catch (error) {
    return failure(error);
  }
}

export async function confirmEmailPassword(
  input: unknown,
): Promise<AccountResult<{ confirmed: true }>> {
  try {
    await confirmPassword(await getAccountSecurityContext(), input);
    return { success: true, data: { confirmed: true } };
  } catch (error) {
    return failure(error);
  }
}

export async function commitEmailChange(
  input: unknown,
): Promise<AccountResult<UserProfileDataInterface>> {
  try {
    const result = await commitEmail(await getAccountSecurityContext(), input);
    return { success: true, data: result.profile };
  } catch (error) {
    return failure(error);
  }
}

export async function cancelSecurityChange(
  input: unknown,
): Promise<AccountResult<{ cancelled: true }>> {
  try {
    await cancelChallenge(await getAccountSecurityContext(), input);
    return { success: true, data: { cancelled: true } };
  } catch (error) {
    return failure(error);
  }
}

export async function beginPasswordChange(
  input: unknown,
): Promise<AccountResult<SecurityChallengeSummary>> {
  try {
    return {
      success: true,
      data: summary(await startPassword(await getAccountSecurityContext(true), input)),
    };
  } catch (error) {
    return failure(error);
  }
}

export async function requestPasswordRecovery(): Promise<AccountResult<{ email: string }>> {
  try {
    const context = await getAccountSecurityContext(true);
    const profile = await readSecurityProfile();
    if (profile.id !== context.userId || !profile.email)
      throw new AccountRequestError('sign_in_required', 'Sign in again to continue.', 401);
    await accountSecurityStore.transaction(context.userId, async (tx) => {
      const now = new Date();
      const active = await tx.listChallenges();
      if (active.some((row) => ['committing', 'uncertain'].includes(row.state)))
        throw new AccountSecurityError(
          'A security change is still being checked. Finish checking its status first.',
          409,
        );
      const previous = await tx.lastAttempt('security-send');
      if (
        (previous && now.getTime() - previous.getTime() < 60_000) ||
        (await tx.countAttempts('security-send', new Date(now.getTime() - 15 * 60_000))) >= 3
      )
        throw new AccountSecurityError('Please wait before requesting another code.', 429);
      await tx.recordAttempt('security-send');
    });
    await requestAccountPasswordCode(profile.email);
    return { success: true, data: { email: profile.email } };
  } catch (error) {
    return failure(error);
  }
}

export async function readPendingSecurityChanges(): Promise<
  AccountResult<PendingSecurityChange[]>
> {
  try {
    const pending = await getPendingChallenges(await getAccountSecurityContext(true));
    return {
      success: true,
      data: pending.map((value) => ({
        ...summary(value),
        purpose: value.purpose,
        state: value.state,
        canResume: value.canResume,
      })),
    };
  } catch (error) {
    return failure(error);
  }
}

export async function checkEmailChange(input: unknown): Promise<
  AccountResult<{
    status: 'pending' | 'completed';
    profile?: UserProfileDataInterface;
  }>
> {
  try {
    const result = await checkEmail(await getAccountSecurityContext(true), input);
    return {
      success: true,
      data: { status: result.status, ...(result.profile ? { profile: result.profile } : {}) },
    };
  } catch (error) {
    return failure(error);
  }
}
