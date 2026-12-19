CREATE TABLE "assistant_credentials" (
    "orgId" TEXT NOT NULL,
    "version" UUID NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "assistant_credentials_pkey" PRIMARY KEY ("orgId"),
    CONSTRAINT "assistant_credentials_orgId_fkey"
        FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
