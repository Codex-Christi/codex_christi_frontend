import type { AccountResult } from '@/lib/auth/errors';
import type { UserProfileDataInterface } from '@/lib/types/user-profile/main-user-profile';

export interface SecurityChallengeSummary {
  challengeId: string;
  email: string;
  expiresAt: string;
  resendAt: string;
}

export interface PendingSecurityChange extends SecurityChallengeSummary {
  purpose: 'email' | 'password';
  state: string;
  canResume: boolean;
}

export interface SettingsCapabilities {
  emailChange: boolean;
  passwordChange: boolean;
  unavailableReason?: string;
}

export interface PasswordChangeInput {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export interface SettingsActions {
  updateProfile(input: FormData): Promise<AccountResult<UserProfileDataInterface>>;
  beginEmailChange(input: { newEmail: string }): Promise<AccountResult<SecurityChallengeSummary>>;
  verifyEmailChange(input: {
    challengeId: string;
    code: string;
  }): Promise<AccountResult<{ verified: true }>>;
  confirmEmailPassword(input: {
    challengeId: string;
    password: string;
  }): Promise<AccountResult<{ confirmed: true }>>;
  commitEmailChange(input: {
    challengeId: string;
    password: string;
  }): Promise<AccountResult<UserProfileDataInterface>>;
  cancelSecurityChange(input: { challengeId: string }): Promise<AccountResult<{ cancelled: true }>>;
  beginPasswordChange(input: PasswordChangeInput): Promise<AccountResult<SecurityChallengeSummary>>;
  completePasswordChange(
    input: PasswordChangeInput & { challengeId: string; code: string },
  ): Promise<AccountResult<{ signInRequired: true }>>;
  requestPasswordRecovery(): Promise<AccountResult<{ email: string }>>;
  readPendingSecurityChanges(): Promise<AccountResult<PendingSecurityChange[]>>;
  checkEmailChange(input: { challengeId: string }): Promise<
    AccountResult<{
      status: 'pending' | 'completed';
      profile?: UserProfileDataInterface;
    }>
  >;
  reconcilePasswordChange(input: {
    challengeId: string;
    newPassword: string;
  }): Promise<AccountResult<{ signInRequired: true }>>;
}
