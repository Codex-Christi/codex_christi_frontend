import 'server-only';

import { getUserSecurityPrisma } from '@/lib/prisma/userSecurity/userSecurityPrisma';

export type AccountSecurityPurpose = 'email' | 'password';
export type AccountSecurityChallengeState =
  | 'sending'
  | 'code_sent'
  | 'email_verified'
  | 'password_verified'
  | 'committing'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'failed'
  | 'uncertain';

export interface AccountSecurityChallenge {
  id: string;
  userId: string;
  bindingHash: string;
  currentEmail: string;
  targetEmail: string;
  codeHash: string | null;
  purpose: AccountSecurityPurpose;
  state: AccountSecurityChallengeState;
  attemptCount: number;
  expiresAt: Date;
  proofExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CreateAccountSecurityChallenge = Omit<
  AccountSecurityChallenge,
  'userId' | 'id' | 'codeHash' | 'attemptCount' | 'proofExpiresAt' | 'createdAt' | 'updatedAt'
> &
  Partial<
    Pick<
      AccountSecurityChallenge,
      'id' | 'codeHash' | 'attemptCount' | 'proofExpiresAt' | 'createdAt' | 'updatedAt'
    >
  >;

export type UpdateAccountSecurityChallenge = Partial<
  Pick<
    AccountSecurityChallenge,
    'state' | 'codeHash' | 'attemptCount' | 'expiresAt' | 'proofExpiresAt'
  >
>;

export interface AccountSecurityTransaction {
  getChallenge(id: string): Promise<AccountSecurityChallenge | null>;
  listChallenges(): Promise<AccountSecurityChallenge[]>;
  createChallenge(input: CreateAccountSecurityChallenge): Promise<AccountSecurityChallenge>;
  updateChallenge(
    id: string,
    patch: UpdateAccountSecurityChallenge,
  ): Promise<AccountSecurityChallenge>;
  recordAttempt(scope: string): Promise<void>;
  countAttempts(scope: string, since: Date): Promise<number>;
  lastAttempt(scope: string): Promise<Date | null>;
}

export interface AccountSecurityStore {
  transaction<T>(
    userId: string,
    run: (transaction: AccountSecurityTransaction) => Promise<T>,
  ): Promise<T>;
}

const states = new Set<AccountSecurityChallengeState>([
  'sending',
  'code_sent',
  'email_verified',
  'password_verified',
  'committing',
  'completed',
  'cancelled',
  'expired',
  'failed',
  'uncertain',
]);

function readChallenge(
  value: Omit<AccountSecurityChallenge, 'purpose' | 'state'> & { purpose: string; state: string },
): AccountSecurityChallenge {
  if (
    (value.purpose !== 'email' && value.purpose !== 'password') ||
    !states.has(value.state as AccountSecurityChallengeState)
  ) {
    throw new Error('Invalid account security challenge state.');
  }
  return {
    ...value,
    purpose: value.purpose,
    state: value.state as AccountSecurityChallengeState,
  };
}

export const accountSecurityStore: AccountSecurityStore = {
  async transaction(userId, run) {
    if (!userId) throw new Error('An account is required for security operations.');
    return getUserSecurityPrisma().$transaction(async (client) => {
      // Serializes this account across application instances. The lock ends with the transaction.
      await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`account-security:${userId}`}, 0))`;

      const transaction: AccountSecurityTransaction = {
        async getChallenge(id) {
          const value = await client.accountSecurityChallenge.findFirst({ where: { id, userId } });
          return value ? readChallenge(value) : null;
        },
        async listChallenges() {
          const values = await client.accountSecurityChallenge.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
          });
          return values.map(readChallenge);
        },
        async createChallenge(input) {
          return readChallenge(
            await client.accountSecurityChallenge.create({ data: { ...input, userId } }),
          );
        },
        async updateChallenge(id, patch) {
          return readChallenge(
            await client.accountSecurityChallenge.update({
              where: { id, userId },
              data: {
                state: patch.state,
                codeHash: patch.codeHash,
                attemptCount: patch.attemptCount,
                expiresAt: patch.expiresAt,
                proofExpiresAt: patch.proofExpiresAt,
              },
            }),
          );
        },
        async recordAttempt(scope) {
          await client.accountSecurityAttempt.create({ data: { userId, scope } });
        },
        countAttempts(scope, since) {
          return client.accountSecurityAttempt.count({
            where: { userId, scope, createdAt: { gte: since } },
          });
        },
        async lastAttempt(scope) {
          const value = await client.accountSecurityAttempt.findFirst({
            where: { userId, scope },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
          });
          return value?.createdAt ?? null;
        },
      };
      return run(transaction);
    });
  },
};

export function getAccountSecurityStore(): AccountSecurityStore {
  return accountSecurityStore;
}
