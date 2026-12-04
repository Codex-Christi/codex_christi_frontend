-- CreateTable
CREATE TABLE "AccountSecurityChallenge" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "bindingHash" TEXT NOT NULL,
    "currentEmail" TEXT NOT NULL,
    "targetEmail" TEXT NOT NULL,
    "codeHash" TEXT,
    "purpose" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "proofExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountSecurityChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccountSecurityAttempt" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountSecurityAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AccountSecurityChallenge_userId_state_idx" ON "AccountSecurityChallenge"("userId", "state");
CREATE INDEX "AccountSecurityChallenge_userId_createdAt_idx" ON "AccountSecurityChallenge"("userId", "createdAt");
CREATE INDEX "AccountSecurityChallenge_createdAt_idx" ON "AccountSecurityChallenge"("createdAt");
CREATE INDEX "AccountSecurityAttempt_userId_scope_createdAt_idx" ON "AccountSecurityAttempt"("userId", "scope", "createdAt");
CREATE INDEX "AccountSecurityAttempt_createdAt_idx" ON "AccountSecurityAttempt"("createdAt");
