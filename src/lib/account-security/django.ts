import 'server-only';

import { getMainAccountProfile } from '@/lib/auth/account-service';
import { readProfileData } from '@/lib/auth/account-data';
import { authenticatedDjangoFetch } from '@/lib/auth/authenticated-django-fetch';
import { AccountRequestError } from '@/lib/auth/errors';
import { djangoRequest, readDjangoJson } from '@/lib/django/request';
import { asRecord, getNestedAuthToken } from '@/lib/session/django-auth-response';
import { AccountSecurityError, AccountSecurityUpstreamError } from './errors';

// Action wrappers refresh cookies before entering the service. Result-confirmation routes
// must remain read-only until they append every logout cookie, including both admin paths.
export const readSecurityProfile = () => getMainAccountProfile();

export function sameEmail(first: string, second: string) {
  // Preserve the local part: the service, rather than provider-specific rules, owns its policy.
  const normalize = (value: string) => {
    const email = value.trim();
    const separator = email.lastIndexOf('@');
    return `${email.slice(0, separator)}@${email.slice(separator + 1).toLowerCase()}`;
  };
  return normalize(first) === normalize(second);
}

export async function verifyCurrentAccountPassword(
  userId: string,
  email: string,
  password: string,
) {
  // This deliberately does not call loginUser/createSession or write authentication cookies.
  const response = await djangoRequest('/auth/user-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const payload = await readDjangoJson(response);
  if (!response.ok || asRecord(payload)?.success !== true) {
    if (response.status >= 500 || response.status === 429)
      throw new AccountSecurityError(
        'Password confirmation is temporarily unavailable. Please wait and try again.',
        response.status === 429 ? 429 : 503,
        'PASSWORD_CHECK_UNAVAILABLE',
      );
    throw new AccountSecurityError(
      'Check your current account password and try again.',
      400,
      'INVALID_CURRENT_PASSWORD',
    );
  }
  const access = getNestedAuthToken(payload, 'access');
  if (!access || !getNestedAuthToken(payload, 'refresh'))
    throw new AccountSecurityError('Password confirmation is temporarily unavailable.', 503);
  const identityResponse = await djangoRequest('/account/my-profile', {
    headers: { Authorization: `Bearer ${access}`, Accept: 'application/json' },
  });
  if (!identityResponse.ok)
    throw new AccountSecurityError('Unable to confirm this account. Please try again.', 503);
  let identity;
  try {
    identity = readProfileData(await readDjangoJson(identityResponse), userId);
  } catch {
    throw new AccountSecurityError('Unable to confirm this account.', 403, 'ACCOUNT_MISMATCH');
  }
  if (!identity.email || !sameEmail(identity.email, email))
    throw new AccountSecurityError(
      'Your account details changed. Reload your settings before continuing.',
      409,
      'ACCOUNT_CHANGED',
    );
  // Both freshly issued upstream tokens remain local to this function and are discarded.
}

async function passwordRequest(path: string, input: Record<string, string>) {
  const response = await djangoRequest(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(input),
  });
  const payload = await readDjangoJson(response);
  if (!response.ok || asRecord(payload)?.success !== true)
    throw new AccountSecurityUpstreamError(
      response.status >= 400 && response.status < 500,
      response.status >= 400 && response.status < 500 ? response.status : 503,
    );
}

export const requestAccountPasswordCode = (email: string) =>
  passwordRequest('/account/password-reset-otp', { email });

export const resetAccountPassword = (email: string, code: string, password: string) =>
  passwordRequest('/account/forgotten-password-reset', { email, otp: code, password });

export async function patchAccountEmail(userId: string, email: string) {
  const body = new FormData();
  body.set('email', email);
  let response: Response;
  try {
    response = await authenticatedDjangoFetch(
      '/account/my-profile-update',
      { method: 'PATCH', body },
      // An uncertain credential mutation must never be automatically replayed.
      { writable: true, retryUnauthorized: false },
    );
  } catch (error) {
    if (error instanceof AccountRequestError && error.status >= 400 && error.status < 500)
      throw new AccountSecurityUpstreamError(true, error.status);
    throw error;
  }
  const payload = await readDjangoJson(response);
  if (!response.ok)
    throw new AccountSecurityUpstreamError(
      response.status >= 400 && response.status < 500,
      response.status >= 400 && response.status < 500 ? response.status : 503,
    );
  // A malformed success body is uncertain, not permission to repeat the write.
  return readProfileData(payload, userId);
}
