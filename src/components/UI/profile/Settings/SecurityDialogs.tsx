'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useAccountAccess } from '@/components/UI/Auth/AccountAccessContext';
import type {
  SettingsActions,
  SecurityChallengeSummary,
  PasswordChangeInput,
} from '@/lib/account-security/types';
import type { AccountResult } from '@/lib/auth/errors';
import type { UserProfileDataInterface } from '@/lib/types/user-profile/main-user-profile';
import {
  emailSchema,
  loginPasswordSchema,
  newPasswordSchema,
  otpSchema,
} from '@/lib/formSchemas/auth-fields';
import { getAuthGeneration } from '@/lib/auth/session-generation';
import { authFlowUrl, getAuthRoutes } from '@/lib/auth/domain-routing';
import { clearPrivateClientState, publishSessionChange } from '@/lib/auth/client-session';
import useAuthStore from '@/stores/authStore';
import SettingsModal from './SettingsModal';
import styles from './settings.module.css';

export type SecurityDialogKind = 'email' | 'password' | 'recovery' | 'password-result' | null;
type CommonProps = {
  actions: SettingsActions;
  onClose: () => void;
  onActionSettled?: () => void;
  onStatusNeeded?: () => void;
};

function useSecurityRequest(onSettled?: () => void) {
  const accessible = useAccountAccess();
  const mounted = useRef(true);
  const active = useRef(false);
  const lastFailureRef = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function run<T>(request: () => Promise<AccountResult<T>>) {
    if (!accessible || active.current) return null;
    const generation = getAuthGeneration();
    active.current = true;
    lastFailureRef.current = null;
    setBusy(true);
    setError('');
    try {
      const result = await request();
      if (!mounted.current || generation !== getAuthGeneration()) return null;
      if (!result.success) {
        lastFailureRef.current =
          result.securityCode ?? (result.code === 'unavailable' ? 'RESULT_UNCERTAIN' : result.code);
        setError(result.error);
        return null;
      }
      return result.data;
    } catch {
      lastFailureRef.current = 'RESULT_UNCERTAIN';
      if (mounted.current && generation === getAuthGeneration())
        setError('Unable to complete this request. Please try again.');
      return null;
    } finally {
      active.current = false;
      if (mounted.current && generation === getAuthGeneration()) {
        setBusy(false);
        onSettled?.();
      }
    }
  }
  return {
    busy,
    error,
    setError,
    run,
    isRunning: () => active.current,
    failureCode: () => lastFailureRef.current,
  };
}

async function signInAfterPasswordChange() {
  const cleanup = clearPrivateClientState().catch(() => undefined);
  const cleanupGeneration = getAuthGeneration();
  await cleanup;
  if (getAuthGeneration() !== cleanupGeneration) return;
  useAuthStore.getState().setSessionState({ isAuthenticated: false, user_id: null });
  publishSessionChange('logout');
  window.location.assign(
    authFlowUrl(getAuthRoutes(window.location.hostname).login, { next: '/profile/settings' }),
  );
}

function PasswordField({
  label,
  value,
  onChange,
  newPassword,
  autoFocus,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  newPassword?: boolean;
  autoFocus?: boolean;
}) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      <div className={styles.passwordControl}>
        <input
          id={id}
          className={styles.input}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onBlur={(event) => onChange(event.currentTarget.value)}
          maxLength={1024}
          autoComplete={newPassword ? 'new-password' : 'current-password'}
          aria-label={label}
          autoFocus={autoFocus}
          spellCheck={false}
        />
        <button
          type='button'
          className={styles.passwordToggle}
          aria-label={`${visible ? 'Hide' : 'Show'} ${label.toLowerCase()}`}
          aria-pressed={visible}
          onClick={() => setVisible((previous) => !previous)}
        >
          {visible ? 'Hide' : 'Show'}
        </button>
      </div>
    </div>
  );
}

function CodeField({ value, onChange }: { value: string; onChange: (code: string) => void }) {
  const id = useId();
  return (
    <label className={styles.field} htmlFor={id}>
      <span className={styles.fieldLabel}>Six-digit code</span>
      <input
        className={`${styles.input} ${styles.codeInput}`}
        id={id}
        aria-label='Six-digit code'
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
        autoComplete='one-time-code'
        inputMode='numeric'
        pattern='[0-9]{6}'
        maxLength={6}
        placeholder='000000'
      />
    </label>
  );
}

function EmailChangeDialog({
  actions,
  email,
  onClose,
  onSaved,
  onActionSettled,
  onStatusNeeded,
}: CommonProps & { email: string; onSaved: (profile: UserProfileDataInterface) => void }) {
  const [step, setStep] = useState(0);
  const [newEmail, setNewEmail] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState<SecurityChallengeSummary | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const request = useSecurityRequest(onActionSettled);
  const inputId = useId();
  const emailInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!challenge || step !== 1) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [challenge, step]);
  const resendSeconds = challenge
    ? Math.max(0, Math.ceil((Date.parse(challenge.resendAt) - now) / 1000))
    : 0;

  async function next() {
    if (request.isRunning()) return;
    if (step === 0) {
      const parsed = emailSchema.safeParse(emailInput.current?.value ?? newEmail);
      if (!parsed.success) {
        request.setError(parsed.error.issues[0].message);
        return;
      }
      if (parsed.data.toLowerCase() === email.toLowerCase()) {
        request.setError('Enter an email address that is different from your current address.');
        return;
      }
      const result = await request.run(() => actions.beginEmailChange({ newEmail: parsed.data }));
      if (result) {
        setChallenge(result);
        setStep(1);
      }
    } else if (step === 1 && challenge) {
      if (!otpSchema.safeParse(code).success) {
        request.setError('Enter the six-digit code from your new email.');
        return;
      }
      const result = await request.run(() =>
        actions.verifyEmailChange({ challengeId: challenge.challengeId, code }),
      );
      if (result) {
        setCode('');
        setStep(2);
      }
    } else if (step === 2 && challenge) {
      const parsed = loginPasswordSchema.safeParse(password);
      if (!parsed.success) {
        request.setError(parsed.error.issues[0].message);
        return;
      }
      const result = await request.run(() =>
        actions.confirmEmailPassword({ challengeId: challenge.challengeId, password }),
      );
      if (result) setStep(3);
    } else if (step === 3 && challenge) {
      const generation = getAuthGeneration();
      const result = await request.run(() =>
        actions.commitEmailChange({ challengeId: challenge.challengeId, password }),
      );
      if (result) {
        setPassword('');
        onSaved(result);
        onClose();
      } else if (generation === getAuthGeneration()) {
        if (request.failureCode() === 'PASSWORD_PROOF_EXPIRED') {
          setPassword('');
          setStep(2);
        } else if (
          [
            'RESULT_UNCERTAIN',
            'CHANGE_IN_PROGRESS',
            'CHALLENGE_EXPIRED',
            'CODE_LIMIT',
            'CHALLENGE_STATE',
          ].includes(request.failureCode() || '')
        ) {
          setPassword('');
          onStatusNeeded?.();
        }
      }
    }
  }

  async function resend() {
    if (!challenge || request.busy || resendSeconds > 0) return;
    const result = await request.run(() => actions.beginEmailChange({ newEmail: challenge.email }));
    if (result) {
      setChallenge(result);
      setCode('');
    }
  }

  return (
    <SettingsModal
      open
      onRequestClose={onClose}
      title='Change email'
      description='Verify your new email address, confirm your account password, and review the change before saving.'
      step={`${step + 1} / 4`}
      busy={request.busy}
      onSubmit={next}
      footer={
        <div className={styles.actions}>
          <button type='button' className={styles.button} disabled={request.busy} onClick={onClose}>
            {challenge ? 'Close' : 'Cancel'}
          </button>
          <button
            type='submit'
            className={`${styles.button} ${step === 3 ? styles.primary : styles.whiteButton}`}
            disabled={request.busy}
          >
            {request.busy
              ? 'Please wait…'
              : [
                  'Send verification code',
                  'Verify email',
                  'Confirm password',
                  'Confirm email change',
                ][step]}
          </button>
        </div>
      }
    >
      {step === 0 && (
        <>
          <p className={styles.note}>
            Your current address stays active until you complete all steps and confirm the change.
          </p>
          <div className={styles.review}>
            <p>Current email</p>
            <strong>{email}</strong>
          </div>
          <label className={styles.field} htmlFor={inputId}>
            <span className={styles.fieldLabel}>New email address</span>
            <input
              className={styles.input}
              ref={emailInput}
              id={inputId}
              type='email'
              autoComplete='email'
              inputMode='email'
              maxLength={254}
              value={newEmail}
              placeholder='you@example.com'
              onChange={(event) => {
                setNewEmail(event.target.value);
                request.setError('');
              }}
            />
          </label>
        </>
      )}
      {step === 1 && challenge && (
        <>
          <p className={styles.note}>
            Enter the code sent to <strong>{challenge.email}</strong>. Your current email is still{' '}
            <strong>{email}</strong>.
          </p>
          <CodeField
            value={code}
            onChange={(value) => {
              setCode(value);
              request.setError('');
            }}
          />
          <p className={styles.helper}>
            Code expires{' '}
            {new Date(challenge.expiresAt).toLocaleTimeString([], {
              hour: 'numeric',
              minute: '2-digit',
            })}
            .
          </p>
          <button
            type='button'
            className={styles.linkButton}
            disabled={request.busy || resendSeconds > 0}
            onClick={resend}
          >
            {resendSeconds > 0 ? `Resend code in ${resendSeconds}s` : 'Resend code'}
          </button>
          <p className={styles.helper}>
            If you just requested a code, wait a moment before requesting another.
          </p>
        </>
      )}
      {step === 2 && (
        <>
          <p className={styles.note}>
            Your new address has been confirmed. Enter your current account password to authorize
            this change.
          </p>
          <PasswordField
            label='Current account password'
            value={password}
            onChange={(value) => {
              setPassword(value);
              request.setError('');
            }}
          />
          <p className={styles.helper}>Your email will change after the final confirmation.</p>
        </>
      )}
      {step === 3 && challenge && (
        <>
          <p className={styles.note}>Review your new sign-in email before saving.</p>
          <div className={styles.review}>
            <p>Current email</p>
            <strong>{email}</strong>
          </div>
          <div className={styles.review}>
            <p>New email</p>
            <strong>{challenge.email}</strong>
          </div>
          <p className={styles.note}>Use your new address the next time you sign in.</p>
        </>
      )}
      {request.error && (
        <p className={styles.error} role='alert'>
          {request.error}
        </p>
      )}
    </SettingsModal>
  );
}

function PasswordChangeDialog({
  actions,
  onClose,
  onRecovery,
  onActionSettled,
  onStatusNeeded,
}: CommonProps & { onRecovery: () => void }) {
  const [values, setValues] = useState<PasswordChangeInput>({
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
  });
  const [challenge, setChallenge] = useState<SecurityChallengeSummary | null>(null);
  const [code, setCode] = useState('');
  const request = useSecurityRequest(onActionSettled);
  function change(field: keyof PasswordChangeInput, value: string) {
    setValues((previous) => ({ ...previous, [field]: value }));
    request.setError('');
  }

  async function submit() {
    if (request.isRunning()) return;
    if (!challenge) {
      const current = loginPasswordSchema.safeParse(values.currentPassword);
      const next = newPasswordSchema.safeParse(values.newPassword);
      if (!current.success) {
        request.setError(`Current password: ${current.error.issues[0].message}`);
        return;
      }
      if (!next.success) {
        request.setError(`New password: ${next.error.issues[0].message}`);
        return;
      }
      if (values.newPassword !== values.confirmPassword) {
        request.setError('Your new passwords do not match.');
        return;
      }
      if (values.currentPassword === values.newPassword) {
        request.setError('Choose a new password that is different from your current password.');
        return;
      }
      const result = await request.run(() => actions.beginPasswordChange(values));
      if (result) {
        setChallenge(result);
      }
    } else {
      if (!otpSchema.safeParse(code).success) {
        request.setError('Enter the six-digit code sent to your account email.');
        return;
      }
      const generation = getAuthGeneration();
      const result = await request.run(() =>
        actions.completePasswordChange({ ...values, challengeId: challenge.challengeId, code }),
      );
      if (!result) {
        if (
          generation === getAuthGeneration() &&
          [
            'RESULT_UNCERTAIN',
            'CHANGE_IN_PROGRESS',
            'CODE_LIMIT',
            'CHALLENGE_EXPIRED',
            'CHALLENGE_STATE',
          ].includes(request.failureCode() || '')
        ) {
          setValues({ currentPassword: '', newPassword: '', confirmPassword: '' });
          setCode('');
          onStatusNeeded?.();
        }
        return;
      }
      setValues({ currentPassword: '', newPassword: '', confirmPassword: '' });
      setCode('');
      await signInAfterPasswordChange();
    }
  }

  return (
    <SettingsModal
      open
      onRequestClose={onClose}
      title='Change password'
      description='Confirm your current password and choose a new one. A verification code sent to your account email completes the change.'
      busy={request.busy}
      step={challenge ? '2 / 2' : '1 / 2'}
      onSubmit={submit}
      footer={
        <div className={styles.actions}>
          <button type='button' className={styles.button} disabled={request.busy} onClick={onClose}>
            {challenge ? 'Close' : 'Cancel'}
          </button>
          <button
            type='submit'
            className={`${styles.button} ${styles.primary}`}
            disabled={request.busy}
          >
            {request.busy ? 'Please wait…' : challenge ? 'Confirm password change' : 'Continue'}
          </button>
        </div>
      }
    >
      {!challenge ? (
        <>
          <p className={styles.note}>
            Confirm your current password, then choose a new password. We will send a code to your
            account email to complete the change.
          </p>
          <PasswordField
            label='Current account password'
            value={values.currentPassword}
            onChange={(value) => change('currentPassword', value)}
          />
          <PasswordField
            label='New password'
            value={values.newPassword}
            onChange={(value) => change('newPassword', value)}
            newPassword
          />
          <p className={styles.helper}>
            Use at least 8 characters with uppercase and lowercase letters, a number, and a symbol.
          </p>
          <div style={{ height: 14 }} />
          <PasswordField
            label='Confirm new password'
            value={values.confirmPassword}
            onChange={(value) => change('confirmPassword', value)}
            newPassword
          />
          <button
            type='button'
            className={styles.linkButton}
            disabled={request.busy}
            onClick={onRecovery}
          >
            Forgot password?
          </button>
        </>
      ) : (
        <>
          <p className={styles.note}>
            Enter the code sent to <strong>{challenge.email}</strong>. Your password has not changed
            yet.
          </p>
          <CodeField
            value={code}
            onChange={(value) => {
              setCode(value);
              request.setError('');
            }}
          />
          <p className={styles.helper}>
            You will be asked to sign in again after the password change is confirmed.
          </p>
        </>
      )}
      {request.error && (
        <p className={styles.error} role='alert'>
          {request.error}
        </p>
      )}
    </SettingsModal>
  );
}

function PasswordResultDialog({
  actions,
  challengeId,
  onClose,
  onActionSettled,
}: CommonProps & { challengeId: string }) {
  const [newPassword, setNewPassword] = useState('');
  const request = useSecurityRequest(onActionSettled);
  async function checkResult() {
    if (request.isRunning()) return;
    const parsed = loginPasswordSchema.safeParse(newPassword);
    if (!parsed.success) {
      request.setError('Enter the new password you submitted with this request.');
      return;
    }
    const result = await request.run(() =>
      actions.reconcilePasswordChange({ challengeId, newPassword }),
    );
    if (!result) return;
    setNewPassword('');
    await signInAfterPasswordChange();
  }
  return (
    <SettingsModal
      open
      title='Confirm password result'
      description='Check whether your previously submitted password change completed. This does not submit another password change.'
      onRequestClose={onClose}
      onSubmit={checkResult}
      busy={request.busy}
      footer={
        <div className={styles.actions}>
          <button type='button' className={styles.button} disabled={request.busy} onClick={onClose}>
            Close
          </button>
          <button
            type='submit'
            className={`${styles.button} ${styles.primary}`}
            disabled={request.busy}
          >
            {request.busy ? 'Checking…' : 'Confirm result'}
          </button>
        </div>
      }
    >
      <p className={styles.note}>
        The result of your password change has not been confirmed. Enter the new password you
        submitted so we can check it. This will not send another reset request.
      </p>
      <PasswordField
        label='New password you submitted'
        value={newPassword}
        newPassword
        onChange={(value) => {
          setNewPassword(value);
          request.setError('');
        }}
      />
      <p className={styles.helper}>
        When confirmed, you will be asked to sign in again. Do not start another change while this
        result is pending.
      </p>
      {request.error && (
        <p className={styles.error} role='alert'>
          {request.error}
        </p>
      )}
    </SettingsModal>
  );
}

function RecoveryDialog({
  actions,
  email,
  onClose,
  onActionSettled,
}: CommonProps & { email: string }) {
  const request = useSecurityRequest(onActionSettled);
  async function recover() {
    const result = await request.run(() => actions.requestPasswordRecovery());
    if (result)
      window.location.assign(
        authFlowUrl(getAuthRoutes(window.location.hostname).reset, {
          email: result.email,
          next: '/profile/settings',
        }),
      );
  }
  return (
    <SettingsModal
      open
      onRequestClose={onClose}
      title='Reset password'
      description='Send a password recovery code to your current account email.'
      busy={request.busy}
      onSubmit={recover}
      footer={
        <div className={styles.actions}>
          <button type='button' className={styles.button} disabled={request.busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type='submit'
            className={`${styles.button} ${styles.primary}`}
            disabled={request.busy}
          >
            {request.busy ? 'Sending…' : 'Send recovery code'}
          </button>
        </div>
      }
    >
      <p className={styles.note}>
        We will send a recovery code to your account email. You can then reset your password.
      </p>
      <div className={styles.review}>
        <p>Account email</p>
        <strong>{email}</strong>
      </div>
      {request.error && (
        <p className={styles.error} role='alert'>
          {request.error}
        </p>
      )}
    </SettingsModal>
  );
}

export default function SecurityDialogs({
  kind,
  actions,
  email,
  onClose,
  onRecovery,
  onEmailSaved,
  onActionSettled,
  onStatusNeeded,
  passwordResultChallengeId,
}: {
  kind: SecurityDialogKind;
  actions: SettingsActions;
  email: string;
  onClose: () => void;
  onRecovery: () => void;
  onEmailSaved: (profile: UserProfileDataInterface) => void;
  onActionSettled?: () => void;
  onStatusNeeded?: () => void;
  passwordResultChallengeId?: string | null;
}) {
  if (kind === 'email')
    return (
      <EmailChangeDialog
        actions={actions}
        email={email}
        onClose={onClose}
        onSaved={onEmailSaved}
        onActionSettled={onActionSettled}
        onStatusNeeded={onStatusNeeded}
      />
    );
  if (kind === 'password')
    return (
      <PasswordChangeDialog
        actions={actions}
        onClose={onClose}
        onRecovery={onRecovery}
        onActionSettled={onActionSettled}
        onStatusNeeded={onStatusNeeded}
      />
    );
  if (kind === 'recovery')
    return (
      <RecoveryDialog
        actions={actions}
        email={email}
        onClose={onClose}
        onActionSettled={onActionSettled}
      />
    );
  if (kind === 'password-result' && passwordResultChallengeId)
    return (
      <PasswordResultDialog
        actions={actions}
        challengeId={passwordResultChallengeId}
        onClose={onClose}
        onActionSettled={onActionSettled}
      />
    );
  return null;
}
