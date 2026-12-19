-- AlterTable
ALTER TABLE "transactions" ADD COLUMN     "aiAssisted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "aiOperationId" TEXT,
ADD COLUMN     "correctionRequested" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "telegramExpenseId" TEXT,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "debts" ADD COLUMN     "aiAssisted" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "telegram_inbox" (
    "id" TEXT NOT NULL,
    "updateId" BIGINT NOT NULL,
    "payload" JSONB NOT NULL,
    "chatId" BIGINT,
    "threadId" INTEGER,
    "telegramId" BIGINT,
    "state" TEXT NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "leaseId" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telegram_inbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telegram_expense_drafts" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "telegramId" BIGINT NOT NULL,
    "chatId" BIGINT NOT NULL,
    "threadId" INTEGER,
    "messageId" INTEGER NOT NULL,
    "botMessageId" INTEGER,
    "accountId" TEXT NOT NULL,
    "categoryId" TEXT,
    "amount" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'CONFIRM',
    "version" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telegram_expense_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telegram_pairing_tokens" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telegram_pairing_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telegram_outbox" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telegram_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_routes" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "chatId" BIGINT NOT NULL,
    "threadId" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "assistant_routes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_settings" (
    "orgId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "providers" JSONB NOT NULL,
    "monthlyLimitMicros" INTEGER NOT NULL,
    "dailyLimit" INTEGER NOT NULL,
    "expiryHours" INTEGER NOT NULL,
    "retentionHours" INTEGER NOT NULL,
    "allowedUsers" TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_settings_pkey" PRIMARY KEY ("orgId")
);

-- CreateTable
CREATE TABLE "assistant_preferences" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "consentAt" TIMESTAMP(3),
    "consentScope" TEXT,
    "compact" BOOLEAN NOT NULL DEFAULT false,
    "aliases" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "assistant_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_inputs" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chatId" BIGINT NOT NULL,
    "threadId" INTEGER NOT NULL,
    "messageId" INTEGER NOT NULL,
    "replyTo" INTEGER,
    "audioRef" TEXT,
    "transcript" TEXT,
    "extraction" TEXT,
    "state" TEXT NOT NULL DEFAULT 'RECEIVED',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_inputs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_batches" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chatId" BIGINT NOT NULL,
    "threadId" INTEGER NOT NULL,
    "messageId" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 1,
    "state" TEXT NOT NULL DEFAULT 'ACTIVE',
    "screen" JSONB NOT NULL DEFAULT '{}',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_drafts" (
    "id" TEXT NOT NULL,
    "inputId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "batchId" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'DRAFT',
    "selected" BOOLEAN NOT NULL DEFAULT true,
    "entryId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_usage" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "inputId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "units" INTEGER NOT NULL,
    "costMicros" INTEGER NOT NULL,
    "elapsedMs" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistant_usage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "telegram_inbox_updateId_key" ON "telegram_inbox"("updateId");

-- CreateIndex
CREATE INDEX "telegram_inbox_state_availableAt_idx" ON "telegram_inbox"("state", "availableAt");

-- CreateIndex
CREATE INDEX "telegram_inbox_chatId_threadId_telegramId_state_idx" ON "telegram_inbox"("chatId", "threadId", "telegramId", "state");

-- CreateIndex
CREATE INDEX "telegram_expense_drafts_expiresAt_idx" ON "telegram_expense_drafts"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "telegram_expense_drafts_chatId_messageId_key" ON "telegram_expense_drafts"("chatId", "messageId");

-- CreateIndex
CREATE UNIQUE INDEX "telegram_expense_drafts_chatId_botMessageId_key" ON "telegram_expense_drafts"("chatId", "botMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "telegram_pairing_tokens_digest_key" ON "telegram_pairing_tokens"("digest");

-- CreateIndex
CREATE INDEX "telegram_outbox_availableAt_idx" ON "telegram_outbox"("availableAt");

-- CreateIndex
CREATE INDEX "assistant_routes_orgId_idx" ON "assistant_routes"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_routes_chatId_threadId_key" ON "assistant_routes"("chatId", "threadId");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_preferences_orgId_userId_key" ON "assistant_preferences"("orgId", "userId");

-- CreateIndex
CREATE INDEX "assistant_inputs_expiresAt_idx" ON "assistant_inputs"("expiresAt");

-- CreateIndex
CREATE INDEX "assistant_inputs_orgId_userId_idx" ON "assistant_inputs"("orgId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_inputs_chatId_messageId_key" ON "assistant_inputs"("chatId", "messageId");

-- CreateIndex
CREATE INDEX "assistant_batches_orgId_userId_chatId_threadId_idx" ON "assistant_batches"("orgId", "userId", "chatId", "threadId");

-- CreateIndex
CREATE INDEX "assistant_batches_expiresAt_idx" ON "assistant_batches"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_batches_chatId_messageId_key" ON "assistant_batches"("chatId", "messageId");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_drafts_entryId_key" ON "assistant_drafts"("entryId");

-- CreateIndex
CREATE INDEX "assistant_drafts_batchId_idx" ON "assistant_drafts"("batchId");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_drafts_inputId_position_key" ON "assistant_drafts"("inputId", "position");

-- CreateIndex
CREATE INDEX "assistant_usage_orgId_createdAt_idx" ON "assistant_usage"("orgId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "transactions_aiOperationId_key" ON "transactions"("aiOperationId");

-- CreateIndex
CREATE UNIQUE INDEX "transactions_telegramExpenseId_key" ON "transactions"("telegramExpenseId");

-- AddForeignKey
ALTER TABLE "assistant_routes" ADD CONSTRAINT "assistant_routes_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_settings" ADD CONSTRAINT "assistant_settings_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_preferences" ADD CONSTRAINT "assistant_preferences_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_inputs" ADD CONSTRAINT "assistant_inputs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_batches" ADD CONSTRAINT "assistant_batches_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_drafts" ADD CONSTRAINT "assistant_drafts_inputId_fkey" FOREIGN KEY ("inputId") REFERENCES "assistant_inputs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_drafts" ADD CONSTRAINT "assistant_drafts_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "assistant_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_usage" ADD CONSTRAINT "assistant_usage_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "telegram_inbox_actor_active" ON "telegram_inbox" ("chatId", "threadId", "telegramId") WHERE "state" = 'PROCESSING';
