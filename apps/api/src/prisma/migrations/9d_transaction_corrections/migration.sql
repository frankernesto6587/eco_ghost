CREATE TABLE "transaction_corrections" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orgId" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "transactionId" TEXT NOT NULL REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "baseVersion" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "status" "TransactionStatus" NOT NULL DEFAULT 'PENDING',
  "edits" JSONB NOT NULL,
  "review" JSONB NOT NULL,
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedBy" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "rejectionReason" TEXT,
  "withdrawnAt" TIMESTAMP(3)
);

CREATE INDEX "transaction_corrections_orgId_status_createdAt_id_idx"
  ON "transaction_corrections" ("orgId", "status", "createdAt", "id");
CREATE INDEX "transaction_corrections_transactionId_idx" ON "transaction_corrections" ("transactionId");
CREATE UNIQUE INDEX "transaction_corrections_one_pending"
  ON "transaction_corrections" ("transactionId") WHERE "status" = 'PENDING' AND "withdrawnAt" IS NULL;
