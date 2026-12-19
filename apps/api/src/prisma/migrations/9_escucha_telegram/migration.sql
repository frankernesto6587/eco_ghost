-- Los temas vinculados conservan la escucha normal hasta que el propietario la cambie.
ALTER TABLE "assistant_routes" ADD COLUMN "dedicated" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "activatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN "privateUserId" TEXT,
    ADD CONSTRAINT "assistant_routes_privateUserId_fkey"
        FOREIGN KEY ("privateUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "assistant_routes_privateUserId_key" ON "assistant_routes"("privateUserId");
