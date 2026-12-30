ALTER TABLE "WeekPlan" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

CREATE FUNCTION "bump_week_plan_version"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."version" := OLD."version" + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "week_plan_version_before_update"
BEFORE UPDATE ON "WeekPlan"
FOR EACH ROW EXECUTE FUNCTION "bump_week_plan_version"();

CREATE TABLE "WeekPlanRequest" (
  "userId" INTEGER NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "operation" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "entryIds" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WeekPlanRequest_pkey" PRIMARY KEY ("userId", "operation", "key")
);
