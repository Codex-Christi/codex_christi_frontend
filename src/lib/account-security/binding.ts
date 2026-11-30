import 'server-only';

import { createHmac, randomBytes } from 'node:crypto';
import { cookies, headers } from 'next/headers';
import { getMainAccountProfile } from '@/lib/auth/account-service';
import { AccountRequestError } from '@/lib/auth/errors';
import { getEncodedSessionSecret } from '@/lib/session/session-config';
import { getAuthCookieOptions } from '@/lib/session/session-cookies';
import { ACCOUNT_SECURITY_COOKIE } from './constants';

export async function getAccountSecurityContext(
  createBinding = false,
  options: { writable?: boolean; allowMissingBinding?: boolean } = {},
) {
  const profile = await getMainAccountProfile({ writable: options.writable ?? true });
  if (!profile.id || !profile.email)
    throw new AccountRequestError('sign_in_required', 'Sign in again to continue.', 401);
  const jar = await cookies();
  let token = jar.get(ACCOUNT_SECURITY_COOKIE)?.value;
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    if (!createBinding && !options.allowMissingBinding)
      throw new AccountRequestError(
        'invalid_input',
        'This confirmation is no longer available. Start again.',
        400,
      );
    token = randomBytes(32).toString('base64url');
    if (createBinding)
      jar.set(ACCOUNT_SECURITY_COOKIE, token, {
        ...getAuthCookieOptions(new Date(Date.now() + 30 * 60_000), await headers()),
        sameSite: 'strict',
        maxAge: 30 * 60,
      });
  }
  return {
    userId: profile.id,
    bindingHash: createHmac('sha256', getEncodedSessionSecret())
      .update(`account-security-binding:v1:${profile.id}:${token}`)
      .digest('hex'),
  };
}
