'use client';

import type { Dispatch, SetStateAction } from 'react';
import { useRouter } from 'next/navigation';
import { updateMyProfile } from '@/actions/account/profile';
import { getProfileFieldAvailability } from '@/lib/auth/profile-editability';
import { useUserMainProfileStore } from '@/stores/userMainProfileStore';
import ProfileEditorDialog from '../Settings/ProfileEditorDialog';

export default function EditProfileModal({
  isActive,
  setIsActive,
  onSaved,
}: {
  isActive: boolean;
  setIsActive: Dispatch<SetStateAction<boolean>>;
  onSaved?: () => void;
}) {
  const router = useRouter();
  const profile = useUserMainProfileStore((state) => state.userMainProfile);
  const setProfile = useUserMainProfileStore((state) => state.setUserMainProfile);

  if (!profile) return null;

  return (
    <ProfileEditorDialog
      open={isActive}
      onOpenChange={setIsActive}
      profile={profile}
      updateProfile={updateMyProfile}
      onSaved={(saved) => {
        setProfile(saved);
        onSaved?.();
      }}
      fieldAvailability={getProfileFieldAvailability(profile)}
      onSecurity={() => {
        setIsActive(false);
        router.push('/profile/settings?section=security');
      }}
    />
  );
}
