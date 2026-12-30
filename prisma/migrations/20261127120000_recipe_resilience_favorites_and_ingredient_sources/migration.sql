-- Additive migration: existing recipes remain readable throughout deployment.
ALTER TABLE "Recipe"
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "archivedAt" TIMESTAMP(3),
  ADD COLUMN "sourceRecipeId" INTEGER,
  ADD COLUMN "sourceRevisionId" INTEGER,
  ADD COLUMN "sourceTitleSnapshot" TEXT,
  ADD COLUMN "sourceAuthorSnapshot" TEXT;

ALTER TABLE "Ingredient"
  ADD COLUMN "externalSource" TEXT,
  ADD COLUMN "externalId" TEXT,
  ADD COLUMN "externalImportedAt" TIMESTAMP(3),
  ADD COLUMN "externalPayloadHash" TEXT;

ALTER TABLE "RecipeIngredient"
  ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "purpose" TEXT;

ALTER TABLE "RecipeComponentOption"
  ADD COLUMN "pinnedRevisionId" INTEGER,
  ADD COLUMN "recipeSnapshot" JSONB;
ALTER TABLE "WeekPlan" ADD COLUMN "recipeSnapshot" JSONB;

CREATE TABLE "RecipeRevision" (
  "id" SERIAL NOT NULL,
  "recipeId" INTEGER NOT NULL,
  "version" INTEGER NOT NULL,
  "snapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RecipeRevision_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RecipeFavorite" (
  "id" SERIAL NOT NULL,
  "userId" INTEGER NOT NULL,
  "recipeId" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RecipeFavorite_pkey" PRIMARY KEY ("id")
);

DROP INDEX IF EXISTS "RecipeIngredient_recipeId_ingredientId_key";
CREATE INDEX "RecipeIngredient_recipeId_ingredientId_idx" ON "RecipeIngredient"("recipeId", "ingredientId");
CREATE INDEX "Recipe_status_isPublic_idx" ON "Recipe"("status", "isPublic");
CREATE INDEX "Recipe_sourceRecipeId_idx" ON "Recipe"("sourceRecipeId");
CREATE INDEX "RecipeRevision_recipeId_createdAt_idx" ON "RecipeRevision"("recipeId", "createdAt");
CREATE UNIQUE INDEX "RecipeRevision_recipeId_version_key" ON "RecipeRevision"("recipeId", "version");
CREATE INDEX "RecipeFavorite_recipeId_idx" ON "RecipeFavorite"("recipeId");
CREATE UNIQUE INDEX "RecipeFavorite_userId_recipeId_key" ON "RecipeFavorite"("userId", "recipeId");
CREATE UNIQUE INDEX "Ingredient_externalSource_externalId_key" ON "Ingredient"("externalSource", "externalId");

ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_sourceRecipeId_fkey"
  FOREIGN KEY ("sourceRecipeId") REFERENCES "Recipe"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "RecipeRevision" ADD CONSTRAINT "RecipeRevision_recipeId_fkey"
  FOREIGN KEY ("recipeId") REFERENCES "Recipe"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_sourceRevisionId_fkey"
  FOREIGN KEY ("sourceRevisionId") REFERENCES "RecipeRevision"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "RecipeComponentOption" ADD CONSTRAINT "RecipeComponentOption_pinnedRevisionId_fkey"
  FOREIGN KEY ("pinnedRevisionId") REFERENCES "RecipeRevision"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "RecipeFavorite" ADD CONSTRAINT "RecipeFavorite_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RecipeFavorite" ADD CONSTRAINT "RecipeFavorite_recipeId_fkey"
  FOREIGN KEY ("recipeId") REFERENCES "Recipe"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A deleted source recipe must not erase another user's planning history.
ALTER TABLE "WeekPlan" DROP CONSTRAINT IF EXISTS "WeekPlan_recipeId_fkey";
ALTER TABLE "WeekPlan" ADD CONSTRAINT "WeekPlan_recipeId_fkey"
  FOREIGN KEY ("recipeId") REFERENCES "Recipe"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Fix the legacy egg representation without deleting any user data. New
-- installations already use these canonical records in the seed catalog.
UPDATE "Ingredient"
SET "unit" = 'g', "preferredUnit" = COALESCE("preferredUnit", 'unidad')
WHERE lower("name") = 'huevo' AND "status" = 'GLOBAL';

-- Unit and variant consolidation is intentionally performed by the
-- post-deploy migrate-ingredient-semantics script. It can repoint every
-- dependent row before removing duplicates, which a plain rename cannot do.
