-- Additive-only migration: existing recipes keep their current behaviour.
ALTER TABLE "Recipe"
ADD COLUMN "sourceUpdateAvailable" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "sourceChangeReason" TEXT,
ADD COLUMN "sourceChangedAt" TIMESTAMP(3);
