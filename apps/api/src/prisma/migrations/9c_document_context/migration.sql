ALTER TABLE "assistant_inputs"
    ADD COLUMN "documentContext" TEXT,
    ADD COLUMN "documentExpiresAt" TIMESTAMP(3),
    ADD COLUMN "documentVersion" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "assistant_inputs_documentExpiresAt_idx" ON "assistant_inputs"("documentExpiresAt");
