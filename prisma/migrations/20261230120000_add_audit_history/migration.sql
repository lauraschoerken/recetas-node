-- Historial de recetas e ingredientes. Se escribe con disparadores: el evento entra
-- en la misma transacción que el cambio, venga de donde venga. Solo se guardan los
-- nombres de los campos cambiados, nunca sus valores.
CREATE TABLE "AuditEvent" (
    "id" SERIAL PRIMARY KEY,
    "txId" BIGINT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "label" TEXT,
    "ownerId" INTEGER,
    "actorId" INTEGER,
    "fields" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "AuditEvent_txId_entityType_entityId_key" ON "AuditEvent"("txId", "entityType", "entityId");
CREATE INDEX "AuditEvent_createdAt_idx" ON "AuditEvent"("createdAt");
CREATE INDEX "AuditEvent_entityType_entityId_idx" ON "AuditEvent"("entityType", "entityId");

CREATE TABLE "AuditDismissal" (
    "id" SERIAL PRIMARY KEY,
    "entityType" TEXT NOT NULL,
    "entityId" INTEGER NOT NULL,
    "rule" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "AuditDismissal_entityType_entityId_rule_key" ON "AuditDismissal"("entityType", "entityId", "rule");

CREATE FUNCTION audit_record(kind TEXT, entity INTEGER, what TEXT, name TEXT, owner INTEGER, changed TEXT[])
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO "AuditEvent" ("txId", "entityType", "entityId", "action", "label", "ownerId", "actorId", "fields", "createdAt")
    VALUES (txid_current(), kind, entity, what, name, owner,
            COALESCE(NULLIF(current_setting('app.actor_id', TRUE), '')::INTEGER, CASE WHEN what = 'CREATE' THEN owner END),
            changed, (now() AT TIME ZONE 'UTC'))
    ON CONFLICT ("txId", "entityType", "entityId") DO UPDATE SET
        "fields" = ARRAY(SELECT DISTINCT unnest("AuditEvent"."fields" || EXCLUDED."fields") ORDER BY 1),
        "action" = CASE
            WHEN "AuditEvent"."action" = 'CREATE' THEN 'CREATE'
            WHEN 'DELETE' IN ("AuditEvent"."action", EXCLUDED."action") THEN 'DELETE'
            ELSE 'UPDATE' END,
        "label" = COALESCE(EXCLUDED."label", "AuditEvent"."label"),
        "actorId" = COALESCE("AuditEvent"."actorId", EXCLUDED."actorId");
END $$;

-- Cambios en la propia receta o ingrediente. Argumentos: tipo, columna del nombre, columna del dueño.
CREATE FUNCTION audit_entity() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    row_data JSONB := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
    changed TEXT[] := ARRAY[]::TEXT[];
    what TEXT := CASE TG_OP WHEN 'INSERT' THEN 'CREATE' ELSE TG_OP END;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        SELECT COALESCE(array_agg(n.key ORDER BY n.key), ARRAY[]::TEXT[]) INTO changed
        FROM jsonb_each(row_data) n
        WHERE n.key <> 'updatedAt' AND n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key;
        IF cardinality(changed) = 0 THEN RETURN NULL; END IF;
        IF 'status' = ANY(changed) AND row_data ->> 'status' = 'ARCHIVED' THEN what := 'DELETE'; END IF;
    END IF;
    PERFORM audit_record(TG_ARGV[0], (row_data ->> 'id')::INTEGER, what,
                         row_data ->> TG_ARGV[1], (row_data ->> TG_ARGV[2])::INTEGER, changed);
    RETURN NULL;
END $$;

CREATE TRIGGER "Recipe_audit" AFTER INSERT OR UPDATE OR DELETE ON "Recipe"
    FOR EACH ROW EXECUTE FUNCTION audit_entity('recipe', 'title', 'userId');
CREATE TRIGGER "Ingredient_audit" AFTER INSERT OR UPDATE OR DELETE ON "Ingredient"
    FOR EACH ROW EXECUTE FUNCTION audit_entity('ingredient', 'name', 'createdByUserId');

-- Un cambio en un hijo cuenta como cambio de la receta o ingrediente y renueva su fecha.
-- Argumentos: tipo del padre, nombre del campo que se anota.
CREATE FUNCTION audit_child() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    row_data JSONB := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
    parent INTEGER;
    parent_name TEXT;
    owner INTEGER;
    moment TIMESTAMP(3) := (now() AT TIME ZONE 'UTC');
BEGIN
    IF TG_OP = 'UPDATE' AND to_jsonb(NEW) = to_jsonb(OLD) THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME = 'RecipeComponentOption' THEN
        SELECT c."recipeId" INTO parent FROM "RecipeComponent" c WHERE c."id" = (row_data ->> 'componentId')::INTEGER;
    ELSIF TG_ARGV[0] = 'recipe' THEN
        parent := (row_data ->> 'recipeId')::INTEGER;
    ELSE
        parent := (row_data ->> 'ingredientId')::INTEGER;
    END IF;

    IF TG_ARGV[0] = 'recipe' THEN
        UPDATE "Recipe" SET "updatedAt" = moment WHERE "id" = parent;
        SELECT "title", "userId" INTO parent_name, owner FROM "Recipe" WHERE "id" = parent;
    ELSE
        UPDATE "Ingredient" SET "updatedAt" = moment WHERE "id" = parent;
        SELECT "name", "createdByUserId" INTO parent_name, owner FROM "Ingredient" WHERE "id" = parent;
    END IF;
    -- Si el padre ya no está, se está borrando en cascada y ya tiene su propio evento.
    IF parent_name IS NULL THEN RETURN NULL; END IF;
    PERFORM audit_record(TG_ARGV[0], parent, 'UPDATE', parent_name, owner, ARRAY[TG_ARGV[1]]);
    RETURN NULL;
END $$;

CREATE TRIGGER "RecipeIngredient_audit" AFTER INSERT OR UPDATE OR DELETE ON "RecipeIngredient"
    FOR EACH ROW EXECUTE FUNCTION audit_child('recipe', 'ingredients');
CREATE TRIGGER "RecipeComponent_audit" AFTER INSERT OR UPDATE OR DELETE ON "RecipeComponent"
    FOR EACH ROW EXECUTE FUNCTION audit_child('recipe', 'components');
CREATE TRIGGER "RecipeComponentOption_audit" AFTER INSERT OR UPDATE OR DELETE ON "RecipeComponentOption"
    FOR EACH ROW EXECUTE FUNCTION audit_child('recipe', 'components');
CREATE TRIGGER "IngredientVariant_audit" AFTER INSERT OR UPDATE OR DELETE ON "IngredientVariant"
    FOR EACH ROW EXECUTE FUNCTION audit_child('ingredient', 'variants');
CREATE TRIGGER "UnitConversion_audit" AFTER INSERT OR UPDATE OR DELETE ON "UnitConversion"
    FOR EACH ROW EXECUTE FUNCTION audit_child('ingredient', 'conversions');
