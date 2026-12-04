import type { SettingsActions } from '@/lib/account-security/types';
import type { AccountResult } from '@/lib/auth/errors';
import type { ShippingAddressFormData } from '@/lib/types/shipping-address-schema';
import { fixtureProfile, fixtureShopProfile, fixtureState } from './account-mocks';

export const calls: string[] = [];
Object.assign(window, { accountFixtureCalls: calls });

async function result<const T extends object>(name: string, data: T): Promise<AccountResult<T>> {
  calls.push(name);
  if (fixtureState === 'busy') return new Promise<never>(() => {});
  if (fixtureState === 'server-error')
    return {
      success: false,
      code: 'unavailable',
      error: 'This request is temporarily unavailable. Please try again.',
    };
  return { success: true, ...data, data };
}
export const loginUser = () =>
  result('sign-in', { sessionState: { isAuthenticated: true, user_id: 'fixture-account' } });
export const logoutUser = () => result('sign-out', {});
export const registerAccount = () => result('sign-up', { email: 'maya@example.test' });
export const requestPasswordCode = () => result('reset-code', {});
export const verifyAccountCode = () => result('verify-code', {});
export const resendAccountCode = () => result('resend-code', {});
export const resetPasswordAndSignOut = () => result('reset-password', {});
export const updateMyProfile = (input: FormData) =>
  result('save-profile', {
    ...fixtureProfile,
    ...Object.fromEntries([...input.entries()].filter(([, value]) => typeof value === 'string')),
  });
export const updateMyShippingAddress = (input: ShippingAddressFormData) =>
  result('save-address', { ...fixtureShopProfile, data: { ...fixtureShopProfile.data, ...input } });
const challenge = {
  challengeId: 'fixture-challenge',
  email: 'new@example.test',
  expiresAt: '2027-01-01T00:00:00.000Z',
  resendAt: '2026-01-01T00:00:00.000Z',
};
export const accountActions: SettingsActions = {
  updateProfile: updateMyProfile,
  readPendingSecurityChanges: async () =>
    fixtureState === 'pending-error'
      ? {
          success: false,
          error: 'Pending security changes could not load. Please try again.',
          code: 'unavailable',
        }
      : {
          success: true,
          data:
            fixtureState === 'pending'
              ? [{ ...challenge, purpose: 'email', state: 'uncertain', canResume: true }]
              : [],
        },
  beginEmailChange: () => result('begin-email', challenge),
  verifyEmailChange: () => result('verify-email', { verified: true }),
  confirmEmailPassword: () => result('confirm-password', { confirmed: true }),
  commitEmailChange: () => result('commit-email', fixtureProfile),
  cancelSecurityChange: () => result('cancel-change', { cancelled: true }),
  beginPasswordChange: () =>
    result('begin-password', { ...challenge, email: fixtureProfile.email }),
  completePasswordChange: () => result('complete-password', { signInRequired: true }),
  requestPasswordRecovery: () => result('password-recovery', { email: 'maya@example.test' }),
  checkEmailChange: () => result('check-email', { status: 'pending' }),
  reconcilePasswordChange: () => result('check-password', { signInRequired: true }),
};
