-- Fork tombstones (agents.status = 'deleted') keep their row instead of a hard
-- delete. Upstream 0353_daily_onslaught backfills lifecycle_state from status
-- and maps every unknown status, including 'deleted', to 'ready'. Lifecycle code
-- then treats a tombstone as a live agent (company hold projection rewrites its
-- status, connection checks pass). A tombstone is a finished termination, so
-- record it as terminated. Touches only rows with status 'deleted' and only the
-- lifecycle columns 0353 added in this same deploy batch.
UPDATE "agents"
SET "lifecycle_state" = 'terminated', "lifecycle_holds" = '[]'::jsonb, "lifecycle_operation" = NULL
WHERE "status" = 'deleted' AND "lifecycle_state" NOT IN ('terminated', 'rejected');
