import 'server-only';

import { PrismaPg } from '@prisma/adapter-pg';
import { normalizePostgresSslMode } from '@/lib/prisma/postgresSslMode';
import { PrismaClient } from './generated/userSecurity/client';

function resolveUserSecurityConnectionString(): string | null {
  return (
    process.env.NEON_USER_SECURITY_POOLED_URL?.trim() ||
    process.env.NEON_USER_SECURITY_URL?.trim() ||
    null
  );
}

export function isUserSecurityDatabaseConfigured() {
  return Boolean(resolveUserSecurityConnectionString());
}

declare global {
  var __userSecurityPrisma__: PrismaClient | undefined;
}

let userSecuritySingleton: PrismaClient | undefined;

export function getUserSecurityPrisma() {
  const connectionString = resolveUserSecurityConnectionString();
  if (!connectionString)
    throw new Error(
      'No User Security database URL is configured. Set NEON_USER_SECURITY_POOLED_URL for runtime access.',
    );

  const cachedClient = global.__userSecurityPrisma__ ?? userSecuritySingleton;
  if (cachedClient) return cachedClient;

  const adapter = new PrismaPg({ connectionString: normalizePostgresSslMode(connectionString) });
  const prisma = new PrismaClient({ adapter });
  userSecuritySingleton = prisma;
  if (process.env.NODE_ENV !== 'production') global.__userSecurityPrisma__ = prisma;
  return prisma;
}
