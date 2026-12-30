CREATE TABLE "IngredientDislike" (
  "id" SERIAL NOT NULL,
  "userId" INTEGER NOT NULL,
  "ingredientId" INTEGER NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "IngredientDislike_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProductDislike" (
  "id" SERIAL NOT NULL,
  "userId" INTEGER NOT NULL,
  "productId" INTEGER NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductDislike_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IngredientDislike_userId_ingredientId_key"
  ON "IngredientDislike"("userId", "ingredientId");
CREATE INDEX "IngredientDislike_ingredientId_idx"
  ON "IngredientDislike"("ingredientId");
CREATE UNIQUE INDEX "ProductDislike_userId_productId_key"
  ON "ProductDislike"("userId", "productId");
CREATE INDEX "ProductDislike_productId_idx"
  ON "ProductDislike"("productId");

ALTER TABLE "IngredientDislike" ADD CONSTRAINT "IngredientDislike_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "IngredientDislike" ADD CONSTRAINT "IngredientDislike_ingredientId_fkey"
  FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProductDislike" ADD CONSTRAINT "ProductDislike_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProductDislike" ADD CONSTRAINT "ProductDislike_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
