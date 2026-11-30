'use client';

import { updateMyProfile } from '@/actions/account/profile';
import {
  beginEmailChange,
  verifyEmailChange,
  confirmEmailPassword,
  commitEmailChange,
  cancelSecurityChange,
  beginPasswordChange,
  requestPasswordRecovery,
  readPendingSecurityChanges,
  checkEmailChange,
} from '@/actions/account/security';
import {
  completeAccountPasswordChange,
  reconcileAccountPasswordChange,
} from '@/lib/account-security/password-change-client';
import type { SettingsActions, SettingsCapabilities } from '@/lib/account-security/types';
import ProfileSettingsPage from './ProfileSettingsPage';

const actions: SettingsActions = {
  updateProfile: updateMyProfile,
  beginEmailChange,
  verifyEmailChange,
  confirmEmailPassword,
  commitEmailChange,
  cancelSecurityChange,
  beginPasswordChange,
  completePasswordChange: completeAccountPasswordChange,
  requestPasswordRecovery,
  readPendingSecurityChanges,
  checkEmailChange,
  reconcilePasswordChange: reconcileAccountPasswordChange,
};

export default function ConnectedProfileSettings(props: {
  capabilities: SettingsCapabilities;
  initialSection: 'profile' | 'security' | 'preferences';
}) {
  return <ProfileSettingsPage {...props} actions={actions} />;
}
