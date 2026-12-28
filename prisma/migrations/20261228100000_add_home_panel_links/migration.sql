-- Enlaces con el panel Household. De los códigos y claves solo se guarda su huella.
CREATE TABLE "PanelLink" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "scopes" TEXT NOT NULL,
    "codeHash" TEXT,
    "codeChallenge" TEXT,
    "redirectUri" TEXT,
    "codeExpiresAt" TIMESTAMP(3),
    "refreshHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "PanelLink_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PanelLink_codeHash_key" ON "PanelLink"("codeHash");
CREATE UNIQUE INDEX "PanelLink_refreshHash_key" ON "PanelLink"("refreshHash");
CREATE INDEX "PanelLink_userId_idx" ON "PanelLink"("userId");
ALTER TABLE "PanelLink" ADD CONSTRAINT "PanelLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
