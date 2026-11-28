-- cockpit-chess:transactional
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- cockpit-chess:history-capture (records the history table for the commit marker; keep it here)
DO $cockpit_chess$ BEGIN PERFORM set_config('cockpit_chess.history', coalesce(to_regclass('_prisma_migrations')::oid::text, ''), true); END $cockpit_chess$;

-- All app-defined functions (two functions serving three official-ledger
-- triggers) are pinned independently of callers and pg_restore's empty path.
-- pg_temp must be explicit and last: PostgreSQL otherwise searches it first
-- for relations, even before pg_catalog. No caller-controlled schemas are used.
SELECT pg_catalog.set_config('search_path',
  pg_catalog.format('pg_catalog, %I, pg_temp', pg_catalog.current_schema()), true);
-- cockpit-chess:reviewed Pin the audited enrollment function to the trusted transaction-local path without changing its body or authority.
ALTER FUNCTION chess_official_enrollment_guard() SET search_path FROM CURRENT;
-- cockpit-chess:reviewed Pin the audited settlement function to the trusted transaction-local path without changing its body or authority.
ALTER FUNCTION chess_official_settle() SET search_path FROM CURRENT;

-- cockpit-chess:commit-marker (lets the runner prove this transaction committed; keep it last)
DO $cockpit_chess$ DECLARE history text := current_setting('cockpit_chess.history', true); BEGIN IF history <> '' THEN EXECUTE format('UPDATE %s SET "logs" = %L WHERE "id" = (SELECT "id" FROM %s WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL ORDER BY "started_at" DESC LIMIT 1)', history::oid::regclass, 'cockpit-chess:committed', history::oid::regclass); END IF; END $cockpit_chess$;
COMMIT;
