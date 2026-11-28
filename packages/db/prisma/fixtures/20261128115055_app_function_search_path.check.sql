-- Audit every non-extension application function, not only trigger names.
-- This also catches new app functions that omit an explicit trusted path.
SELECT p.proname AS unpinned_app_function
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = pg_catalog.current_schema() AND p.prokind IN ('f','p')
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  AND NOT coalesce(pg_catalog.format('search_path=pg_catalog, %I, pg_temp', n.nspname) = ANY(p.proconfig), false);
