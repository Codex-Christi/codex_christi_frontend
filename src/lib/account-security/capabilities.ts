import 'server-only';

import { isUserSecurityDatabaseConfigured } from '@/lib/prisma/userSecurity/userSecurityPrisma';
import type { SettingsCapabilities } from './types';

export function getSettingsCapabilities(): SettingsCapabilities {
  const database = isUserSecurityDatabaseConfigured();
  const emailChange = database && Boolean(process.env.CODEX_PRIMARY_MAIL_AGENT_TOKEN?.trim());
  return {
    emailChange,
    passwordChange: database,
    ...(!database || !emailChange
      ? {
          unavailableReason:
            'Some security changes are temporarily unavailable. Please try again later.',
        }
      : {}),
  };
}
