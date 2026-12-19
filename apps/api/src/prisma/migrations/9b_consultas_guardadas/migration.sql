CREATE TABLE "assistant_query_memories" (
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "routeId" TEXT NOT NULL,
    "definitions" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "assistant_query_memories_pkey" PRIMARY KEY ("orgId", "userId", "routeId"),
    CONSTRAINT "assistant_query_memories_userId_orgId_fkey"
        FOREIGN KEY ("userId","orgId") REFERENCES "org_members"("userId","orgId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "assistant_query_memories_routeId_fkey"
        FOREIGN KEY ("routeId") REFERENCES "assistant_routes"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "assistant_query_memories_routeId_idx" ON "assistant_query_memories"("routeId");
