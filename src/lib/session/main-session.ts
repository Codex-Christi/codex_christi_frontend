import 'server-only';

import { cookies, headers } from 'next/headers';
import {
  buildAuthSessionCookies,
  buildExpiredAuthCookies,
  getMainRefreshTokenFromCookieValue,
  REFRESH_TOKEN_COOKIE_NAME,
  type AuthCookieDefinition,
  getExpiredAuthCookieOptions,
} from './session-cookies';
import { ACCOUNT_SECURITY_COOKIE } from '../account-security/constants';
import {
  assertSessionRefreshActive,
  refreshDjangoSessionTokens,
  SessionRefreshError,
} from './session-refresh';

export interface CreatedSession {
  userID: string;
}

export type RefreshSessionResult =
  | {
      success: true;
      session: CreatedSession;
    }
  | {
      success: false;
      error: string;
      unavailable?: boolean;
    };

async function writeAuthCookies(authCookies: AuthCookieDefinition[], assertActive?: () => void) {
  const cookieStore = await cookies();
  // Logout may arrive during the await; guard both token writes together.
  assertActive?.();
  for (const cookie of authCookies) {
    cookieStore.set(cookie.name, cookie.value, cookie.options);
  }
}

export async function createSession(
  accessToken: string,
  refreshToken: string,
): Promise<CreatedSession> {
  const requestHeaders = await headers();
  const builtCookies = await buildAuthSessionCookies({
    accessToken,
    refreshToken,
    requestHeaders,
  });

  await writeAuthCookies(builtCookies.cookies);
  await clearAccountSecurityBinding();

  return {
    userID: builtCookies.userID,
  };
}

export async function refreshSession(): Promise<RefreshSessionResult> {
  const refreshTokenCookie = await getCookie(REFRESH_TOKEN_COOKIE_NAME);
  const currentRefreshToken = await getMainRefreshTokenFromCookieValue(refreshTokenCookie?.value);

  if (!currentRefreshToken) {
    return clearSessionAfterRefreshFailure('No refresh token found.');
  }

  try {
    const refreshedTokens = await refreshDjangoSessionTokens(currentRefreshToken);
    const built = await buildAuthSessionCookies({
      ...refreshedTokens,
      requestHeaders: await headers(),
    });
    await writeAuthCookies(built.cookies, () =>
      assertSessionRefreshActive(currentRefreshToken, refreshedTokens),
    );
    const session = { userID: built.userID };

    return {
      success: true,
      session,
    };
  } catch (error) {
    if (error instanceof SessionRefreshError && error.invalid)
      return clearSessionAfterRefreshFailure(error.message);
    return {
      success: false,
      unavailable: true,
      error: 'Sign-in is temporarily unavailable. Please try again.',
    };
  }
}

async function clearSessionAfterRefreshFailure(error: string): Promise<RefreshSessionResult> {
  await deleteSession();

  return {
    success: false,
    error,
  };
}

export async function deleteSession() {
  const requestHeaders = await headers();

  await writeAuthCookies(buildExpiredAuthCookies(requestHeaders));
  await clearAccountSecurityBinding();
}

async function clearAccountSecurityBinding() {
  const jar = await cookies();
  if (jar.has(ACCOUNT_SECURITY_COOKIE))
    jar.set(ACCOUNT_SECURITY_COOKIE, '', getExpiredAuthCookieOptions(await headers()));
}

export const getCookie = async (name: string) => {
  const cookieStore = await cookies();

  return cookieStore.get(name);
};
