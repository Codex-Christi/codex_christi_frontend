import 'server-only';

import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  emailSchema,
  loginPasswordSchema,
  newPasswordSchema,
  otpSchema,
} from '@/lib/formSchemas/auth-fields';
import type { UserProfileDataInterface } from '@/lib/types/user-profile/main-user-profile';
import { getProfileFieldAvailability } from '@/lib/auth/profile-editability';
import type {
  AccountSecurityChallenge,
  AccountSecurityChallengeState,
  AccountSecurityStore,
  AccountSecurityTransaction,
} from './store';
import { AccountSecurityError, AccountSecurityUpstreamError } from './errors';
import { sameEmail } from './django';

export interface AccountSecurityContext {
  userId: string;
  bindingHash: string;
}

export interface SecurityChallengeSummary {
  id: string;
  purpose: 'email' | 'password';
  state: AccountSecurityChallengeState;
  email: string;
  expiresAt: string;
  resendAt: string;
  canResume?: boolean;
}

export interface AccountSecurityDependencies {
  store: AccountSecurityStore;
  readProfile(): Promise<UserProfileDataInterface>;
  verifyPassword(userId: string, email: string, password: string): Promise<void>;
  patchEmail(userId: string, email: string): Promise<UserProfileDataInterface>;
  requestPasswordCode(email: string): Promise<void>;
  resetPassword(email: string, code: string, password: string): Promise<void>;
  sendEmailCode(email: string, code: string): Promise<void>;
  notifyEmailChanged(oldEmail: string, newEmail: string): Promise<void>;
  hashCode(challenge: AccountSecurityChallenge, code: string): string;
  makeCode(): string;
  makeId(): string;
  now(): Date;
}

const idSchema = z.string().min(1).max(128);
const challengeInput = z.object({ challengeId: idSchema }).strict();
const passwordFields = {
  currentPassword: loginPasswordSchema,
  newPassword: newPasswordSchema,
  confirmPassword: newPasswordSchema,
};
const passwordInput = z.object(passwordFields).strict();
const completePasswordInput = z
  .object({ ...passwordFields, challengeId: idSchema, code: otpSchema })
  .strict();
const inflight = new Set<AccountSecurityChallengeState>(['committing', 'uncertain']);
const terminal = new Set<AccountSecurityChallengeState>([
  'completed',
  'cancelled',
  'expired',
  'failed',
]);
const MINUTE = 60_000;
const WINDOW = 15 * MINUTE;
const UNAVAILABLE = 'This security request is no longer available. Start again.';
const UNCERTAIN =
  'The result is still being checked. Do not submit another change. Reload settings or try signing in with the new details.';
type Outcome<T> = { value: T } | { error: AccountSecurityError };
const fail = (message: string, status = 400, code = 'INVALID_SECURITY_REQUEST') =>
  new AccountSecurityError(message, status, code);
const unwrap = <T>(result: Outcome<T>): T => {
  if ('error' in result) throw result.error;
  return result.value;
};

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw fail('Check the email, code and password fields and try again.');
  return result.data;
}

function validatePasswords(input: z.infer<typeof passwordInput>) {
  if (input.newPassword !== input.confirmPassword)
    throw fail('The new passwords do not match.', 400, 'PASSWORD_MISMATCH');
  if (input.newPassword === input.currentPassword)
    throw fail(
      'Choose a new password that differs from your current password.',
      400,
      'PASSWORD_UNCHANGED',
    );
}

function matchesDigest(expected: string | null, actual: string) {
  if (!expected) return false;
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(actual);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

const passwordCommitScope = (password: string) => JSON.stringify(['password-commit-v1', password]);

export function createAccountSecurityService(deps: AccountSecurityDependencies) {
  const summary = (row: AccountSecurityChallenge): SecurityChallengeSummary => ({
    id: row.id,
    purpose: row.purpose,
    state: row.state,
    email: row.targetEmail,
    expiresAt: row.expiresAt.toISOString(),
    resendAt: new Date(row.createdAt.getTime() + MINUTE).toISOString(),
  });

  function emailEditable(current: UserProfileDataInterface) {
    if (!getProfileFieldAvailability(current, deps.now().getTime()).email.editable)
      throw fail(
        'Your email cannot be changed yet. Check its edit availability and try again later.',
        400,
        'EMAIL_LOCKED',
      );
  }

  async function profile(context: AccountSecurityContext) {
    if (!context.userId || !context.bindingHash)
      throw fail('Sign in again before changing your account.', 401, 'SIGN_IN_REQUIRED');
    const value = await deps.readProfile();
    if (value.id !== context.userId || !value.email)
      throw fail('Sign in again before changing your account.', 401, 'SIGN_IN_REQUIRED');
    return value as UserProfileDataInterface & { id: string; email: string };
  }

  async function owned(
    tx: AccountSecurityTransaction,
    context: AccountSecurityContext,
    id: string,
  ) {
    const row = await tx.getChallenge(id);
    if (!row || row.userId !== context.userId || row.bindingHash !== context.bindingHash)
      throw fail(UNAVAILABLE, 404, 'CHALLENGE_UNAVAILABLE');
    return row;
  }

  async function ownedResult(
    tx: AccountSecurityTransaction,
    context: AccountSecurityContext,
    id: string,
  ) {
    const row = await tx.getChallenge(id);
    // Reading/reconciling an already-submitted outcome may outlive this browser's binding.
    // It can never authorize a new write or recover an unsubmitted code/password proof.
    if (
      !row ||
      row.userId !== context.userId ||
      (!inflight.has(row.state) && row.state !== 'completed')
    )
      throw fail(UNAVAILABLE, 404, 'CHALLENGE_UNAVAILABLE');
    return row;
  }

  function active(
    row: AccountSecurityChallenge,
    email: string,
    states: AccountSecurityChallengeState[],
  ) {
    if (!states.includes(row.state)) throw fail(UNAVAILABLE, 409, 'CHALLENGE_STATE');
    if (row.expiresAt.getTime() <= deps.now().getTime())
      throw fail('This request expired. Start again to get a new code.', 400, 'CHALLENGE_EXPIRED');
    if (!sameEmail(row.currentEmail, email))
      throw fail(
        'Your account details changed. Reload settings and start again.',
        409,
        'ACCOUNT_CHANGED',
      );
  }

  async function proofAttempt(tx: AccountSecurityTransaction) {
    if ((await tx.countAttempts('password-proof', new Date(deps.now().getTime() - WINDOW))) >= 10)
      throw fail(
        'Too many password checks. Please wait fifteen minutes.',
        429,
        'PASSWORD_CHECK_LIMIT',
      );
    await tx.recordAttempt('password-proof');
  }

  async function reserve(
    context: AccountSecurityContext,
    currentEmail: string,
    targetEmail: string,
    purpose: 'email' | 'password',
  ) {
    const code = purpose === 'email' ? deps.makeCode() : null;
    const row = await deps.store.transaction(context.userId, async (tx) => {
      const now = deps.now();
      const rows = await tx.listChallenges();
      if (rows.some((item) => inflight.has(item.state)))
        throw fail(UNCERTAIN, 409, 'CHANGE_IN_PROGRESS');
      const live = rows.filter((item) => !terminal.has(item.state) && item.expiresAt > now);
      if (live.some((item) => item.bindingHash !== context.bindingHash || item.purpose !== purpose))
        throw fail(
          'Finish or cancel the other account change before starting another.',
          409,
          'CHANGE_IN_PROGRESS',
        );
      const last = await tx.lastAttempt('security-send');
      if (last && now.getTime() - last.getTime() < MINUTE)
        throw fail(
          'Please wait sixty seconds before requesting another code.',
          429,
          'SEND_COOLDOWN',
        );
      if ((await tx.countAttempts('security-send', new Date(now.getTime() - WINDOW))) >= 3)
        throw fail('Too many code requests. Please wait fifteen minutes.', 429, 'SEND_LIMIT');
      for (const previous of live)
        await tx.updateChallenge(previous.id, {
          state: 'cancelled',
          codeHash: null,
          proofExpiresAt: null,
        });
      await tx.recordAttempt('security-send');
      const created = await tx.createChallenge({
        id: deps.makeId(),
        bindingHash: context.bindingHash,
        currentEmail,
        targetEmail,
        purpose,
        state: 'sending',
        expiresAt: new Date(now.getTime() + 10 * MINUTE),
        createdAt: now,
      });
      return code
        ? tx.updateChallenge(created.id, { codeHash: deps.hashCode(created, code) })
        : created;
    });
    try {
      if (code) await deps.sendEmailCode(targetEmail, code);
      else await deps.requestPasswordCode(currentEmail);
    } catch {
      await deps.store.transaction(context.userId, async (tx) => {
        const current = await owned(tx, context, row.id);
        if (current.state === 'sending')
          await tx.updateChallenge(row.id, { state: 'failed', codeHash: null });
      });
      throw fail(
        'Unable to send the code. Please wait before requesting another.',
        503,
        'CODE_DELIVERY_FAILED',
      );
    }
    return deps.store.transaction(context.userId, async (tx) => {
      const current = await owned(tx, context, row.id);
      active(current, currentEmail, ['sending']);
      return summary(await tx.updateChallenge(row.id, { state: 'code_sent' }));
    });
  }

  async function finish(
    context: AccountSecurityContext,
    id: string,
    state: 'completed' | 'failed' | 'uncertain',
    notification?: { oldEmail: string; newEmail: string },
    resultOnly = false,
  ) {
    const result = await deps.store.transaction(context.userId, async (tx) => {
      const row = await (resultOnly ? ownedResult(tx, context, id) : owned(tx, context, id));
      if (row.state === 'completed' && state === 'completed')
        return { challenge: summary(row), transitioned: false };
      if (row.state !== 'committing' && row.state !== 'uncertain')
        throw fail(UNAVAILABLE, 409, 'CHALLENGE_STATE');
      return {
        challenge: summary(
          await tx.updateChallenge(id, {
            state,
            codeHash: state === 'uncertain' && row.purpose === 'password' ? row.codeHash : null,
            proofExpiresAt: null,
          }),
        ),
        transitioned: true,
      };
    });
    if (notification && result.transitioned)
      await deps
        .notifyEmailChanged(notification.oldEmail, notification.newEmail)
        .catch(() => undefined);
    return result.challenge;
  }

  async function mutationFailure(
    context: AccountSecurityContext,
    id: string,
    error: unknown,
  ): Promise<never> {
    const definitive = error instanceof AccountSecurityUpstreamError && error.definitive;
    await finish(context, id, definitive ? 'failed' : 'uncertain');
    throw definitive ? error : fail(UNCERTAIN, 409, 'RESULT_UNCERTAIN');
  }

  async function reconcilePasswordResult(
    context: AccountSecurityContext,
    challengeId: string,
    newPassword: string,
    current: { email: string },
  ) {
    const result = await deps.store.transaction(context.userId, async (tx) => {
      const row = await ownedResult(tx, context, challengeId);
      if (row.purpose !== 'password') throw fail(UNAVAILABLE, 404, 'CHALLENGE_UNAVAILABLE');
      if (row.state === 'completed') return { row, completed: true, matches: true };
      // Commit this attempt before rejecting a candidate, so a digest oracle cannot bypass limits.
      await proofAttempt(tx);
      return {
        row,
        completed: false,
        matches: matchesDigest(row.codeHash, deps.hashCode(row, passwordCommitScope(newPassword))),
      };
    });
    if (result.completed) return { challenge: summary(result.row), passwordChanged: true as const };
    if (!result.matches) throw fail(UNCERTAIN, 409, 'RESULT_UNCERTAIN');
    try {
      await deps.verifyPassword(context.userId, current.email, newPassword);
    } catch {
      throw fail(UNCERTAIN, 409, 'RESULT_UNCERTAIN');
    }
    return {
      challenge: await finish(context, result.row.id, 'completed', undefined, true),
      passwordChanged: true as const,
    };
  }

  return {
    async startEmail(context: AccountSecurityContext, input: unknown) {
      const { email } = parse(z.object({ email: emailSchema }).strict(), input);
      const current = await profile(context);
      emailEditable(current);
      if (sameEmail(current.email, email))
        throw fail('Enter a different email address.', 400, 'EMAIL_UNCHANGED');
      return reserve(context, current.email, email, 'email');
    },

    async verifyEmailCode(context: AccountSecurityContext, input: unknown) {
      const { challengeId, code } = parse(
        z.object({ challengeId: idSchema, code: otpSchema }).strict(),
        input,
      );
      const current = await profile(context);
      return unwrap(
        await deps.store.transaction<Outcome<SecurityChallengeSummary>>(
          context.userId,
          async (tx) => {
            const row = await owned(tx, context, challengeId);
            if (row.purpose !== 'email') throw fail(UNAVAILABLE, 404, 'CHALLENGE_UNAVAILABLE');
            active(row, current.email, ['code_sent']);
            if (row.attemptCount >= 5 || !row.codeHash)
              throw fail('Request a new code.', 429, 'CODE_LIMIT');
            const verified = matchesDigest(row.codeHash, deps.hashCode(row, code));
            const attempts = row.attemptCount + 1;
            const updated = await tx.updateChallenge(row.id, {
              attemptCount: attempts,
              state: verified ? 'email_verified' : attempts >= 5 ? 'failed' : 'code_sent',
              codeHash: verified || attempts >= 5 ? null : row.codeHash,
            });
            return verified
              ? { value: summary(updated) }
              : {
                  error: fail(
                    attempts >= 5
                      ? 'Too many incorrect codes. Start again.'
                      : 'That code is not valid. Try the latest code.',
                    attempts >= 5 ? 429 : 400,
                    attempts >= 5 ? 'CODE_LIMIT' : 'INVALID_CODE',
                  ),
                };
          },
        ),
      );
    },

    async confirmEmailPassword(context: AccountSecurityContext, input: unknown) {
      const { challengeId, password } = parse(
        z.object({ challengeId: idSchema, password: loginPasswordSchema }).strict(),
        input,
      );
      const current = await profile(context);
      await deps.store.transaction(context.userId, async (tx) => {
        const row = await owned(tx, context, challengeId);
        if (row.purpose !== 'email') throw fail(UNAVAILABLE, 404);
        active(row, current.email, ['email_verified', 'password_verified']);
        await proofAttempt(tx);
      });
      await deps.verifyPassword(context.userId, current.email, password);
      return deps.store.transaction(context.userId, async (tx) => {
        const row = await owned(tx, context, challengeId);
        active(row, current.email, ['email_verified', 'password_verified']);
        return summary(
          await tx.updateChallenge(row.id, {
            state: 'password_verified',
            proofExpiresAt: new Date(deps.now().getTime() + 5 * MINUTE),
          }),
        );
      });
    },

    async commitEmail(context: AccountSecurityContext, input: unknown) {
      const { challengeId, password } = parse(
        z.object({ challengeId: idSchema, password: loginPasswordSchema }).strict(),
        input,
      );
      const current = await profile(context);
      const row = await deps.store.transaction(context.userId, (tx) =>
        owned(tx, context, challengeId),
      );
      if (row.purpose !== 'email') throw fail(UNAVAILABLE, 404);
      if (row.state === 'completed') {
        if (!sameEmail(current.email, row.targetEmail))
          throw fail('Your account details changed. Reload settings.', 409);
        return { challenge: summary(row), profile: current };
      }
      if (inflight.has(row.state)) {
        if (sameEmail(current.email, row.targetEmail))
          return {
            challenge: await finish(context, row.id, 'completed', {
              oldEmail: row.currentEmail,
              newEmail: row.targetEmail,
            }),
            profile: current,
          };
        // Seeing the old address does not prove a timed-out request has stopped running.
        throw fail(UNCERTAIN, 409, 'RESULT_UNCERTAIN');
      }
      emailEditable(current);
      await deps.store.transaction(context.userId, async (tx) => {
        const latest = await owned(tx, context, row.id);
        active(latest, current.email, ['password_verified']);
        if (!latest.proofExpiresAt || latest.proofExpiresAt <= deps.now())
          throw fail('Confirm your current password again.', 400, 'PASSWORD_PROOF_EXPIRED');
        await proofAttempt(tx);
      });
      await deps.verifyPassword(context.userId, current.email, password);
      const beforeCommit = await profile(context);
      emailEditable(beforeCommit);
      await deps.store.transaction(context.userId, async (tx) => {
        const latest = await owned(tx, context, row.id);
        active(latest, beforeCommit.email, ['password_verified']);
        if (!latest.proofExpiresAt || latest.proofExpiresAt <= deps.now())
          throw fail('Confirm your current password again.', 400, 'PASSWORD_PROOF_EXPIRED');
        await tx.updateChallenge(row.id, { state: 'committing' });
      });
      let saved: UserProfileDataInterface;
      try {
        saved = await deps.patchEmail(context.userId, row.targetEmail);
        if (
          saved.id !== context.userId ||
          !saved.email ||
          !sameEmail(saved.email, row.targetEmail)
        ) {
          saved = await profile(context);
          if (!saved.email || !sameEmail(saved.email, row.targetEmail))
            throw new Error('Unconfirmed email write');
        }
      } catch (error) {
        return mutationFailure(context, row.id, error);
      }
      const challenge = await finish(context, row.id, 'completed', {
        oldEmail: row.currentEmail,
        newEmail: row.targetEmail,
      });
      return { challenge, profile: saved };
    },

    async cancelChallenge(context: AccountSecurityContext, input: unknown) {
      const { challengeId } = parse(challengeInput, input);
      await profile(context);
      return deps.store.transaction(context.userId, async (tx) => {
        const row = await owned(tx, context, challengeId);
        if (inflight.has(row.state)) throw fail(UNCERTAIN, 409, 'CHANGE_IN_PROGRESS');
        if (row.state === 'completed') throw fail('This change has already completed.', 409);
        return summary(
          await tx.updateChallenge(row.id, {
            state: 'cancelled',
            codeHash: null,
            proofExpiresAt: null,
          }),
        );
      });
    },

    async startPassword(context: AccountSecurityContext, input: unknown) {
      const passwords = parse(passwordInput, input);
      validatePasswords(passwords);
      const current = await profile(context);
      await deps.store.transaction(context.userId, proofAttempt);
      await deps.verifyPassword(context.userId, current.email, passwords.currentPassword);
      // The new password is validated but never put in the challenge or persisted.
      return reserve(context, current.email, current.email, 'password');
    },

    async completePassword(context: AccountSecurityContext, input: unknown) {
      const passwords = parse(completePasswordInput, input);
      validatePasswords(passwords);
      const current = await profile(context);
      const row = await deps.store.transaction(context.userId, (tx) =>
        owned(tx, context, passwords.challengeId),
      );
      if (row.purpose !== 'password') throw fail(UNAVAILABLE, 404);
      if (row.state === 'completed')
        return { challenge: summary(row), passwordChanged: true as const };
      if (inflight.has(row.state))
        return reconcilePasswordResult(context, row.id, passwords.newPassword, current);
      await deps.store.transaction(context.userId, async (tx) => {
        const latest = await owned(tx, context, row.id);
        active(latest, current.email, ['code_sent']);
        await proofAttempt(tx);
      });
      await deps.verifyPassword(context.userId, current.email, passwords.currentPassword);
      await deps.store.transaction(context.userId, async (tx) => {
        const latest = await owned(tx, context, row.id);
        active(latest, current.email, ['code_sent']);
        if (latest.attemptCount >= 5)
          throw fail('Too many incorrect codes. Start again.', 429, 'CODE_LIMIT');
        await tx.updateChallenge(row.id, {
          state: 'committing',
          attemptCount: latest.attemptCount + 1,
          // This is a keyed intent binding, not a stored authentication password verifier.
          codeHash: deps.hashCode(latest, passwordCommitScope(passwords.newPassword)),
        });
      });
      try {
        await deps.resetPassword(row.currentEmail, passwords.code, passwords.newPassword);
      } catch (error) {
        if (
          error instanceof AccountSecurityUpstreamError &&
          error.definitive &&
          error.status === 400
        ) {
          const exhausted = await deps.store.transaction(context.userId, async (tx) => {
            const latest = await owned(tx, context, row.id);
            if (latest.state !== 'committing') throw fail(UNAVAILABLE, 409, 'CHALLENGE_STATE');
            const limited = latest.attemptCount >= 5;
            await tx.updateChallenge(row.id, {
              state: limited ? 'failed' : 'code_sent',
              codeHash: null,
            });
            return limited;
          });
          throw fail(
            exhausted
              ? 'Too many incorrect codes. Start again.'
              : 'The code could not be accepted. Check the latest code and try again.',
            exhausted ? 429 : 400,
            exhausted ? 'CODE_LIMIT' : 'INVALID_CODE',
          );
        }
        return mutationFailure(context, row.id, error);
      }
      return {
        challenge: await finish(context, row.id, 'completed'),
        passwordChanged: true as const,
      };
    },

    async getPendingChallenges(context: AccountSecurityContext) {
      await profile(context);
      return deps.store.transaction(context.userId, async (tx) => {
        const rows = await tx.listChallenges();
        return rows
          .filter(
            (row) =>
              !terminal.has(row.state) &&
              (inflight.has(row.state) ||
                (row.bindingHash === context.bindingHash && row.expiresAt > deps.now())),
          )
          .map((row) => ({
            ...summary(row),
            canResume: row.bindingHash === context.bindingHash && !inflight.has(row.state),
          }));
      });
    },

    async checkEmailChange(context: AccountSecurityContext, input: unknown) {
      const { challengeId } = parse(challengeInput, input);
      const current = await profile(context);
      const row = await deps.store.transaction(context.userId, (tx) =>
        ownedResult(tx, context, challengeId),
      );
      if (row.purpose !== 'email') throw fail(UNAVAILABLE, 404, 'CHALLENGE_UNAVAILABLE');
      if (row.state === 'completed')
        return { challenge: summary(row), profile: current, status: 'completed' as const };
      if (!sameEmail(current.email, row.targetEmail))
        return { challenge: summary(row), status: 'pending' as const };
      return {
        challenge: await finish(
          context,
          row.id,
          'completed',
          { oldEmail: row.currentEmail, newEmail: row.targetEmail },
          true,
        ),
        profile: current,
        status: 'completed' as const,
      };
    },

    async reconcilePassword(context: AccountSecurityContext, input: unknown) {
      const { challengeId, newPassword } = parse(
        z.object({ challengeId: idSchema, newPassword: newPasswordSchema }).strict(),
        input,
      );
      return reconcilePasswordResult(context, challengeId, newPassword, await profile(context));
    },
  };
}
