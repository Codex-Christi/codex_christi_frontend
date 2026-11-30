import { NextResponse } from 'next/server';
import { getAccountSecurityContext } from '@/lib/account-security/binding';
import {
  completePassword,
  reconcilePassword,
  AccountSecurityError,
} from '@/lib/account-security/service';
import { isSameOriginMutation } from '@/lib/auth/request-origin';
import { clearLogoutCookies } from '@/lib/auth/logout-cookies';
import { accountFailure, type AccountResult } from '@/lib/auth/errors';
import { getServerRefreshToken } from '@/lib/session/server-session';
import { cancelSessionRefresh } from '@/lib/session/session-refresh';

const reply = (result: AccountResult<{ signInRequired: true }>, status: number) =>
  NextResponse.json(result, { status, headers: { 'Cache-Control': 'private, no-store' } });

async function readInput(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new TypeError('Missing body');
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > 8 * 1024) {
      await reader.cancel();
      throw new RangeError('Request body too large');
    }
    parts.push(part.value);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
}

export async function POST(request: Request) {
  if (!isSameOriginMutation(request))
    return reply({ success: false, code: 'forbidden', error: 'Request not allowed.' }, 403);
  let input: unknown;
  try {
    input = await readInput(request);
  } catch (error) {
    return reply(
      { success: false, code: 'invalid_input', error: 'Check the code and password fields.' },
      error instanceof RangeError ? 413 : 400,
    );
  }
  try {
    const reconciling = Boolean(
      input && typeof input === 'object' && 'operation' in input && input.operation === 'reconcile',
    );
    // Mutable-cookie merging is keyed by name. Do not refresh/set cookies in this
    // route before appending both admin-cookie paths to the final response.
    const context = await getAccountSecurityContext(false, {
      writable: false,
      allowMissingBinding: reconciling,
    });
    if (reconciling && input && typeof input === 'object') {
      const { operation: _operation, ...fields } = input as Record<string, unknown>;
      void _operation;
      await reconcilePassword(context, fields);
    } else {
      await completePassword(context, input);
    }
    const refresh = await getServerRefreshToken();
    if (refresh) cancelSessionRefresh(refresh);
    // Append separately to preserve both /admin and / cookie expirations with the same name.
    return clearLogoutCookies(
      reply({ success: true, data: { signInRequired: true } }, 200),
      request.headers,
    );
  } catch (error) {
    if (error instanceof AccountSecurityError)
      return reply(
        {
          success: false,
          code: error.status >= 500 ? 'unavailable' : 'invalid_input',
          error: error.message,
          securityCode: error.code,
        },
        error.status,
      );
    const result = accountFailure(error);
    return reply(result, !result.success && result.code === 'sign_in_required' ? 401 : 503);
  }
}
