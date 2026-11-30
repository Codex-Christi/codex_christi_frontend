'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, KeyRound, SlidersHorizontal, UserRound } from 'lucide-react';
import { useUserMainProfileStore } from '@/stores/userMainProfileStore';
import { useAccountAccess } from '@/components/UI/Auth/AccountAccessContext';
import type {
  SettingsActions,
  SettingsCapabilities,
  PendingSecurityChange,
} from '@/lib/account-security/types';
import { getAuthGeneration } from '@/lib/auth/session-generation';
import { getProfileFieldAvailability } from '@/lib/auth/profile-editability';
import BluePlanetImage from '@/components/UI/Home/BluePlanetImage';
import UserAvatar from '../UserAvatar';
import { countryLabel } from './CountryField';
import ProfileEditorDialog, { type ProfileFieldAvailability } from './ProfileEditorDialog';
import SecurityDialogs, { type SecurityDialogKind } from './SecurityDialogs';
import styles from './settings.module.css';

export type SettingsSection = 'profile' | 'security' | 'preferences';
export type ProfileSettingsPageProps = {
  actions: SettingsActions;
  capabilities: SettingsCapabilities;
  fieldAvailability?: ProfileFieldAvailability;
  initialSection?: SettingsSection;
};

export default function ProfileSettingsPage({
  actions,
  capabilities,
  fieldAvailability,
  initialSection = 'profile',
}: ProfileSettingsPageProps) {
  const profile = useUserMainProfileStore((state) => state.userMainProfile);
  const profileError = useUserMainProfileStore((state) => state.error);
  const retry = useUserMainProfileStore((state) => state.setProfileFromServer);
  const setProfile = useUserMainProfileStore((state) => state.setUserMainProfile);
  const accessible = useAccountAccess();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [profileOpen, setProfileOpen] = useState(false);
  const securityHeading = useRef<HTMLHeadingElement>(null);
  const pendingSecurityFocus = useRef(false);
  const [securityDialog, setSecurityDialog] = useState<SecurityDialogKind>(null);
  const [profileDirty, setProfileDirty] = useState(false);
  const [status, setStatus] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [pendingChanges, setPendingChanges] = useState<PendingSecurityChange[]>([]);
  const [pendingLoading, setPendingLoading] = useState(true);
  const [pendingError, setPendingError] = useState('');
  const [pendingVersion, setPendingVersion] = useState(0);
  const [pendingOperation, setPendingOperation] = useState<string | null>(null);
  const pendingOperationRef = useRef(false);
  const [passwordResultId, setPasswordResultId] = useState<string | null>(null);
  const readPendingSecurityChanges = actions.readPendingSecurityChanges;
  const refreshPending = useCallback(() => {
    setPendingLoading(true);
    setPendingVersion((previous) => previous + 1);
  }, []);
  const returnFocusTo = useCallback(() => {
    if (!pendingSecurityFocus.current) return null;
    pendingSecurityFocus.current = false;
    return accessible ? securityHeading.current : null;
  }, [accessible]);

  async function retryProfile() {
    if (retrying) return;
    setRetrying(true);
    try {
      await retry();
    } finally {
      setRetrying(false);
    }
  }

  useEffect(() => {
    if (!accessible || !profile?.id) return;
    let active = true;
    const generation = getAuthGeneration();
    readPendingSecurityChanges()
      .then((result) => {
        if (!active || generation !== getAuthGeneration()) return;
        if (result.success) {
          setPendingChanges(result.data);
          setPendingError('');
        } else setPendingError(result.error);
        setPendingLoading(false);
      })
      .catch(() => {
        if (!active || generation !== getAuthGeneration()) return;
        setPendingError(
          'Unable to check pending security changes. Try again before starting another change.',
        );
        setPendingLoading(false);
      });
    return () => {
      active = false;
    };
  }, [accessible, profile?.id, readPendingSecurityChanges, pendingVersion]);

  function closeSecurityDialog() {
    setSecurityDialog(null);
    setPasswordResultId(null);
    refreshPending();
  }

  async function pendingAction(change: PendingSecurityChange, action: 'check' | 'cancel') {
    if (pendingOperationRef.current || !accessible) return;
    const generation = getAuthGeneration();
    pendingOperationRef.current = true;
    setPendingOperation(change.challengeId);
    setPendingError('');
    try {
      if (action === 'check') {
        const result = await actions.checkEmailChange({ challengeId: change.challengeId });
        if (generation !== getAuthGeneration()) return;
        if (!result.success) {
          setPendingError(result.error);
          return;
        }
        if (result.data.status === 'completed') {
          if (result.data.profile) setProfile(result.data.profile);
          else await retry();
          if (generation !== getAuthGeneration()) return;
          setStatus('Your email change is confirmed.');
        } else
          setStatus(
            'Still checking. Do not start another change. Check this status again in a moment.',
          );
      } else {
        const result = await actions.cancelSecurityChange({ challengeId: change.challengeId });
        if (generation !== getAuthGeneration()) return;
        if (!result.success) {
          setPendingError(result.error);
          return;
        }
        setStatus('The pending request was cancelled. You can start again when you are ready.');
      }
    } catch {
      if (generation === getAuthGeneration())
        setPendingError(
          'Unable to check this request. Do not start another change until its status is confirmed.',
        );
    } finally {
      pendingOperationRef.current = false;
      if (generation === getAuthGeneration()) {
        setPendingOperation(null);
        refreshPending();
      }
    }
  }
  const nav = [
    { id: 'profile' as const, title: 'Profile', Icon: UserRound },
    { id: 'security' as const, title: 'Security', Icon: KeyRound },
    { id: 'preferences' as const, title: 'Preferences', Icon: SlidersHorizontal },
  ];
  const displayName =
    [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || 'Your profile';
  const value = (content?: string | null) =>
    content || <span className={styles.muted}>Not added</span>;
  const emailAvailability = profile ? getProfileFieldAvailability(profile).email : null;
  const hasInFlight = pendingChanges.some((change) =>
    ['committing', 'uncertain'].includes(change.state),
  );
  const emailInFlight = pendingChanges.some(
    (change) => change.purpose === 'email' && ['committing', 'uncertain'].includes(change.state),
  );
  const canStartSecurityChange =
    !pendingLoading && !pendingError && pendingChanges.length === 0 && !pendingOperation;

  return (
    <main className={styles.page}>
      <header className={styles.pageHeader}>
        <div>
          <h1>Settings</h1>
          <p>Manage your profile and account details.</p>
        </div>
        <Link href='/profile' className={styles.backLink} aria-label='Back to profile'>
          <ArrowLeft size={14} />
          <span>Back to profile</span>
        </Link>
        <BluePlanetImage className={styles.planet} alt='' aria-hidden='true' />
      </header>
      <div className={styles.layout}>
        <nav className={styles.navigation} aria-label='Settings sections'>
          <span className={styles.navigationLabel}>Account</span>
          {nav.map(({ id, title, Icon }) => (
            <button
              key={id}
              className={styles.navButton}
              type='button'
              aria-current={section === id ? 'page' : undefined}
              onClick={() => {
                setSection(id);
                setStatus('');
              }}
            >
              <Icon size={17} aria-hidden='true' />
              {title}
              {id === 'profile' && profileDirty && <span className={styles.draftTag}>Draft</span>}
            </button>
          ))}
        </nav>
        <div className={styles.content}>
          {profile && profileError && (
            <div className={styles.panel}>
              <p role='alert' className={styles.description}>
                Your profile could not refresh. Previously loaded details are still shown.
              </p>
              <button
                type='button'
                className={styles.button}
                disabled={retrying}
                onClick={retryProfile}
              >
                {retrying ? 'Loading…' : 'Retry'}
              </button>
            </div>
          )}
          {!profile ? (
            <div className={styles.loading}>
              {profileError ? (
                <>
                  <p role='alert'>{profileError}</p>
                  <button
                    type='button'
                    className={styles.button}
                    disabled={retrying}
                    onClick={retryProfile}
                  >
                    {retrying ? 'Loading…' : 'Try again'}
                  </button>
                </>
              ) : (
                <p role='status'>Loading your account details…</p>
              )}
            </div>
          ) : (
            <>
              {section === 'profile' && (
                <section aria-labelledby='settings-profile-title'>
                  <h2 className={styles.sectionHeading} id='settings-profile-title'>
                    Profile
                  </h2>
                  <p className={styles.description}>
                    Your identity and the details you share on Codex Christi.
                  </p>
                  {profileDirty && (
                    <div className={styles.draftBanner}>
                      <span>Your profile draft is kept here until you save or discard it.</span>
                      <button
                        type='button'
                        className={styles.linkButton}
                        onClick={() => setProfileOpen(true)}
                      >
                        Resume editing
                      </button>
                    </div>
                  )}
                  <div className={styles.panel}>
                    <div className={styles.identity}>
                      <UserAvatar height={64} width={64} className={styles.avatar} />
                      <div className={styles.identityText}>
                        <h3>{displayName}</h3>
                        <p>{profile.username ? `@${profile.username}` : 'Add your username'}</p>
                      </div>
                      <button
                        type='button'
                        className={styles.button}
                        disabled={!accessible}
                        onClick={() => {
                          setStatus('');
                          setProfileOpen(true);
                        }}
                      >
                        Edit profile
                      </button>
                    </div>
                    <dl className={styles.summary}>
                      <div className={styles.fullWidth}>
                        <dt>Bio</dt>
                        <dd>{value(profile.bio)}</dd>
                      </div>
                      <div>
                        <dt>Nationality</dt>
                        <dd>{value(countryLabel(profile.country))}</dd>
                      </div>
                      <div>
                        <dt>Gender</dt>
                        <dd>
                          {value(
                            profile.gender
                              ? profile.gender.charAt(0).toUpperCase() + profile.gender.slice(1)
                              : '',
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>Contact number</dt>
                        <dd>{value(profile.mobile_phone)}</dd>
                      </div>
                      <div>
                        <dt>Birthday</dt>
                        <dd>{value(profile.date_of_birth)}</dd>
                      </div>
                      <div className={styles.fullWidth}>
                        <dt>Website</dt>
                        <dd>{value(profile.website)}</dd>
                      </div>
                    </dl>
                  </div>
                  <div className={`${styles.panel} ${styles.manageRow}`}>
                    <div className={styles.manageText}>
                      <h3>Account security</h3>
                      <p>Manage your sign-in email and password.</p>
                    </div>
                    <button
                      type='button'
                      className={styles.linkButton}
                      onClick={() => setSection('security')}
                    >
                      Manage security <ArrowUpRight size={13} style={{ display: 'inline' }} />
                    </button>
                  </div>
                </section>
              )}
              {section === 'security' && (
                <section aria-labelledby='settings-security-title'>
                  <h2
                    className={styles.sectionHeading}
                    id='settings-security-title'
                    ref={securityHeading}
                    tabIndex={-1}
                  >
                    Security
                  </h2>
                  <p className={styles.description}>
                    Keep your sign-in details current and protect your account.
                  </p>
                  {pendingLoading && (
                    <p className={styles.note} role='status'>
                      Checking for pending security changes…
                    </p>
                  )}
                  {pendingChanges.map((change) => {
                    const inFlight = ['committing', 'uncertain'].includes(change.state);
                    return (
                      <div
                        key={change.challengeId}
                        className={`${styles.panel} ${styles.pendingCard}`}
                      >
                        <div className={styles.pendingHeading}>
                          <h3>
                            {change.purpose === 'email'
                              ? 'Email change pending'
                              : 'Password change pending'}
                          </h3>
                          <span className={styles.planned}>
                            {inFlight ? 'Checking result' : 'Pending'}
                          </span>
                        </div>
                        <p className={styles.note}>
                          {inFlight
                            ? 'The result has not been confirmed. Do not start another change or submit the change again.'
                            : change.canResume
                              ? 'This request is unfinished. Cancel it before starting again.'
                              : 'An unfinished request was started in another browser. Finish it there or wait for it to expire.'}
                        </p>
                        {change.purpose === 'email' && (
                          <p className={styles.helper}>Requested address: {change.email}</p>
                        )}
                        {!inFlight && (
                          <p className={styles.helper}>
                            Expires {new Date(change.expiresAt).toLocaleString()}.
                          </p>
                        )}
                        <div className={styles.pendingActions}>
                          {inFlight && change.purpose === 'email' && (
                            <button
                              type='button'
                              className={styles.button}
                              disabled={Boolean(pendingOperation) || pendingLoading}
                              onClick={() => pendingAction(change, 'check')}
                            >
                              {pendingOperation === change.challengeId
                                ? 'Checking…'
                                : 'Check email status'}
                            </button>
                          )}
                          {inFlight && change.purpose === 'password' && (
                            <button
                              type='button'
                              className={styles.button}
                              disabled={Boolean(pendingOperation) || pendingLoading}
                              onClick={() => {
                                setPasswordResultId(change.challengeId);
                                setSecurityDialog('password-result');
                              }}
                            >
                              Confirm password result
                            </button>
                          )}
                          {!inFlight && change.canResume && (
                            <button
                              type='button'
                              className={styles.button}
                              disabled={Boolean(pendingOperation) || pendingLoading}
                              onClick={() => pendingAction(change, 'cancel')}
                            >
                              {pendingOperation === change.challengeId
                                ? 'Cancelling…'
                                : 'Cancel request'}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {pendingError && (
                    <div className={styles.pendingReadError}>
                      <p className={styles.error} role='alert'>
                        {pendingError}
                      </p>
                      <button
                        type='button'
                        className={styles.linkButton}
                        disabled={pendingLoading || Boolean(pendingOperation)}
                        onClick={refreshPending}
                      >
                        Check pending requests again
                      </button>
                    </div>
                  )}
                  {hasInFlight && (
                    <p className={styles.note}>
                      Still checking. Do not start another change until the pending result is
                      confirmed.
                    </p>
                  )}
                  <div className={`${styles.panel} ${styles.manageRow}`}>
                    <div className={styles.manageText}>
                      <h3>{emailInFlight ? 'Last confirmed email' : 'Email address'}</h3>
                      <p>{profile.email || 'Email unavailable'}</p>
                      <p>
                        {emailInFlight
                          ? 'Check the pending request to confirm your current sign-in address.'
                          : 'Your current address stays active until you finish confirming a new one.'}
                      </p>
                      {emailAvailability?.editable === false && (
                        <p>
                          {emailAvailability.reason}
                          {emailAvailability.availableAt && (
                            <>
                              {' '}
                              Available{' '}
                              {new Date(emailAvailability.availableAt).toLocaleDateString()}.
                            </>
                          )}
                        </p>
                      )}
                    </div>
                    <button
                      type='button'
                      className={styles.button}
                      disabled={
                        !accessible ||
                        !profile.email ||
                        !capabilities.emailChange ||
                        !canStartSecurityChange ||
                        emailAvailability?.editable === false
                      }
                      onClick={() => {
                        setStatus('');
                        setSecurityDialog('email');
                      }}
                    >
                      Change email
                    </button>
                  </div>
                  <div className={`${styles.panel} ${styles.manageRow}`}>
                    <div className={styles.manageText}>
                      <h3>Password</h3>
                      <p>Change your password using your current password and an email code.</p>
                    </div>
                    <button
                      type='button'
                      className={styles.button}
                      disabled={
                        !accessible ||
                        !profile.email ||
                        !capabilities.passwordChange ||
                        !canStartSecurityChange
                      }
                      onClick={() => {
                        setStatus('');
                        setSecurityDialog('password');
                      }}
                    >
                      Change password
                    </button>
                  </div>
                  {(!capabilities.emailChange || !capabilities.passwordChange) && (
                    <p className={styles.note}>
                      {capabilities.unavailableReason ||
                        'Some security changes are temporarily unavailable. Please try again later.'}
                    </p>
                  )}
                  <button
                    type='button'
                    className={styles.linkButton}
                    disabled={
                      !accessible ||
                      !profile.email ||
                      hasInFlight ||
                      pendingLoading ||
                      Boolean(pendingError)
                    }
                    onClick={() => setSecurityDialog('recovery')}
                  >
                    Forgot your password? Recover access
                  </button>
                </section>
              )}
              {section === 'preferences' && (
                <section aria-labelledby='settings-preferences-title'>
                  <h2 className={styles.sectionHeading} id='settings-preferences-title'>
                    Preferences
                  </h2>
                  <p className={styles.description}>
                    More ways to personalize your experience are planned.
                  </p>
                  <div className={`${styles.panel} ${styles.manageRow}`}>
                    <div className={styles.manageText}>
                      <h3>Communication preferences</h3>
                      <p>
                        Notification and email preferences will be available here when supported.
                      </p>
                    </div>
                    <span className={styles.planned}>Planned</span>
                  </div>
                </section>
              )}
              {status && (
                <p className={styles.status} role='status'>
                  {status}
                </p>
              )}
              <ProfileEditorDialog
                profile={profile}
                open={profileOpen}
                onOpenChange={setProfileOpen}
                updateProfile={actions.updateProfile}
                onDraftChange={setProfileDirty}
                fieldAvailability={fieldAvailability}
                returnFocusTo={returnFocusTo}
                onSecurity={() => {
                  pendingSecurityFocus.current = true;
                  setSection('security');
                  setStatus(profileDirty ? 'Your profile draft has been kept.' : '');
                }}
                onSaved={(saved) => {
                  setProfile(saved);
                  setStatus('Your profile changes have been saved.');
                }}
              />
              <SecurityDialogs
                kind={securityDialog}
                actions={actions}
                email={profile.email || ''}
                onClose={closeSecurityDialog}
                onActionSettled={refreshPending}
                onStatusNeeded={() => {
                  closeSecurityDialog();
                  setStatus('Your request needs a status check before another change.');
                }}
                passwordResultChallengeId={passwordResultId}
                onRecovery={() => setSecurityDialog('recovery')}
                onEmailSaved={(saved) => {
                  setProfile(saved);
                  setStatus('Your email address has been updated.');
                }}
              />
            </>
          )}
        </div>
      </div>
    </main>
  );
}
