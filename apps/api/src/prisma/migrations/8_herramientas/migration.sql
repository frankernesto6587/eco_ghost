-- AlterTable
ALTER TABLE "assistant_inputs" ADD COLUMN     "documentRef" TEXT;

-- CreateTable
CREATE TABLE "assistant_contexts" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chatId" BIGINT NOT NULL,
    "threadId" INTEGER NOT NULL,
    "filters" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_contexts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_insights" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "inputId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistant_insights_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_proposals" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "count" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_alerts" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "routeId" TEXT NOT NULL,
    "telegramId" BIGINT NOT NULL,
    "definition" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "nextAt" TIMESTAMP(3) NOT NULL,
    "lastCheckedAt" TIMESTAMP(3),
    "lastSentAt" TIMESTAMP(3),
    "lastMatch" TEXT,
    "lastError" TEXT,
    "leaseId" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_alert_deliveries" (
    "id" TEXT NOT NULL,
    "alertId" TEXT NOT NULL,
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "state" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_alert_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "assistant_contexts_orgId_userId_chatId_threadId_key" ON "assistant_contexts"("orgId", "userId", "chatId", "threadId");

-- CreateIndex
CREATE INDEX "assistant_insights_orgId_createdAt_idx" ON "assistant_insights"("orgId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_insights_inputId_kind_event_key" ON "assistant_insights"("inputId", "kind", "event");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_proposals_orgId_code_key" ON "assistant_proposals"("orgId", "code");

-- CreateIndex
CREATE INDEX "assistant_alerts_enabled_nextAt_idx" ON "assistant_alerts"("enabled", "nextAt");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_alerts_orgId_userId_fingerprint_key" ON "assistant_alerts"("orgId", "userId", "fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_alert_deliveries_alertId_scheduledAt_key" ON "assistant_alert_deliveries"("alertId", "scheduledAt");

-- AddForeignKey
ALTER TABLE "assistant_contexts" ADD CONSTRAINT "assistant_contexts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_contexts" ADD CONSTRAINT "assistant_contexts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_insights" ADD CONSTRAINT "assistant_insights_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_insights" ADD CONSTRAINT "assistant_insights_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_proposals" ADD CONSTRAINT "assistant_proposals_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_alerts" ADD CONSTRAINT "assistant_alerts_routeId_fkey" FOREIGN KEY ("routeId") REFERENCES "assistant_routes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_alerts" ADD CONSTRAINT "assistant_alerts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_alerts" ADD CONSTRAINT "assistant_alerts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_alert_deliveries" ADD CONSTRAINT "assistant_alert_deliveries_alertId_fkey" FOREIGN KEY ("alertId") REFERENCES "assistant_alerts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
