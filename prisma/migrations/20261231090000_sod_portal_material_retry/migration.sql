ALTER TABLE "SodPortalMaterial" ADD COLUMN IF NOT EXISTS "failures" INTEGER NOT NULL DEFAULT 0;

-- Orders whose last read failed are tried again now, including those the old schedule had given up on.
-- Never-read ones also get their re-read count back.
UPDATE "SodPortalMaterial"
SET "nextCheckAt" = (now() AT TIME ZONE 'utc'), "checks" = CASE WHEN "fetchedAt" IS NULL THEN 0 ELSE "checks" END
WHERE "lastError" IS NOT NULL;
