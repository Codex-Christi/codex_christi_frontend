'use client';
import ContentContainer from '@/components/UI/profile/ContentContainer';
import ProfileBanner from '@/components/UI/profile/ProfileBanner';
import ProfileContainer from '@/components/UI/profile/ProfileContainer';
import EditProfileModal from './Edit/EditProfileModal';
import { type SetStateAction, useEffect, useState } from 'react';
import AccountLoadError from '../Auth/AccountLoadError';
import { useUserMainProfileStore } from '@/stores/userMainProfileStore';
import { useAuthStore } from '@/stores/authStore';
import settingsStyles from './Settings/settings.module.css';

// Interfaces

// main component
const ProfilePageMainComponent: React.FC = ({}) => {
  // Hooks
  const [{ isActive, savedFor }, setEditor] = useState<{
    isActive: boolean;
    savedFor: string | null;
  }>({ isActive: false, savedFor: null });
  const accountOwnerId = useAuthStore((state) => state.accountOwnerId);
  const { error, setProfileFromServer } = useUserMainProfileStore();
  function setIsActive(next: SetStateAction<boolean>) {
    setEditor((previous) => {
      const isActive = typeof next === 'function' ? next(previous.isActive) : next;
      return { ...previous, isActive, savedFor: isActive ? null : previous.savedFor };
    });
  }
  useEffect(
    () =>
      useAuthStore.subscribe((current, previous) => {
        if (current.accountOwnerId !== previous.accountOwnerId)
          setEditor((editor) => ({ ...editor, savedFor: null }));
      }),
    [],
  );
  const confirmation =
    !isActive && savedFor !== null && savedFor === accountOwnerId
      ? 'Your profile changes have been saved.'
      : '';

  //   Main JSX
  return (
    <>
      <EditProfileModal
        isActive={isActive}
        setIsActive={setIsActive}
        onSaved={() => setEditor((editor) => ({ ...editor, savedFor: accountOwnerId }))}
      />
      <ContentContainer>
        <AccountLoadError message={error} retry={setProfileFromServer} />
        <div className='bg-[#0D0D0D]/30 backdrop-blur-lg rounded-[10px]'>
          <ProfileBanner isActive={isActive} setIsActive={setIsActive} />
          <p
            role='status'
            aria-live='polite'
            aria-atomic='true'
            className={confirmation ? `${settingsStyles.status} px-4 sm:px-6` : undefined}
          >
            {confirmation}
          </p>

          <ProfileContainer />
        </div>
      </ContentContainer>
    </>
  );
};

export default ProfilePageMainComponent;
