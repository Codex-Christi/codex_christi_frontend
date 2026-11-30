import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { createHmac } from 'node:crypto';
import {
  createAccountSecurityService,
  type AccountSecurityDependencies,
} from '../account-security/core';
import { AccountSecurityError, AccountSecurityUpstreamError } from '../account-security/errors';
import type {
  AccountSecurityChallenge,
  AccountSecurityStore,
  AccountSecurityTransaction,
} from '../account-security/store';
import { verifyCurrentAccountPassword } from '../account-security/django';
import {
  completeAccountPasswordChange,
  reconcileAccountPasswordChange,
} from '../account-security/password-change-client';
import { getProfileFieldAvailability } from './profile-editability';
import { readProfileData } from './account-data';
import { profileUpdateForm } from './account-validation';
import { profileTextUpdateSchema } from '../formSchemas/profile-fields';

describe('Email and password changes', () => {
  const context = { userId: 'account-a', bindingHash: 'browser-a' };
  const password = 'CurrentPassword1!';
  const newPassword = 'DifferentPassword2!';
  const passwordFields = { currentPassword: password, newPassword, confirmPassword: newPassword };

  function fixture() {
    let time = Date.parse('2026-10-28T12:00:00Z');
    let id = 0;
    let tail = Promise.resolve();
    const rows = new Map<string, AccountSecurityChallenge>();
    let attempts: { userId: string; scope: string; time: Date }[] = [];
    const state = {
      profile: { id: context.userId, email: 'old@example.test' },
      password,
      patches: [] as string[],
      proofs: [] as string[],
      codes: [] as { email: string; code: string }[],
      passwordCodeRequests: [] as string[],
      resets: [] as { email: string; code: string; password: string }[],
      notifications: [] as string[],
    };
    const store: AccountSecurityStore = {
      transaction(userId, run) {
        const operation = tail.then(async () => {
          const nextRows = structuredClone(rows);
          const nextAttempts = structuredClone(attempts);
          const tx: AccountSecurityTransaction = {
            getChallenge: async (challengeId) => {
              const row = nextRows.get(challengeId);
              return row?.userId === userId ? structuredClone(row) : null;
            },
            listChallenges: async () =>
              [...nextRows.values()]
                .filter((row) => row.userId === userId)
                .map((row) => structuredClone(row)),
            createChallenge: async (input) => {
              const row: AccountSecurityChallenge = {
                id: `fallback-${++id}`,
                codeHash: null,
                attemptCount: 0,
                proofExpiresAt: null,
                createdAt: new Date(time),
                updatedAt: new Date(time),
                ...input,
                userId,
              };
              nextRows.set(row.id, row);
              return structuredClone(row);
            },
            updateChallenge: async (challengeId, patch) => {
              const row = nextRows.get(challengeId);
              assert.equal(row?.userId, userId);
              const updated = { ...row!, ...patch, updatedAt: new Date(time) };
              nextRows.set(challengeId, updated);
              return structuredClone(updated);
            },
            recordAttempt: async (scope) => {
              nextAttempts.push({ userId, scope, time: new Date(time) });
            },
            countAttempts: async (scope, since) =>
              nextAttempts.filter(
                (event) => event.userId === userId && event.scope === scope && event.time >= since,
              ).length,
            lastAttempt: async (scope) =>
              nextAttempts
                .filter((event) => event.userId === userId && event.scope === scope)
                .at(-1)?.time ?? null,
          };
          const result = await run(tx);
          rows.clear();
          for (const [key, row] of nextRows) rows.set(key, row);
          attempts = nextAttempts;
          return result;
        });
        tail = operation.then(
          () => undefined,
          () => undefined,
        );
        return operation;
      },
    };
    const dependencies: AccountSecurityDependencies = {
      store,
      now: () => new Date(time),
      makeId: () => `challenge-${++id}`,
      makeCode: () => '482916',
      hashCode: (row, code) =>
        createHmac('sha256', 'synthetic-test-key')
          .update(JSON.stringify([row.id, row.userId, row.bindingHash, row.targetEmail, code]))
          .digest('hex'),
      readProfile: async () => ({ ...state.profile }),
      verifyPassword: async (_userId, email, candidate) => {
        state.proofs.push(candidate);
        assert.equal(email, state.profile.email);
        if (candidate !== state.password)
          throw new AccountSecurityError(
            'Check your current account password.',
            400,
            'INVALID_CURRENT_PASSWORD',
          );
      },
      patchEmail: async (_userId, email) => {
        state.patches.push(email);
        state.profile.email = email;
        return { ...state.profile };
      },
      sendEmailCode: async (email, code) => {
        state.codes.push({ email, code });
      },
      requestPasswordCode: async (email) => {
        state.passwordCodeRequests.push(email);
      },
      resetPassword: async (email, code, nextPassword) => {
        state.resets.push({ email, code, password: nextPassword });
        if (code !== '123456') throw new AccountSecurityUpstreamError(true, 400);
        state.password = nextPassword;
      },
      notifyEmailChanged: async (oldEmail, email) => {
        state.notifications.push(`${oldEmail}->${email}`);
      },
    };
    const service = createAccountSecurityService(dependencies);
    return {
      service,
      dependencies,
      rows,
      state,
      advance: (milliseconds: number) => {
        time += milliseconds;
      },
    };
  }

  async function emailReady(f: ReturnType<typeof fixture>) {
    const challenge = await f.service.startEmail(context, { email: 'new@example.test' });
    await f.service.verifyEmailCode(context, { challengeId: challenge.id, code: '482916' });
    await f.service.confirmEmailPassword(context, { challengeId: challenge.id, password });
    return challenge.id;
  }

  const hasCode = (code: string) => (error: unknown) =>
    error instanceof AccountSecurityError && error.code === code;

  test('email flow requires both proofs, rechecks password at commit, and cannot replay the PATCH', async () => {
    const f = fixture();
    const challenge = await f.service.startEmail(context, { email: 'new@example.test' });
    assert.deepEqual(Object.keys(challenge).sort(), [
      'email',
      'expiresAt',
      'id',
      'purpose',
      'resendAt',
      'state',
    ]);
    assert.notEqual(f.rows.get(challenge.id)?.codeHash, '482916');
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: challenge.id, password }),
      hasCode('CHALLENGE_STATE'),
    );
    await f.service.verifyEmailCode(context, { challengeId: challenge.id, code: '482916' });
    assert.equal(f.rows.get(challenge.id)?.codeHash, null);
    await f.service.confirmEmailPassword(context, { challengeId: challenge.id, password });
    const result = await f.service.commitEmail(context, { challengeId: challenge.id, password });
    assert.equal(result.profile.email, 'new@example.test');
    assert.equal(result.challenge.state, 'completed');
    await f.service.commitEmail(context, { challengeId: challenge.id, password });
    assert.deepEqual(f.state.patches, ['new@example.test']);
    assert.equal(f.state.proofs.length, 2);
    assert.equal(f.state.notifications.length, 1);
  });

  test('another account or browser cannot inspect, verify, cancel or commit a challenge', async () => {
    const f = fixture();
    const challenge = await f.service.startEmail(context, { email: 'new@example.test' });
    const wrongBrowser = { ...context, bindingHash: 'browser-b' };
    await assert.rejects(
      f.service.verifyEmailCode(wrongBrowser, { challengeId: challenge.id, code: '482916' }),
      hasCode('CHALLENGE_UNAVAILABLE'),
    );
    await assert.rejects(
      f.service.cancelChallenge(wrongBrowser, { challengeId: challenge.id }),
      hasCode('CHALLENGE_UNAVAILABLE'),
    );
    f.state.profile.id = 'account-b';
    await assert.rejects(
      f.service.verifyEmailCode(
        { userId: 'account-b', bindingHash: 'browser-a' },
        { challengeId: challenge.id, code: '482916' },
      ),
      hasCode('CHALLENGE_UNAVAILABLE'),
    );
    assert.equal(f.rows.get(challenge.id)?.attemptCount, 0);
    assert.equal(f.state.patches.length, 0);
  });

  test('expired codes and five concurrent wrong guesses cannot authorize a change', async () => {
    const f = fixture();
    const challenge = await f.service.startEmail(context, { email: 'new@example.test' });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        f.service.verifyEmailCode(context, { challengeId: challenge.id, code: '000000' }),
      ),
    );
    assert.ok(results.every((result) => result.status === 'rejected'));
    assert.equal(f.rows.get(challenge.id)?.attemptCount, 5);
    assert.equal(f.rows.get(challenge.id)?.state, 'failed');
    assert.equal(f.rows.get(challenge.id)?.codeHash, null);
    const expired = fixture();
    const next = await expired.service.startEmail(context, { email: 'new@example.test' });
    expired.advance(10 * 60_000);
    await assert.rejects(
      expired.service.verifyEmailCode(context, { challengeId: next.id, code: '482916' }),
      hasCode('CHALLENGE_EXPIRED'),
    );
  });

  test('resending or cancelling never bypasses cooldown and the durable delivery budget', async () => {
    const f = fixture();
    for (let index = 0; index < 3; index++) {
      const challenge = await f.service.startEmail(context, { email: `new${index}@example.test` });
      await f.service.cancelChallenge(context, { challengeId: challenge.id });
      await assert.rejects(
        f.service.startEmail(context, { email: 'next@example.test' }),
        hasCode('SEND_COOLDOWN'),
      );
      f.advance(60_000);
    }
    await assert.rejects(
      f.service.startEmail(context, { email: 'next@example.test' }),
      hasCode('SEND_LIMIT'),
    );
    assert.equal(f.state.codes.length, 3);
  });

  test('a changed password fails final reauthentication without sending the email PATCH', async () => {
    const f = fixture();
    const id = await emailReady(f);
    f.state.password = 'ChangedElsewhere3!';
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: id, password }),
      hasCode('INVALID_CURRENT_PASSWORD'),
    );
    assert.equal(f.state.patches.length, 0);
  });

  test('email cooldown metadata is enforced before delivery and again before committing', async () => {
    const locked = fixture();
    Object.assign(locked.state.profile, { next_email_update: '2026-12-01T00:00:00Z' });
    await assert.rejects(
      locked.service.startEmail(context, { email: 'new@example.test' }),
      hasCode('EMAIL_LOCKED'),
    );
    assert.equal(locked.state.codes.length, 0);
    Object.assign(locked.state.profile, { next_email_update: 'invalid-date' });
    await assert.rejects(
      locked.service.startEmail(context, { email: 'new@example.test' }),
      hasCode('EMAIL_LOCKED'),
    );
    const f = fixture();
    const id = await emailReady(f);
    Object.assign(f.state.profile, { next_email_update: '2026-12-01T00:00:00Z' });
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: id, password }),
      hasCode('EMAIL_LOCKED'),
    );
    assert.equal(f.state.patches.length, 0);
  });

  test('failed online password checks consume a durable budget rather than rolling back attempts', async () => {
    const f = fixture();
    const challenge = await f.service.startEmail(context, { email: 'new@example.test' });
    await f.service.verifyEmailCode(context, { challengeId: challenge.id, code: '482916' });
    for (let attempt = 0; attempt < 10; attempt++) {
      await assert.rejects(
        f.service.confirmEmailPassword(context, {
          challengeId: challenge.id,
          password: 'WrongPassword1!',
        }),
        hasCode('INVALID_CURRENT_PASSWORD'),
      );
    }
    await assert.rejects(
      f.service.confirmEmailPassword(context, { challengeId: challenge.id, password }),
      hasCode('PASSWORD_CHECK_LIMIT'),
    );
    assert.equal(f.state.proofs.length, 10);
  });

  test('one in-flight email commit cannot be cancelled or duplicated', async () => {
    const f = fixture();
    const id = await emailReady(f);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = f.dependencies.patchEmail;
    f.dependencies.patchEmail = async (...input) => {
      entered();
      await wait;
      return original(...input);
    };
    const pending = f.service.commitEmail(context, { challengeId: id, password });
    await started;
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: id, password }),
      hasCode('RESULT_UNCERTAIN'),
    );
    await assert.rejects(
      f.service.cancelChallenge(context, { challengeId: id }),
      hasCode('CHANGE_IN_PROGRESS'),
    );
    release();
    await pending;
    assert.equal(f.state.patches.length, 1);
  });

  test('a reconciliation racing the original success completes once without duplicate notifications', async () => {
    const f = fixture();
    const id = await emailReady(f);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = f.dependencies.patchEmail;
    f.dependencies.patchEmail = async (...input) => {
      const result = await original(...input);
      entered();
      await wait;
      return result;
    };
    const pending = f.service.commitEmail(context, { challengeId: id, password });
    await started;
    assert.equal(
      (await f.service.commitEmail(context, { challengeId: id, password })).challenge.state,
      'completed',
    );
    release();
    assert.equal((await pending).challenge.state, 'completed');
    assert.equal(f.state.notifications.length, 1);
    assert.equal(f.state.patches.length, 1);
  });

  test('uncertain writes retain the operation and reconcile a saved address without replay', async () => {
    const f = fixture();
    const id = await emailReady(f);
    f.dependencies.patchEmail = async (_userId, email) => {
      f.state.patches.push(email);
      throw new Error('timeout');
    };
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: id, password }),
      hasCode('RESULT_UNCERTAIN'),
    );
    assert.equal(f.rows.get(id)?.state, 'uncertain');
    f.advance(20 * 60_000);
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: id, password }),
      hasCode('RESULT_UNCERTAIN'),
    );
    await assert.rejects(
      f.service.startEmail(context, { email: 'another@example.test' }),
      hasCode('CHANGE_IN_PROGRESS'),
    );
    f.state.profile.email = 'new@example.test';
    const result = await f.service.commitEmail(context, { challengeId: id, password });
    assert.equal(result.challenge.state, 'completed');
    assert.equal(f.state.patches.length, 1);
  });

  test('after a binding expires, email outcome checks resume safely without authorizing a new write', async () => {
    const f = fixture();
    const id = await emailReady(f);
    f.dependencies.patchEmail = async (_userId, email) => {
      f.state.patches.push(email);
      throw new Error('unknown upstream outcome');
    };
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: id, password }),
      hasCode('RESULT_UNCERTAIN'),
    );
    const reloaded = { ...context, bindingHash: 'new-browser-binding' };
    f.advance(31 * 60_000);
    const pending = await f.service.getPendingChallenges(reloaded);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, id);
    assert.equal(pending[0].canResume, false);
    assert.equal('codeHash' in pending[0], false);
    assert.equal(
      (await f.service.checkEmailChange(reloaded, { challengeId: id })).status,
      'pending',
    );
    assert.equal(f.rows.get(id)?.state, 'uncertain');
    await assert.rejects(
      f.service.commitEmail(reloaded, { challengeId: id, password }),
      hasCode('CHALLENGE_UNAVAILABLE'),
    );
    await assert.rejects(
      f.service.startEmail(reloaded, { email: 'another@example.test' }),
      hasCode('CHANGE_IN_PROGRESS'),
    );
    f.state.profile.email = 'new@example.test';
    assert.equal(
      (await f.service.checkEmailChange(reloaded, { challengeId: id })).status,
      'completed',
    );
    assert.equal(
      (await f.service.checkEmailChange(reloaded, { challengeId: id })).profile?.email,
      'new@example.test',
    );
    assert.equal(f.state.patches.length, 1);
    assert.equal(f.state.notifications.length, 1);
  });

  test('cross-browser result checks cannot access or complete an unsubmitted email challenge', async () => {
    const f = fixture();
    const challenge = await f.service.startEmail(context, { email: 'new@example.test' });
    const otherBrowser = { ...context, bindingHash: 'other-browser' };
    assert.deepEqual(await f.service.getPendingChallenges(otherBrowser), []);
    assert.equal((await f.service.getPendingChallenges(context))[0].canResume, true);
    await assert.rejects(
      f.service.checkEmailChange(otherBrowser, { challengeId: challenge.id }),
      hasCode('CHALLENGE_UNAVAILABLE'),
    );
    assert.equal(f.rows.get(challenge.id)?.state, 'code_sent');
  });

  test('definite upstream rejection leaves a restartable failure rather than false success', async () => {
    const f = fixture();
    const id = await emailReady(f);
    f.dependencies.patchEmail = async () => {
      throw new AccountSecurityUpstreamError(true, 400);
    };
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: id, password }),
      hasCode('CHANGE_REJECTED'),
    );
    assert.equal(f.rows.get(id)?.state, 'failed');
    f.advance(60_000);
    assert.equal(
      (await f.service.startEmail(context, { email: 'another@example.test' })).state,
      'code_sent',
    );
  });

  test('password changes use the current server email and Django OTP without storing passwords', async () => {
    const f = fixture();
    await assert.rejects(
      f.service.startPassword(context, { ...passwordFields, confirmPassword: 'OtherPassword3!' }),
      hasCode('PASSWORD_MISMATCH'),
    );
    await assert.rejects(
      f.service.startPassword(context, {
        ...passwordFields,
        newPassword: password,
        confirmPassword: password,
      }),
      hasCode('PASSWORD_UNCHANGED'),
    );
    const challenge = await f.service.startPassword(context, passwordFields);
    assert.deepEqual(f.state.passwordCodeRequests, ['old@example.test']);
    const stored = JSON.stringify(f.rows.get(challenge.id));
    assert.equal(stored.includes(password), false);
    assert.equal(stored.includes(newPassword), false);
    assert.equal(f.rows.get(challenge.id)?.codeHash, null);
    const result = await f.service.completePassword(context, {
      ...passwordFields,
      challengeId: challenge.id,
      code: '123456',
    });
    assert.equal(result.passwordChanged, true);
    assert.deepEqual(f.state.resets, [
      { email: 'old@example.test', code: '123456', password: newPassword },
    ]);
    assert.equal(f.rows.get(challenge.id)?.state, 'completed');
  });

  test('wrong Django password codes can be retried and are capped at five attempts', async () => {
    const f = fixture();
    const challenge = await f.service.startPassword(context, passwordFields);
    const input = { ...passwordFields, challengeId: challenge.id, code: '000000' };
    for (let attempt = 0; attempt < 5; attempt++) {
      await assert.rejects(
        f.service.completePassword(context, input),
        hasCode(attempt === 4 ? 'CODE_LIMIT' : 'INVALID_CODE'),
      );
      assert.equal(f.rows.get(challenge.id)?.state, attempt === 4 ? 'failed' : 'code_sent');
    }
    await assert.rejects(
      f.service.completePassword(context, { ...input, code: '123456' }),
      hasCode('CHALLENGE_STATE'),
    );
    assert.equal(f.state.resets.length, 5);
    assert.equal(f.state.password, password);
  });

  test('an uncertain password reset is checked with the new password and never reset twice', async () => {
    const f = fixture();
    const challenge = await f.service.startPassword(context, passwordFields);
    f.dependencies.resetPassword = async (email, code, next) => {
      f.state.resets.push({ email, code, password: next });
      f.state.password = next;
      throw new Error('response lost');
    };
    const input = { ...passwordFields, challengeId: challenge.id, code: '123456' };
    await assert.rejects(f.service.completePassword(context, input), hasCode('RESULT_UNCERTAIN'));
    assert.equal(f.rows.get(challenge.id)?.state, 'uncertain');
    const result = await f.service.completePassword(context, input);
    assert.equal(result.passwordChanged, true);
    assert.equal(f.state.resets.length, 1);
    assert.equal(f.state.proofs.at(-1), newPassword);
  });

  test('uncertain password reconciliation cannot substitute the still-current password for the proposed one', async () => {
    const f = fixture();
    const challenge = await f.service.startPassword(context, passwordFields);
    f.dependencies.resetPassword = async (email, code, next) => {
      f.state.resets.push({ email, code, password: next });
      throw new Error('timeout before the upstream result is known');
    };
    const original = { ...passwordFields, challengeId: challenge.id, code: '123456' };
    await assert.rejects(
      f.service.completePassword(context, original),
      hasCode('RESULT_UNCERTAIN'),
    );
    const proofCount = f.state.proofs.length;
    await assert.rejects(
      f.service.completePassword(context, {
        ...original,
        currentPassword: 'UnrelatedPassword3!',
        newPassword: password,
        confirmPassword: password,
      }),
      hasCode('RESULT_UNCERTAIN'),
    );
    assert.equal(f.state.proofs.length, proofCount);
    assert.equal(f.rows.get(challenge.id)?.state, 'uncertain');
    assert.ok(f.rows.get(challenge.id)?.codeHash);
    assert.equal(JSON.stringify(f.rows.get(challenge.id)).includes(newPassword), false);
    await assert.rejects(
      f.service.completePassword(context, original),
      hasCode('RESULT_UNCERTAIN'),
    );
    assert.equal(f.state.resets.length, 1);
  });

  test('password result checks survive a new browser binding and never replay the reset', async () => {
    const f = fixture();
    const challenge = await f.service.startPassword(context, passwordFields);
    f.dependencies.resetPassword = async (email, code, next) => {
      f.state.resets.push({ email, code, password: next });
      f.state.password = next;
      throw new Error('reset saved but response was lost');
    };
    await assert.rejects(
      f.service.completePassword(context, {
        ...passwordFields,
        challengeId: challenge.id,
        code: '123456',
      }),
      hasCode('RESULT_UNCERTAIN'),
    );
    const reloaded = { ...context, bindingHash: 'new-browser-binding' };
    f.advance(31 * 60_000);
    assert.equal((await f.service.getPendingChallenges(reloaded))[0].purpose, 'password');
    await assert.rejects(
      f.service.reconcilePassword(reloaded, { challengeId: challenge.id, newPassword: password }),
      hasCode('RESULT_UNCERTAIN'),
    );
    assert.equal(f.rows.get(challenge.id)?.state, 'uncertain');
    f.state.profile.email = 'email-changed-elsewhere@example.test';
    const result = await f.service.reconcilePassword(reloaded, {
      challengeId: challenge.id,
      newPassword,
    });
    assert.equal(result.passwordChanged, true);
    assert.equal(f.rows.get(challenge.id)?.state, 'completed');
    assert.equal(f.rows.get(challenge.id)?.codeHash, null);
    assert.equal(f.state.resets.length, 1);
    await f.service.reconcilePassword(reloaded, { challengeId: challenge.id, newPassword });
    assert.equal(f.state.resets.length, 1);
  });

  test('another account cannot reconcile a submitted outcome', async () => {
    const f = fixture();
    const id = await emailReady(f);
    f.dependencies.patchEmail = async () => {
      throw new Error('unknown');
    };
    await assert.rejects(
      f.service.commitEmail(context, { challengeId: id, password }),
      hasCode('RESULT_UNCERTAIN'),
    );
    f.state.profile.id = 'account-b';
    await assert.rejects(
      f.service.checkEmailChange(
        { userId: 'account-b', bindingHash: 'new-browser' },
        { challengeId: id },
      ),
      hasCode('CHALLENGE_UNAVAILABLE'),
    );
    assert.equal(f.rows.get(id)?.state, 'uncertain');
  });

  test('online password proof uses fresh bearer identity and rejects a different immutable account', async (t) => {
    const previous = process.env.DJANGO_INTERNAL_BASE_URL;
    const oldPublic = process.env.NEXT_PUBLIC_DJANGO_API_BASE_URL;
    process.env.DJANGO_INTERNAL_BASE_URL = 'https://mock.invalid/api/v1';
    delete process.env.NEXT_PUBLIC_DJANGO_API_BASE_URL;
    t.after(() => {
      if (previous === undefined) delete process.env.DJANGO_INTERNAL_BASE_URL;
      else process.env.DJANGO_INTERNAL_BASE_URL = previous;
      if (oldPublic !== undefined) process.env.NEXT_PUBLIC_DJANGO_API_BASE_URL = oldPublic;
    });
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith('/auth/user-login')) {
        assert.deepEqual(JSON.parse(String(init?.body)), { email: 'old@example.test', password });
        return Response.json({
          success: true,
          data: { access: 'fresh-test-access', refresh: 'fresh-test-refresh' },
        });
      }
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fresh-test-access');
      return Response.json({
        success: true,
        data: { id: 'different-account', email: 'old@example.test' },
      });
    });
    await assert.rejects(
      verifyCurrentAccountPassword(context.userId, 'old@example.test', password),
      hasCode('ACCOUNT_MISMATCH'),
    );
    assert.deepEqual(calls, ['/api/v1/auth/user-login', '/api/v1/account/my-profile']);
  });
});

describe('Password change confirmation', () => {
  const input = {
    challengeId: 'fixture-challenge',
    code: '123456',
    currentPassword: 'FixtureCurrent7!',
    newPassword: 'FixtureReplacement8!',
    confirmPassword: 'FixtureReplacement8!',
  };

  test('password client uses the bounded same-origin route and accepts only a confirmed sign-out result', async (t) => {
    t.mock.method(
      globalThis,
      'fetch',
      async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        assert.ok(init);
        assert.equal(url, '/next-api/account/security/password');
        assert.equal(init.credentials, 'same-origin');
        assert.equal(init.cache, 'no-store');
        assert.equal(init.method, 'POST');
        assert.deepEqual(JSON.parse(String(init.body)), input);
        return Response.json({ success: true, data: { signInRequired: true } });
      },
    );
    assert.deepEqual(await completeAccountPasswordChange(input), {
      success: true,
      data: { signInRequired: true },
    });
  });

  test('wrong codes remain retryable while network uncertainty is explicit and never automatically retried', async (t) => {
    const mock = t.mock.method(globalThis, 'fetch', async () =>
      Response.json(
        {
          success: false,
          code: 'invalid_input',
          securityCode: 'INVALID_CODE',
          error: 'Check the latest code.',
        },
        { status: 400 },
      ),
    );
    const result = await completeAccountPasswordChange(input);
    assert.equal(result.success, false);
    if (!result.success) {
      assert.equal(result.code, 'invalid_input');
      assert.equal(result.securityCode, 'INVALID_CODE');
    }
    mock.mock.mockImplementation(async () => {
      throw new Error('timeout');
    });
    const uncertain = await completeAccountPasswordChange(input);
    assert.equal(uncertain.success, false);
    if (!uncertain.success) assert.equal(uncertain.securityCode, 'RESULT_UNCERTAIN');
    assert.equal(mock.mock.callCount(), 2);
  });

  test('a malformed success cannot cause the UI to claim a password change; reconciliation uses its own operation', async (t) => {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true }));
    assert.equal((await completeAccountPasswordChange(input)).success, false);
    mock.mock.mockImplementation(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      assert.ok(init);
      assert.deepEqual(JSON.parse(String(init.body)), {
        operation: 'reconcile',
        challengeId: input.challengeId,
        newPassword: input.newPassword,
      });
      return Response.json({ success: true, data: { signInRequired: true } });
    });
    assert.equal(
      (
        await reconcileAccountPasswordChange({
          challengeId: input.challengeId,
          newPassword: input.newPassword,
        })
      ).success,
      true,
    );
  });
});

describe('Editable profile fields', () => {
  test('profile DTO preserves only explicit readonly cooldown metadata for the authenticated owner', () => {
    const profile = readProfileData(
      {
        success: true,
        data: {
          id: 'owner',
          email: 'owner@example.test',
          next_dob_update: '2030-01-01T00:00:00Z',
          next_email_update: '2030-02-01T00:00:00Z',
          private_secret: 'must not reach the client',
        },
      },
      'owner',
    );
    assert.equal(profile.next_dob_update, '2030-01-01T00:00:00Z');
    assert.equal(profile.next_email_update, '2030-02-01T00:00:00Z');
    assert.equal('private_secret' in profile, false);
    assert.throws(() => readProfileData({ success: true, data: profile }, 'different-owner'));
  });

  test('availability uses backend dates, maps DOB correctly, and fails closed on malformed policy', () => {
    const available = getProfileFieldAvailability(
      {
        next_dob_update: '2030-01-01T00:00:00Z',
        next_first_name_update: '2020-01-01T00:00:00Z',
        next_country_update: 'unrecognized-policy-value',
        date_updated: '2029-12-31T23:59:59Z',
      },
      Date.parse('2026-01-01T00:00:00Z'),
    );
    assert.equal(available.date_of_birth.editable, false);
    assert.equal(available.date_of_birth.availableAt, '2030-01-01T00:00:00.000Z');
    assert.equal(available.first_name.editable, true);
    assert.equal(available.country.editable, false);
    assert.equal(available.username.editable, true);
  });

  test('profile validation rejects readonly metadata, unsupported clearing, and unsafe links without throwing', () => {
    for (const input of [
      { next_email_update: '2020-01-01' },
      { website: 'javascript:alert(1)' },
      { website: 'ftp://example.test' },
      { website: 'not a URL' },
      { bio: '' },
      { gender: 'none' },
      { date_of_birth: '2100-01-01' },
    ])
      assert.equal(profileTextUpdateSchema.safeParse(input).success, false);
    assert.equal(
      profileTextUpdateSchema.safeParse({ website: 'https://example.test' }).success,
      true,
    );
  });

  test('server multipart validation normalizes known countries and rejects arbitrary country values', async () => {
    const input = new FormData();
    input.set('country', 'Nigeria');
    assert.equal((await profileUpdateForm(input)).get('country'), 'NG');
    input.set('country', 'not-a-country');
    await assert.rejects(profileUpdateForm(input));
  });
});
