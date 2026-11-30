import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { getSettingsCapabilities } from './capabilities';
import {
  getUserSecurityPrisma,
  isUserSecurityDatabaseConfigured,
} from '@/lib/prisma/userSecurity/userSecurityPrisma';
import {
  getAccountSecurityStore,
  type AccountSecurityChallenge,
  type CreateAccountSecurityChallenge,
  type UpdateAccountSecurityChallenge,
} from './store';

describe('Store configuration', () => {
  function environment(
    t: { after(fn: () => void): void },
    values: Record<string, string | undefined>,
  ) {
    for (const [name, value] of Object.entries(values)) {
      const previous = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      });
    }
  }

  test('Admin Ops configuration cannot enable or receive user-security persistence', (t) => {
    environment(t, {
      NEON_USER_SECURITY_URL: undefined,
      NEON_USER_SECURITY_POOLED_URL: undefined,
      NEON_ADMIN_OPS_LEDGER_URL: 'postgresql://fixture:fixture@127.0.0.1:1/admin_ops',
      NEON_ADMIN_OPS_LEDGER_POOLED_URL: 'postgresql://fixture:fixture@127.0.0.1:1/admin_ops',
      CODEX_PRIMARY_MAIL_AGENT_TOKEN: 'fixture-mail-token',
    });
    assert.equal(isUserSecurityDatabaseConfigured(), false);
    assert.throws(() => getUserSecurityPrisma());
    assert.equal(getSettingsCapabilities().emailChange, false);
    assert.equal(getSettingsCapabilities().passwordChange, false);
  });

  test('email changes require delivery as well as dedicated security storage', (t) => {
    environment(t, {
      NEON_USER_SECURITY_URL: undefined,
      NEON_USER_SECURITY_POOLED_URL: 'postgresql://fixture:fixture@127.0.0.1:1/user_security',
      CODEX_PRIMARY_MAIL_AGENT_TOKEN: undefined,
    });
    assert.equal(isUserSecurityDatabaseConfigured(), true);
    assert.equal(getSettingsCapabilities().emailChange, false);
    assert.equal(getSettingsCapabilities().passwordChange, true);
    process.env.CODEX_PRIMARY_MAIL_AGENT_TOKEN = 'fixture-mail-token';
    assert.equal(getSettingsCapabilities().emailChange, true);
  });
});

describe('Account isolation and transactions', () => {
  test('account security operations lock first and cannot read or mutate a different account', async (t) => {
    const previousClient = global.__userSecurityPrisma__;
    const previousUrl = process.env.NEON_USER_SECURITY_POOLED_URL;
    process.env.NEON_USER_SECURITY_POOLED_URL = 'postgresql://test:test@127.0.0.1:1/test';
    t.after(() => {
      global.__userSecurityPrisma__ = previousClient;
      if (previousUrl === undefined) delete process.env.NEON_USER_SECURITY_POOLED_URL;
      else process.env.NEON_USER_SECURITY_POOLED_URL = previousUrl;
    });

    const now = new Date('2026-10-28T12:00:00Z');
    const otherChallenge: AccountSecurityChallenge = {
      id: 'other-challenge',
      userId: 'user-b',
      bindingHash: 'other-binding',
      currentEmail: 'old@example.test',
      targetEmail: 'new@example.test',
      codeHash: null,
      purpose: 'email',
      state: 'sending',
      attemptCount: 0,
      expiresAt: now,
      proofExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const challenges = new Map([[otherChallenge.id, otherChallenge]]);
    let locked = false;
    const attempts: Array<{ userId: string; scope: string; createdAt: Date }> = [];
    const requireOwner = (where: { userId?: string }) => {
      assert.equal(locked, true);
      assert.equal(where.userId, 'user-a');
    };
    const client = {
      async $executeRaw(strings: TemplateStringsArray, key: string) {
        assert.equal(locked, false);
        assert.match(strings.join('?'), /pg_advisory_xact_lock\(hashtextextended\(\?/);
        assert.equal(key, 'account-security:user-a');
        locked = true;
      },
      accountSecurityChallenge: {
        async findFirst({ where }: { where: { id: string; userId: string } }) {
          requireOwner(where);
          const value = challenges.get(where.id);
          return value?.userId === where.userId ? value : null;
        },
        async findMany({ where }: { where: { userId: string } }) {
          requireOwner(where);
          return [...challenges.values()].filter((value) => value.userId === where.userId);
        },
        async create({ data }: { data: CreateAccountSecurityChallenge & { userId: string } }) {
          requireOwner(data);
          const value: AccountSecurityChallenge = {
            ...data,
            id: data.id ?? 'own-challenge',
            codeHash: data.codeHash ?? null,
            attemptCount: data.attemptCount ?? 0,
            proofExpiresAt: data.proofExpiresAt ?? null,
            createdAt: data.createdAt ?? now,
            updatedAt: data.updatedAt ?? now,
          };
          challenges.set(value.id, value);
          return value;
        },
        async update({
          where,
          data,
        }: {
          where: { id: string; userId: string };
          data: UpdateAccountSecurityChallenge;
        }) {
          requireOwner(where);
          assert.equal(Object.hasOwn(data, 'userId'), false);
          const existing = challenges.get(where.id);
          if (existing?.userId !== where.userId) throw new Error('Challenge not found.');
          const value = {
            ...existing,
            ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
          };
          challenges.set(value.id, value);
          return value;
        },
      },
      accountSecurityAttempt: {
        async create({ data }: { data: { userId: string; scope: string } }) {
          requireOwner(data);
          attempts.push({ ...data, createdAt: now });
        },
        async count({
          where,
        }: {
          where: { userId: string; scope: string; createdAt: { gte: Date } };
        }) {
          requireOwner(where);
          return attempts.filter(
            (value) =>
              value.userId === where.userId &&
              value.scope === where.scope &&
              value.createdAt >= where.createdAt.gte,
          ).length;
        },
        async findFirst({ where }: { where: { userId: string; scope: string } }) {
          requireOwner(where);
          return (
            attempts.find(
              (value) => value.userId === where.userId && value.scope === where.scope,
            ) ?? null
          );
        },
      },
    };
    global.__userSecurityPrisma__ = {
      $transaction: async (run: (value: typeof client) => Promise<unknown>) => run(client),
    } as unknown as ReturnType<typeof getUserSecurityPrisma>;

    await getAccountSecurityStore().transaction('user-a', async (transaction) => {
      assert.equal(await transaction.getChallenge(otherChallenge.id), null);
      assert.deepEqual(await transaction.listChallenges(), []);
      await assert.rejects(transaction.updateChallenge(otherChallenge.id, { state: 'cancelled' }));
      const own = await transaction.createChallenge({
        ...otherChallenge,
        id: 'own-challenge',
      });
      assert.equal(own.userId, 'user-a');
      const updated = await transaction.updateChallenge(own.id, {
        state: 'code_sent',
        userId: 'user-b',
      } as UpdateAccountSecurityChallenge);
      assert.equal(updated.userId, 'user-a');
      assert.equal(updated.state, 'code_sent');
      assert.equal((await transaction.listChallenges()).length, 1);
      assert.equal(await transaction.lastAttempt('email-send'), null);
      await transaction.recordAttempt('email-send');
      assert.equal(await transaction.countAttempts('email-send', now), 1);
      assert.equal(await transaction.countAttempts('password-proof', now), 0);
      assert.equal(await transaction.lastAttempt('email-send'), now);
    });
    assert.equal(challenges.get(otherChallenge.id)?.state, 'sending');
  });
});
