'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Camera, Pencil } from 'lucide-react';
import { useAccountAccess } from '@/components/UI/Auth/AccountAccessContext';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/UI/primitives/alert-dialog';
import { profilePhotoSchema, profileTextUpdateSchema } from '@/lib/formSchemas/profile-fields';
import { getAuthGeneration } from '@/lib/auth/session-generation';
import { getProfileFieldAvailability } from '@/lib/auth/profile-editability';
import { useEditUserMainProfileStore } from '@/stores/editUserProfileStore';
import type { SettingsActions } from '@/lib/account-security/types';
import type { UserProfileDataInterface } from '@/lib/types/user-profile/main-user-profile';
import UserAvatar from '../UserAvatar';
import CountryField from './CountryField';
import SettingsModal from './SettingsModal';
import styles from './settings.module.css';

export const PROFILE_FIELDS = [
  'first_name',
  'last_name',
  'username',
  'bio',
  'country',
  'gender',
  'mobile_phone',
  'date_of_birth',
  'website',
] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];
const PROFILE_FIELD_LABELS: Record<ProfileField, string> = {
  first_name: 'First name',
  last_name: 'Last name',
  username: 'Username',
  bio: 'Bio',
  country: 'Nationality',
  gender: 'Gender',
  mobile_phone: 'Contact number',
  date_of_birth: 'Birthday',
  website: 'Website',
};
type ProfileValues = Record<ProfileField, string>;
export type ProfileFieldAvailability = Partial<
  Record<ProfileField, { editable: boolean; reason?: string; availableAt?: string }>
>;
type Draft = { baseline: ProfileValues; values: ProfileValues; photo?: File };

export type ProfileEditorDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile: UserProfileDataInterface;
  updateProfile: SettingsActions['updateProfile'];
  onSaved?: (profile: UserProfileDataInterface) => void;
  onSecurity?: () => void;
  returnFocusTo?: () => HTMLElement | null;
  onDraftChange?: (dirty: boolean) => void;
  fieldAvailability?: ProfileFieldAvailability;
};

function profileValues(profile: UserProfileDataInterface): ProfileValues {
  return Object.fromEntries(
    PROFILE_FIELDS.map((field) => [field, profile[field] ?? '']),
  ) as ProfileValues;
}

function restoredDraft(profile: UserProfileDataInterface): Draft | null {
  const pending = useEditUserMainProfileStore.getState().userEditData;
  if (!pending) return null;
  const baseline = profileValues(profile);
  const values = { ...baseline };
  for (const field of PROFILE_FIELDS) {
    if (typeof pending[field] === 'string') values[field] = pending[field];
  }
  const photo = pending.profile_pic instanceof File ? pending.profile_pic : undefined;
  return photo || PROFILE_FIELDS.some((field) => values[field] !== baseline[field])
    ? { baseline, values, photo }
    : null;
}

function persistDraft(draft: Draft | null) {
  const snapshot: Partial<UserProfileDataInterface> = {};
  if (draft) {
    for (const field of PROFILE_FIELDS) {
      if (draft.values[field] !== draft.baseline[field]) snapshot[field] = draft.values[field];
    }
    if (draft.photo) snapshot.profile_pic = draft.photo;
  }
  useEditUserMainProfileStore
    .getState()
    .setUserEditData(Object.keys(snapshot).length ? snapshot : null);
}

export default function ProfileEditorDialog({
  open,
  onOpenChange,
  profile,
  updateProfile,
  onSaved,
  onSecurity,
  returnFocusTo,
  onDraftChange,
  fieldAvailability: suppliedAvailability,
}: ProfileEditorDialogProps) {
  const accessible = useAccountAccess();
  const id = useId();
  const [draft, setDraft] = useState<Draft | null>(() => restoredDraft(profile));
  const [errors, setErrors] = useState<Partial<Record<ProfileField | 'profile_pic', string>>>({});
  const [error, setError] = useState('');
  const [isValidationError, setIsValidationError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [photoPreview, setPhotoPreview] = useState<string>();
  const photoUrl = useRef<string | undefined>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const errorSummary = useRef<HTMLParagraphElement>(null);
  const savingRef = useRef(false);
  const fieldAvailability = { ...getProfileFieldAvailability(profile), ...suppliedAvailability };
  const baseline = draft?.baseline ?? profileValues(profile);
  const values = draft?.values ?? baseline;
  const dirty =
    Boolean(draft?.photo) || PROFILE_FIELDS.some((field) => values[field] !== baseline[field]);
  const invalidFields = isValidationError
    ? PROFILE_FIELDS.filter((field) => Boolean(errors[field]))
    : [];

  useEffect(() => {
    onDraftChange?.(dirty);
  }, [dirty, onDraftChange]);
  useEffect(() => {
    if (error) errorSummary.current?.focus();
  }, [error]);
  useEffect(() => {
    persistDraft(draft);
  }, [draft]);
  useEffect(() => {
    // Restore a selected photo after a route handoff without retaining a blob URL in the store.
    if (!draft?.photo || photoUrl.current) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setPhotoPreview(reader.result);
    };
    reader.readAsDataURL(draft.photo);
    return () => {
      reader.abort();
    };
  }, [draft?.photo]);
  useEffect(
    () => () => {
      if (photoUrl.current) URL.revokeObjectURL(photoUrl.current);
    },
    [],
  );

  function clearDraft() {
    if (photoUrl.current) URL.revokeObjectURL(photoUrl.current);
    photoUrl.current = undefined;
    setPhotoPreview(undefined);
    setDraft(null);
    setErrors({});
    setError('');
    setIsValidationError(false);
    useEditUserMainProfileStore.getState().clearEditData();
  }

  function change(field: ProfileField, value: string) {
    setDraft((previous) => ({
      baseline: previous?.baseline ?? baseline,
      values: { ...(previous?.values ?? values), [field]: value },
      photo: previous?.photo,
    }));
    setErrors((previous) => ({ ...previous, [field]: undefined }));
    setError('');
    setIsValidationError(false);
  }

  function focusInvalidField(field: ProfileField) {
    const control = document.getElementById(`${id}-${field}`);
    const body = control?.closest<HTMLElement>(`.${styles.dialogBody}`);
    if (!control?.isConnected || !body || control.matches(':disabled')) return;
    control.focus({ preventScroll: true });
    const bounds = (control.closest(`.${styles.field}`) || control).getBoundingClientRect();
    const viewport = body.getBoundingClientRect();
    const padding = getComputedStyle(body);
    const top = viewport.top + parseFloat(padding.paddingTop);
    const bottom = viewport.bottom - parseFloat(padding.paddingBottom);
    if (bounds.top < top || bounds.bottom > bottom) body.scrollTop += bounds.top - top;
  }

  function requestClose() {
    if (busy) return false;
    if (dirty) {
      setDiscardOpen(true);
      return false;
    }
    clearDraft();
    onOpenChange(false);
    return true;
  }

  async function save() {
    if (savingRef.current || busy || !dirty || !accessible) return;
    const changed = Object.fromEntries(
      PROFILE_FIELDS.filter((field) => values[field] !== baseline[field]).map((field) => [
        field,
        values[field],
      ]),
    );
    const validation = profileTextUpdateSchema.safeParse(changed);
    const nextErrors: typeof errors = {};
    if (!validation.success) {
      for (const issue of validation.error.issues) {
        const field = issue.path[0] as ProfileField;
        nextErrors[field] = values[field]?.trim()
          ? issue.message
          : 'This field cannot be cleared yet. Restore its value or enter a replacement.';
      }
    }
    for (const field of PROFILE_FIELDS) {
      if (field in changed && fieldAvailability?.[field]?.editable === false)
        nextErrors[field] =
          fieldAvailability[field]?.reason || 'This field is currently unavailable for editing.';
    }
    if (values.date_of_birth && values.date_of_birth > new Date().toISOString().slice(0, 10))
      nextErrors.date_of_birth = 'Choose a date in the past.';
    if (Object.keys(nextErrors).length || !validation.success) {
      setErrors(nextErrors);
      setIsValidationError(true);
      setError('Check the highlighted fields. Your changes have not been saved.');
      errorSummary.current?.focus();
      return;
    }
    const formData = new FormData();
    for (const [field, value] of Object.entries(validation.data)) formData.append(field, value);
    if (draft?.photo) formData.append('profile_pic', draft.photo);
    const generation = getAuthGeneration();
    savingRef.current = true;
    setBusy(true);
    setError('');
    setIsValidationError(false);
    try {
      const result = await updateProfile(formData);
      if (getAuthGeneration() !== generation) return;
      if (!result.success) {
        setError(result.error);
        return;
      }
      clearDraft();
      onSaved?.(result.data);
      onOpenChange(false);
    } catch {
      if (getAuthGeneration() === generation)
        setError('Unable to save your profile. Your draft is still here. Try again.');
    } finally {
      savingRef.current = false;
      if (getAuthGeneration() === generation) setBusy(false);
    }
  }

  function fieldNote(field: ProfileField) {
    const availability = fieldAvailability?.[field];
    if (!availability || availability.editable) return null;
    const timestamp = availability.availableAt ? Date.parse(availability.availableAt) : NaN;
    const retryAt = Number.isFinite(timestamp)
      ? new Date(Math.ceil(timestamp / 60_000) * 60_000)
      : null;
    return (
      <span className={styles.helper}>
        {availability.reason || 'This field is currently unavailable for editing.'}
        {retryAt && (
          <>
            {' '}Try again after{' '}
            {retryAt.toLocaleDateString(undefined, {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
            })}{' '}
            at{' '}
            {retryAt.toLocaleTimeString(undefined, {
              hour: 'numeric',
              minute: '2-digit',
              timeZoneName: 'short',
            })}.
          </>
        )}
      </span>
    );
  }

  function textField(
    field: ProfileField,
    label: string,
    options: {
      type?: string;
      maxLength?: number;
      autoComplete?: string;
      placeholder?: string;
      helper?: string;
    } = {},
  ) {
    const errorId = `${id}-${field}-message`;
    const { helper, ...inputOptions } = options;
    return (
      <label className={styles.field} htmlFor={`${id}-${field}`}>
        <span className={styles.fieldLabel} id={`${id}-${field}-label`}>{label}</span>
        <input
          className={styles.input}
          id={`${id}-${field}`}
          name={field}
          value={values[field]}
          onChange={(event) => change(field, event.target.value)}
          disabled={busy || fieldAvailability?.[field]?.editable === false}
          aria-invalid={Boolean(errors[field])}
          aria-labelledby={`${id}-${field}-label`}
          aria-describedby={errorId}
          max={options.type === 'date' ? new Date().toISOString().slice(0, 10) : undefined}
          {...inputOptions}
        />
        <span id={errorId}>
          {errors[field] ? (
            <span className={styles.fieldError}>{errors[field]}</span>
          ) : (
            <>
              {helper && <span className={styles.helper}>{helper}</span>}
              {helper && fieldAvailability?.[field]?.editable === false && ' '}
              {fieldNote(field)}
            </>
          )}
        </span>
      </label>
    );
  }

  return (
    <>
      <SettingsModal
        open={open}
        onRequestClose={requestClose}
        title='Edit Profile'
        description='Update your profile and personal details. Email and password changes are managed separately in Security.'
        wide
        busy={busy}
        focusBodyWhileBusy
        returnFocusTo={returnFocusTo}
        onSubmit={save}
        footer={
          <div className={styles.profileFooter}>
            <span className={styles.saveState} aria-live='polite'>
              {busy
                ? 'Saving your changes…'
                : dirty
                  ? 'You have unsaved changes'
                  : 'No unsaved changes'}
            </span>
            <div className={styles.actions}>
              <button
                type='button'
                className={styles.button}
                disabled={busy}
                onClick={requestClose}
              >
                Cancel
              </button>
              <button
                type='submit'
                className={`${styles.button} ${styles.primary}`}
                disabled={!dirty || busy}
              >
                Save changes
              </button>
            </div>
          </div>
        }
      >
        <div className={styles.photoRow}>
          <button
            className={styles.photoButton}
            type='button'
            disabled={busy}
            onClick={() => fileInput.current?.click()}
            aria-label='Change profile photo'
          >
            <UserAvatar
              width={64}
              height={64}
              src={
                photoPreview ||
                (typeof profile.profile_pic === 'string' ? profile.profile_pic : undefined)
              }
              className={styles.avatar}
              unoptimized={Boolean(photoPreview)}
            />
            <span className={styles.photoShade} />
            <Camera className={styles.camera} aria-hidden='true' />
            <Pencil className={styles.pencil} aria-hidden='true' />
          </button>
          <div>
            <p className={styles.photoText}>Profile photo</p>
            <p className={styles.helper}>JPG or PNG · Up to 900 KiB</p>
            {draft?.photo && <p className={styles.helper}>{draft.photo.name}</p>}
            {errors.profile_pic && (
              <p className={styles.fieldError} role='alert'>
                {errors.profile_pic}
              </p>
            )}
          </div>
          <input
            ref={fileInput}
            className={styles.srOnly}
            tabIndex={-1}
            type='file'
            accept='image/jpeg,image/png'
            aria-label='Choose profile photo'
            onChange={(event) => {
              const photo = event.target.files?.[0];
              event.target.value = '';
              if (!photo) return;
              const valid = profilePhotoSchema.safeParse(photo);
              if (!valid.success) {
                setErrors((previous) => ({
                  ...previous,
                  profile_pic: valid.error.issues[0].message,
                }));
                return;
              }
              if (photoUrl.current) URL.revokeObjectURL(photoUrl.current);
              photoUrl.current = URL.createObjectURL(photo);
              setPhotoPreview(photoUrl.current);
              setDraft((previous) => ({
                baseline: previous?.baseline ?? baseline,
                values: previous?.values ?? values,
                photo,
              }));
              setErrors((previous) => ({ ...previous, profile_pic: undefined }));
            }}
          />
        </div>
        <div className={styles.columns}>
          <section className={styles.column}>
            <h3 className={styles.columnTitle}>Profile details</h3>
            <div className={styles.namePair}>
              {textField('first_name', 'First name', { maxLength: 50, autoComplete: 'given-name' })}
              {textField('last_name', 'Last name', { maxLength: 50, autoComplete: 'family-name' })}
            </div>
            {textField('username', 'Username', {
              maxLength: 255,
              autoComplete: 'username',
              helper: 'This becomes your public @username.',
            })}
            <label className={styles.field} htmlFor={`${id}-bio`}>
              <span className={styles.fieldLabel} id={`${id}-bio-label`}>Bio</span>
              <textarea
                id={`${id}-bio`}
                name='bio'
                className={`${styles.input} ${styles.textarea}`}
                rows={4}
                maxLength={1000}
                value={values.bio}
                onChange={(event) => change('bio', event.target.value)}
                disabled={busy || fieldAvailability?.bio?.editable === false}
                aria-invalid={Boolean(errors.bio)}
                aria-labelledby={`${id}-bio-label`}
                aria-describedby={`${id}-bio-message`}
              />
              <span id={`${id}-bio-message`}>
                {errors.bio ? (
                  <span className={styles.fieldError}>{errors.bio}</span>
                ) : (
                  fieldNote('bio')
                )}
              </span>
            </label>
          </section>
          <section className={styles.column}>
            <h3 className={styles.columnTitle}>Personal details</h3>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor={`${id}-country`}>
                Nationality
              </label>
              <CountryField
                id={`${id}-country`}
                value={values.country}
                onChange={(value) => change('country', value)}
                disabled={busy || fieldAvailability?.country?.editable === false}
                invalid={Boolean(errors.country)}
                describedBy={`${id}-country-message`}
              />
              <span id={`${id}-country-message`}>
                {errors.country ? (
                  <span className={styles.fieldError}>{errors.country}</span>
                ) : (
                  fieldNote('country')
                )}
              </span>
            </div>
            <label className={styles.field} htmlFor={`${id}-gender`}>
              <span className={styles.fieldLabel} id={`${id}-gender-label`}>Gender</span>
              <select
                className={styles.input}
                id={`${id}-gender`}
                name='gender'
                value={values.gender}
                onChange={(event) => change('gender', event.target.value)}
                disabled={busy || fieldAvailability?.gender?.editable === false}
                aria-invalid={Boolean(errors.gender)}
                aria-labelledby={`${id}-gender-label`}
                aria-describedby={`${id}-gender-message`}
              >
                <option value='' disabled>
                  Select gender
                </option>
                {values.gender && !['male', 'female'].includes(values.gender) && (
                  <option value={values.gender}>{values.gender}</option>
                )}
                <option value='female'>Female</option>
                <option value='male'>Male</option>
              </select>
              <span id={`${id}-gender-message`}>
                {errors.gender ? (
                  <span className={styles.fieldError}>{errors.gender}</span>
                ) : (
                  fieldNote('gender')
                )}
              </span>
            </label>
            {textField('mobile_phone', 'Contact number', {
              type: 'tel',
              maxLength: 16,
              autoComplete: 'tel',
              placeholder: '+234…',
              helper: 'Include your country code. This number is not verified.',
            })}
            {textField('date_of_birth', 'Birthday', { type: 'date', autoComplete: 'bday' })}
            {textField('website', 'Website', {
              type: 'url',
              maxLength: 2048,
              autoComplete: 'url',
              placeholder: 'https://example.com',
            })}
          </section>
        </div>
        {onSecurity && (
          <div className={styles.securityLink}>
            <p>Email and password are managed in Security.</p>
            <button
              type='button'
              className={styles.linkButton}
              disabled={busy}
              onClick={() => {
                persistDraft(draft);
                onOpenChange(false);
                onSecurity();
              }}
            >
              Account security →
            </button>
          </div>
        )}
        {error && (
          <>
            <p className={styles.error} ref={errorSummary} tabIndex={-1} role='alert'>
              {error}
            </p>
            {invalidFields.length > 0 && (
              <ul className={styles.errorFields}>
                {invalidFields.map((field) => (
                  <li key={field}>
                    {busy || fieldAvailability[field]?.editable === false ? (
                      <span className={styles.errorFieldLink}>{PROFILE_FIELD_LABELS[field]}</span>
                    ) : (
                      <a
                        href={`#${id}-${field}`}
                        className={`${styles.linkButton} ${styles.errorFieldLink}`}
                        onClick={(event) => {
                          event.preventDefault();
                          focusInvalidField(field);
                        }}
                      >
                        {PROFILE_FIELD_LABELS[field]}
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </SettingsModal>
      <AlertDialog open={discardOpen && open && accessible} onOpenChange={setDiscardOpen}>
        <AlertDialogContent
          className={`${styles.discardContent} bg-black/80 backdrop-blur-xl border border-white/10 text-white shadow-2xl shadow-black/70 rounded-2xl max-w-md w-[90vw]`}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className={styles.discardTitle}>
              Discard unsaved changes?
            </AlertDialogTitle>
            <AlertDialogDescription className='text-gray-200 text-sm'>
              Your profile edits have not been saved. Closing now will discard this draft.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className='border border-white/20 bg-transparent text-white/80 hover:bg-white/5 hover:text-white rounded-lg px-4'>
              Keep editing
            </AlertDialogCancel>
            <AlertDialogAction
              className='bg-rose-600 text-white hover:bg-rose-500 rounded-lg px-4'
              onClick={() => {
                clearDraft();
                setDiscardOpen(false);
                onOpenChange(false);
              }}
            >
              Discard and close
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
