import type { UserProfileDataInterface } from '../types/user-profile/main-user-profile';

export const PROFILE_COOLDOWNS = {
  username: 'next_username_update',
  first_name: 'next_first_name_update',
  last_name: 'next_last_name_update',
  email: 'next_email_update',
  date_of_birth: 'next_dob_update',
  country: 'next_country_update',
  gender: 'next_gender_update',
} as const;

export interface ProfileFieldAvailability {
  editable: boolean;
  reason?: string;
  availableAt?: string;
}

export function getProfileFieldAvailability(profile: UserProfileDataInterface, now = Date.now()) {
  return Object.fromEntries(
    Object.entries(PROFILE_COOLDOWNS).map(([field, key]) => {
      const value = profile[key];
      if (!value) return [field, { editable: true }];
      const timestamp = Date.parse(value);
      if (!Number.isFinite(timestamp))
        return [field, { editable: false, reason: 'Edit availability could not be confirmed.' }];
      return timestamp > now
        ? [
            field,
            {
              editable: false,
              availableAt: new Date(timestamp).toISOString(),
              reason: 'This field is temporarily locked.',
            },
          ]
        : [field, { editable: true }];
    }),
  ) as Record<keyof typeof PROFILE_COOLDOWNS, ProfileFieldAvailability>;
}
