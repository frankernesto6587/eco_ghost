ALTER TABLE "transactions"
  ADD COLUMN "manualPending" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "transactions_manual_pending_origin"
    CHECK (NOT "manualPending" OR (
      NOT "aiAssisted" AND "debtId" IS NULL AND "aiOperationId" IS NULL AND "telegramExpenseId" IS NULL
      AND "status" <> 'APPROVED'
    ));
