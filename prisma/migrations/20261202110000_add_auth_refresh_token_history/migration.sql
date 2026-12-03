CREATE TABLE "AuthRefreshToken" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consumedAt" TIMESTAMP(3),
    "rotationId" TEXT,

    CONSTRAINT "AuthRefreshToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AuthRefreshToken_tokenHash_key" ON "AuthRefreshToken"("tokenHash");
CREATE INDEX "AuthRefreshToken_sessionId_issuedAt_idx" ON "AuthRefreshToken"("sessionId", "issuedAt");

ALTER TABLE "AuthRefreshToken"
ADD CONSTRAINT "AuthRefreshToken_sessionId_fkey"
FOREIGN KEY ("sessionId") REFERENCES "AuthSession"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "AuthRefreshToken" ("id", "sessionId", "tokenHash", "issuedAt", "consumedAt")
SELECT "id" || ':' || "refreshTokenHash", "id", "refreshTokenHash", CURRENT_TIMESTAMP, NULL
FROM "AuthSession"
WHERE "refreshTokenHash" IS NOT NULL;
