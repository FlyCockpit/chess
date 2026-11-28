-- Each statement returns zero rows; pinned to 0_init's eighteen application tables.
SELECT 'missing fixture table rows' AS violation
WHERE (SELECT count(*) FROM "user" WHERE id LIKE 'fx_user_%') <> 5
   OR (SELECT count(*) FROM "session" WHERE id LIKE 'fx_session_%') <> 2
   OR (SELECT count(*) FROM "account" WHERE id LIKE 'fx_account_%') <> 3
   OR (SELECT count(*) FROM "verification" WHERE id LIKE 'fx_verification_%') <> 3
   OR (SELECT count(*) FROM "two_factor" WHERE id LIKE 'fx_two_factor_%') <> 2
   OR (SELECT count(*) FROM "app_setting" WHERE key LIKE 'fx.%') <> 3
   OR (SELECT count(*) FROM "device_code" WHERE id LIKE 'fx_device_%') <> 2
   OR (SELECT count(*) FROM "apikey" WHERE id LIKE 'fx_apikey_%') <> 2
   OR (SELECT count(*) FROM "chess_match" WHERE id LIKE 'fx_match_%') <> 2
   OR (SELECT count(*) FROM "openrouter_connection" WHERE id LIKE 'fx_connection_%') <> 1;

SELECT 'broken fixture ownership' AS violation
WHERE EXISTS (SELECT FROM "session" s LEFT JOIN "user" u ON u.id = s."userId" WHERE u.id IS NULL)
   OR EXISTS (SELECT FROM "account" a LEFT JOIN "user" u ON u.id = a."userId" WHERE u.id IS NULL)
   OR EXISTS (SELECT FROM "two_factor" t LEFT JOIN "user" u ON u.id = t."userId" WHERE u.id IS NULL)
   OR EXISTS (SELECT FROM "device_code" d LEFT JOIN "user" u ON u.id = d."userId" WHERE d."userId" IS NOT NULL AND u.id IS NULL)
   OR EXISTS (SELECT FROM "apikey" a LEFT JOIN "user" u ON u.id = a."referenceId" WHERE u.id IS NULL)
   OR EXISTS (SELECT FROM "chess_match" c LEFT JOIN "user" u ON u.id = c."ownerId" WHERE u.id IS NULL);

SELECT 'changed fixture boundaries' AS violation
WHERE NOT EXISTS (SELECT FROM "user" WHERE id='fx_user_unicode' AND name='Zoë Ångström 😀')
   OR NOT EXISTS (SELECT FROM "verification" WHERE id='fx_verification_boundary' AND "expiresAt"="createdAt" AND value='')
   OR NOT EXISTS (SELECT FROM "chess_match" WHERE id='fx_match_draft' AND NOT published AND "runToken" IS NULL AND "heartbeatAt" IS NULL AND result IS NULL AND "whiteCostMicros" IS NULL AND archive->'moves'='[]'::jsonb)
   OR NOT EXISTS (SELECT FROM "chess_match" WHERE id='fx_match_public' AND published AND "whiteCostMicros"=0 AND "blackCostMicros"=9223372036854775807 AND "blackIllegal"=2147483647 AND archive->'nested'->>'text'='quotes and Unicode Å');

SELECT required.name AS missing_index FROM (VALUES
  ('user_email_key'), ('user_role_idx'), ('user_email_idx'), ('user_name_idx'),
  ('session_token_key'), ('session_userId_idx'), ('session_expiresAt_idx'),
  ('account_issuer_accountId_key'), ('account_userId_idx'),
  ('verification_identifier_idx'), ('verification_expiresAt_idx'), ('two_factor_userId_key'),
  ('device_code_deviceCode_key'), ('device_code_userCode_key'), ('device_code_userId_idx'), ('device_code_expiresAt_idx'),
  ('apikey_key_idx'), ('apikey_configId_idx'), ('apikey_referenceId_idx'), ('apikey_expiresAt_idx'),
  ('chess_match_slug_key'), ('chess_match_published_createdAt_id_idx'), ('chess_match_ownerId_createdAt_idx'), ('chess_match_status_heartbeatAt_idx')
) required(name)
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_indexes i WHERE i.schemaname='public' AND i.indexname=required.name);

-- Each statement returns zero rows. The 0_init fixture archives record no termination,
-- so unknown endings stay NULL.
SELECT 'fixture match ending invented' AS violation
WHERE EXISTS (SELECT FROM "chess_match" WHERE id LIKE 'fx_match_%' AND "ending" IS NOT NULL);

SELECT id || ' stored as ' || coalesce("ending"::text, 'NULL') AS violation
FROM "chess_match"
WHERE (id = 'fx_ending_stopped' AND "ending" IS DISTINCT FROM '{"kind":"cancelled"}'::jsonb)
   OR (id = 'fx_ending_error' AND "ending" IS DISTINCT FROM '{"kind":"interrupted"}'::jsonb)
   OR (id = 'fx_ending_forfeit'
       AND "ending" IS DISTINCT FROM '{"kind":"illegal-forfeit","side":"w","illegal":3}'::jsonb);

-- Omitting credentialSource must retain the operator default.
SELECT id || ' has credentialSource ' || "credentialSource" AS violation
FROM "chess_match"
WHERE "credentialSource" IS DISTINCT FROM 'operator';

-- Stored ruleset versions match their archives; unknown versions remain NULL.
SELECT id || ' stored as ' || coalesce("rulesVersion", 'NULL') AS violation
FROM "chess_match"
WHERE (id = 'fx_rules_v1' AND "rulesVersion" IS DISTINCT FROM 'cockpit-v1')
   OR (id IN ('fx_match_draft', 'fx_match_public') AND "rulesVersion" IS NOT NULL);

SELECT 'lost folded column defaults or nullability' AS violation
WHERE EXISTS (SELECT FROM "chess_match" WHERE "spectatorEvaluations" IS NOT NULL OR "whiteTruncated" IS NOT NULL OR "blackTruncated" IS NOT NULL)
   OR NOT EXISTS (SELECT FROM "openrouter_connection" WHERE id='fx_connection_1' AND status='active' AND "label" IS NULL AND "expiresAt" IS NULL AND "limitMicros"=9223372036854775807 AND "createdAt" IS NOT NULL AND "updatedAt" IS NOT NULL AND "lastCheckedAt" IS NOT NULL);

SELECT 'missing folded index' AS violation
WHERE NOT EXISTS (SELECT FROM pg_indexes WHERE schemaname='public' AND indexname='openrouter_connection_userId_key' AND indexdef='CREATE UNIQUE INDEX "openrouter_connection_userId_key" ON public.openrouter_connection USING btree ("userId")')
   OR NOT EXISTS (SELECT FROM pg_indexes WHERE schemaname='public' AND indexname='chess_match_status_createdAt_idx' AND indexdef='CREATE INDEX "chess_match_status_createdAt_idx" ON public.chess_match USING btree (status, "createdAt")');

SELECT 'missing connection ownership cascade' AS violation
WHERE NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='openrouter_connection'::regclass AND conname='openrouter_connection_userId_fkey' AND contype='f' AND confrelid='"user"'::regclass AND confdeltype='c' AND confupdtype='c' AND pg_get_constraintdef(oid)='FOREIGN KEY ("userId") REFERENCES "user"(id) ON UPDATE CASCADE ON DELETE CASCADE');

-- folded from 20261127221614_chess_prompt_versions.check.sql
-- Existing prelaunch rows are deliberately unversioned, never backfilled with guessed provenance.
SELECT id AS invented_prompt_provenance
FROM "chess_match"
WHERE id IN ('fx_match_draft', 'fx_match_public', 'fx_rules_v1', 'fx_ending_stopped', 'fx_ending_error', 'fx_ending_forfeit') AND ("promptVersion" IS NOT NULL OR "promptHash" IS NOT NULL);

SELECT 'missing prompt filter index' AS violation
WHERE NOT EXISTS (
  SELECT FROM pg_catalog.pg_indexes
  WHERE schemaname = 'public' AND indexname = 'chess_match_promptVersion_createdAt_id_idx'
);

-- folded from 20261127224826_chess_human_turns.check.sql
-- Existing prelaunch rows remain idle; no invented in-progress turn or queued input.
SELECT id AS invented_turn FROM "chess_match"
WHERE "turnType" <> 'idle' OR "turnId" IS NOT NULL OR "turnSide" IS NOT NULL
  OR "turnExpectedSeq" IS NOT NULL OR "turnStartedAt" IS NOT NULL
  OR "turnDeadline" IS NOT NULL OR "pendingMove" IS NOT NULL;

SELECT 'missing turn deadline index' AS violation
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_indexes
  WHERE schemaname = 'public' AND indexname = 'chess_match_turnType_turnDeadline_id_idx');

-- Exercise the real row constraint, status/turn/sequence/claim CAS and rollback.
-- The inner subtransaction rolls every test write back, preserving fixture data.
DO $turn_test$
DECLARE n integer;
BEGIN
  IF NOT EXISTS (SELECT FROM "chess_match" WHERE id = 'fx_match_draft') THEN RETURN; END IF;
  BEGIN
    UPDATE "chess_match" SET status = 'running', "turnType" = 'model',
      "turnId" = '11111111-1111-4111-8111-111111111111', "turnSide" = 'w',
      "turnExpectedSeq" = 0, "turnStartedAt" = '2026-11-27 00:00:00',
      "turnDeadline" = '2026-11-27 00:01:00', "runToken" = 'fixture-claim'
    WHERE id = 'fx_match_draft' AND "turnType" = 'idle';
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 1 THEN RAISE EXCEPTION 'model claim failed'; END IF;

    UPDATE "chess_match" SET "turnType" = 'human', "runToken" = NULL
    WHERE id = 'fx_match_draft' AND status = 'running' AND "turnType" = 'model'
      AND "turnId" = '11111111-1111-4111-8111-111111111111'
      AND "turnExpectedSeq" = 0 AND "runToken" = 'wrong-claim';
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 0 THEN RAISE EXCEPTION 'stale claim changed a turn'; END IF;

    UPDATE "chess_match" SET "turnType" = 'human', "runToken" = NULL
    WHERE id = 'fx_match_draft' AND status = 'running' AND "turnType" = 'model'
      AND "turnId" = '11111111-1111-4111-8111-111111111111'
      AND "turnExpectedSeq" = 0 AND "runToken" = 'fixture-claim';
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 1 THEN RAISE EXCEPTION 'park did not release claim'; END IF;

    BEGIN
      UPDATE "chess_match" SET "runToken" = 'leaked-claim' WHERE id = 'fx_match_draft';
      RAISE EXCEPTION 'human retained worker claim';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
      UPDATE "chess_match" SET "turnDeadline" = '2026-11-27 00:05:00.001' WHERE id = 'fx_match_draft';
      RAISE EXCEPTION 'unbounded deadline accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
      UPDATE "chess_match" SET "turnId" = NULL WHERE id = 'fx_match_draft';
      RAISE EXCEPTION 'partial turn accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
      UPDATE "chess_match" SET "turnType" = 'human-move', "pendingMove" =
        '{"move":"e2e4","receivedAt":"2026-11-27T00:01:00.000Z"}' WHERE id = 'fx_match_draft';
      RAISE EXCEPTION 'deadline move accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
      UPDATE "chess_match" SET "turnType" = 'human-move', "pendingMove" =
        '{"move":"e2e4","receivedAt":"2026-11-27T00:00:01.000Z","extra":"unbounded"}' WHERE id = 'fx_match_draft';
      RAISE EXCEPTION 'unknown pending input accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
      UPDATE "chess_match" SET "turnType" = 'human-move', "pendingMove" = '[]' WHERE id = 'fx_match_draft';
      RAISE EXCEPTION 'input queue accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;

    UPDATE "chess_match" SET "turnType" = 'human-move', "pendingMove" =
      '{"move":"e2e4","receivedAt":"2026-11-27T00:00:01.000Z"}'
    WHERE id = 'fx_match_draft' AND status = 'running' AND "turnType" = 'human'
      AND "turnId" = '11111111-1111-4111-8111-111111111111' AND "turnExpectedSeq" = 0
      AND "turnDeadline" > '2026-11-27 00:00:01';
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 1 THEN RAISE EXCEPTION 'human move not accepted'; END IF;
    UPDATE "chess_match" SET "pendingMove" =
      '{"move":"d2d4","receivedAt":"2026-11-27T00:00:02.000Z"}'
    WHERE id = 'fx_match_draft' AND status = 'running' AND "turnType" = 'human'
      AND "turnId" = '11111111-1111-4111-8111-111111111111' AND "turnExpectedSeq" = 0;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 0 THEN RAISE EXCEPTION 'duplicate move overwrote accepted input'; END IF;
    BEGIN
      UPDATE "chess_match" SET status = 'stopped' WHERE id = 'fx_match_draft';
      RAISE EXCEPTION 'terminal row kept active input';
    EXCEPTION WHEN check_violation THEN NULL; END;

    UPDATE "chess_match" SET status = 'stopped', "turnType" = 'idle',
      "turnId" = NULL, "turnSide" = NULL, "turnExpectedSeq" = NULL,
      "turnStartedAt" = NULL, "turnDeadline" = NULL, "pendingMove" = NULL
    WHERE id = 'fx_match_draft' AND status = 'running' AND "turnType" = 'human-move'
      AND "turnId" = '11111111-1111-4111-8111-111111111111' AND "turnExpectedSeq" = 0;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 1 THEN RAISE EXCEPTION 'terminal turn cleanup failed'; END IF;
    RAISE EXCEPTION USING ERRCODE = 'ZX001', MESSAGE = 'rollback turn fixture';
  EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL; END;
  IF EXISTS (SELECT FROM "chess_match" WHERE id = 'fx_match_draft' AND (status <> 'draft' OR "turnType" <> 'idle'))
    THEN RAISE EXCEPTION 'turn fixture rollback failed'; END IF;
END $turn_test$;

-- folded from 20261127231029_chess_official_entries.check.sql
-- No historic curated game can be retroactively enrolled by this migration.
SELECT id AS retroactive_official_entry FROM "chess_official_entry";

SELECT 'missing atomic ledger trigger' AS violation
WHERE (SELECT count(*) FROM pg_catalog.pg_trigger WHERE NOT tgisinternal
  AND tgname IN ('chess_official_enrollment_guard','chess_official_terminal','chess_official_delete')) <> 3;

SELECT 'mutable official flag remains after contract' AS violation
WHERE EXISTS (SELECT FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'chess_match' AND column_name = 'official');

-- folded from 20261127235911_chess_account_deletion.check.sql
SELECT id AS invented_authentication_proof FROM "session" WHERE "authenticatedAt" IS NOT NULL;
SELECT id AS invented_deletion FROM "user"
WHERE "deletionRequestedAt" IS NOT NULL OR "deletionState" <> 'active'
  OR "deletionCursor" IS NOT NULL OR "deletionAttempts" <> 0;
SELECT id AS missing_public_identity FROM "chess_match"
WHERE "publicId" IS NULL OR "publicId" = id;
SELECT 'missing public replay index' AS violation WHERE NOT EXISTS (
  SELECT FROM pg_catalog.pg_indexes WHERE schemaname = 'public'
  AND indexname = 'chess_match_published_createdAt_publicId_idx'
);
DO $deletion_fixture$
BEGIN
  IF NOT EXISTS (SELECT FROM "user" WHERE id = 'fx_user_plain') THEN RETURN; END IF;
  BEGIN
    UPDATE "user" SET "deletionState" = 'pending' WHERE id = 'fx_user_plain';
    RAISE EXCEPTION 'pending deletion without timestamp accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    UPDATE "user" SET "deletionRequestedAt" = now(), "deletionState" = 'pending'
    WHERE id = 'fx_user_plain';
    UPDATE "user" SET "deletionState" = 'cleaning', "deletionCursor" = 'cursor', "deletionAttempts" = 1
    WHERE id = 'fx_user_plain';
    RAISE EXCEPTION USING ERRCODE = 'ZX002', MESSAGE = 'rollback deletion lifecycle fixture';
  EXCEPTION WHEN SQLSTATE 'ZX002' THEN NULL; END;
END $deletion_fixture$;

-- folded from 20261128115055_app_function_search_path.check.sql
-- Audit every non-extension application function, not only trigger names.
-- This also catches new app functions that omit an explicit trusted path.
SELECT p.proname AS unpinned_app_function
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = pg_catalog.current_schema() AND p.prokind IN ('f','p')
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  AND NOT coalesce(pg_catalog.format('search_path=pg_catalog, %I, pg_temp', n.nspname) = ANY(p.proconfig), false);

-- folded baseline checks for newly squashed tables, defaults, indexes and FKs
SELECT 'missing folded 1.0 tables or indexes' AS violation
FROM (VALUES
  ('user_deletionState_id_idx'),
  ('chess_match_promptVersion_createdAt_id_idx'),
  ('chess_match_turnType_turnDeadline_id_idx'),
  ('chess_match_publicId_key'),
  ('chess_match_published_createdAt_publicId_idx'),
  ('chess_match_hiddenAt_createdAt_id_idx'),
  ('chess_match_runnerMachineId_runnerState_id_idx'),
  ('chess_match_source_status_createdAt_idx'),
  ('chess_match_source_runnerResumeDeadline_id_idx'),
  ('runner_machine_credentialDigest_key'),
  ('runner_machine_userId_id_idx'),
  ('runner_machine_expiresAt_idx'),
  ('chess_creation_matchId_key'),
  ('chess_official_entry_matchId_key'),
  ('chess_official_entry_startedAt_id_idx'),
  ('chess_official_entry_promptVersion_rulesKey_initialPosition_idx'),
  ('chess_official_entry_scopeKey_idx'),
  ('runner_claim_tokenDigest_key'),
  ('runner_claim_machineId_key'),
  ('runner_claim_expiresAt_id_idx'),
  ('runner_claim_userId_machineId_expiresAt_idx'),
  ('runner_claim_sessionId_idx'),
  ('chess_replay_report_dedupKey_key'),
  ('chess_replay_report_matchId_createdAt_id_idx'),
  ('chess_replay_report_reporterId_id_idx'),
  ('chess_replay_report_reviewedAt_createdAt_id_idx'),
  ('chess_moderation_action_matchId_createdAt_id_idx'),
  ('chess_moderation_action_actorId_id_idx'),
  ('runner_command_matchId_revision_key'),
  ('runner_command_matchId_ackedAt_cancelledAt_expiresAt_idx'),
  ('runner_command_expiresAt_id_idx'),
  ('runner_event_createdAt_id_idx'),
  ('runner_event_matchId_idx')
) req(name)
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_indexes i WHERE i.schemaname='public' AND i.indexname=req.name);

SELECT 'missing folded 1.0 foreign key or action' AS violation
WHERE NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chess_match'::regclass AND conname='chess_match_ownerId_fkey' AND contype='f' AND confdeltype='n' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chess_match'::regclass AND conname='chess_match_runnerMachineId_fkey' AND contype='f' AND confdeltype='n' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='runner_machine'::regclass AND conname='runner_machine_userId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chess_creation'::regclass AND conname='chess_creation_matchId_fkey' AND contype='f' AND confdeltype='n' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chess_official_entry'::regclass AND conname='chess_official_entry_matchId_fkey' AND contype='f' AND confdeltype='n' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='runner_claim'::regclass AND conname='runner_claim_userId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='runner_claim'::regclass AND conname='runner_claim_sessionId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='runner_claim'::regclass AND conname='runner_claim_machineId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chess_replay_report'::regclass AND conname='chess_replay_report_matchId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chess_replay_report'::regclass AND conname='chess_replay_report_reporterId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chess_moderation_action'::regclass AND conname='chess_moderation_action_matchId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chess_moderation_action'::regclass AND conname='chess_moderation_action_actorId_fkey' AND contype='f' AND confdeltype='n' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='runner_command'::regclass AND conname='runner_command_matchId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c')
   OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='runner_event'::regclass AND conname='runner_event_matchId_fkey' AND contype='f' AND confdeltype='c' AND confupdtype='c');
