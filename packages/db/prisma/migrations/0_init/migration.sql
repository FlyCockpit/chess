-- cockpit-chess:transactional
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- cockpit-chess:history-capture (records the history table for the commit marker; keep it here)
DO $cockpit_chess$ BEGIN PERFORM set_config('cockpit_chess.history', coalesce(to_regclass('_prisma_migrations')::oid::text, ''), true); END $cockpit_chess$;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- CreateEnum
CREATE TYPE "ChessModerationReason" AS ENUM ('privacy', 'harassment', 'illegal_content', 'spam', 'other', 'no_violation');

-- CreateTable
CREATE TABLE "user" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "image" TEXT,
    "role" TEXT NOT NULL DEFAULT 'user',
    "locale" TEXT NOT NULL DEFAULT 'en-US',
    "banned" BOOLEAN,
    "banReason" TEXT,
    "banExpires" TIMESTAMP(3),
    "twoFactorEnabled" BOOLEAN,
    "operationalAlerts" BOOLEAN NOT NULL DEFAULT true,

    "deletionRequestedAt" TIMESTAMP(3),
    "deletionState" TEXT NOT NULL DEFAULT 'active',
    "deletionCursor" TEXT,
    "deletionAttempts" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "user_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "user_deletion_lifecycle_check" CHECK ((("deletionState" = 'active' AND "deletionRequestedAt" IS NULL AND "deletionCursor" IS NULL AND "deletionAttempts" = 0) OR ("deletionState" IN ('pending', 'cleaning') AND "deletionRequestedAt" IS NOT NULL AND "deletionAttempts" >= 0)))
);

-- CreateTable
CREATE TABLE "session" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "token" TEXT NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL,
    "impersonatedBy" TEXT,
    "activeOrganizationId" TEXT,
    "origin" TEXT NOT NULL DEFAULT 'sign-in',

    "authenticatedAt" TIMESTAMP(3),

    CONSTRAINT "session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "idToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "refreshTokenExpiresAt" TIMESTAMP(3),
    "scope" TEXT,
    "password" TEXT,
    "issuer" TEXT NOT NULL DEFAULT 'local:credential',

    CONSTRAINT "account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verification" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "verification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "two_factor" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "secret" TEXT NOT NULL,
    "backupCodes" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT true,
    "failedVerificationCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "userId" TEXT NOT NULL,

    CONSTRAINT "two_factor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_setting" (
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "value" TEXT NOT NULL,

    CONSTRAINT "app_setting_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "chess_match" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ownerId" TEXT,
    "title" TEXT NOT NULL,
    "whiteName" TEXT NOT NULL,
    "blackName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "published" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL DEFAULT 'hosted',
    "rulesKey" TEXT NOT NULL,
    "contextMode" TEXT NOT NULL,
    "identityMode" TEXT NOT NULL,
    "runToken" TEXT,
    "heartbeatAt" TIMESTAMP(3),
    "archive" JSONB NOT NULL,
    "result" TEXT,
    "whiteModel" TEXT,
    "whiteProtocol" TEXT,
    "blackModel" TEXT,
    "blackProtocol" TEXT,
    "whiteIllegal" INTEGER,
    "blackIllegal" INTEGER,
    "whiteCostMicros" BIGINT,
    "blackCostMicros" BIGINT,
    "moveFormat" TEXT,
    "ending" JSONB,
    "spectatorEvaluations" JSONB,
    "blackTruncated" INTEGER,
    "whiteTruncated" INTEGER,
    "credentialSource" TEXT NOT NULL DEFAULT 'operator',
    "rulesVersion" TEXT,

    "promptVersion" TEXT,
    "promptHash" TEXT,
    "turnType" TEXT NOT NULL DEFAULT 'idle',
    "turnId" TEXT,
    "turnSide" TEXT,
    "turnExpectedSeq" INTEGER,
    "turnStartedAt" TIMESTAMP(3),
    "turnDeadline" TIMESTAMP(3),
    "pendingMove" JSONB,
    "terminalCause" TEXT,
    "publicId" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    "hiddenAt" TIMESTAMP(3),
    "moderationReason" "ChessModerationReason",
    "moderationNote" TEXT,
    "moderationVersion" INTEGER NOT NULL DEFAULT 0,
    "runnerMachineId" TEXT,
    "runnerGeneration" INTEGER,
    "runnerState" TEXT,
    "runnerRevision" INTEGER NOT NULL DEFAULT 0,
    "runnerAcceptedSeq" INTEGER NOT NULL DEFAULT 0,
    "runnerLastContactAt" TIMESTAMP(3),
    "runnerResumeDeadline" TIMESTAMP(3),
    CONSTRAINT "chess_match_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chess_match_turn_state_check" CHECK (COALESCE(
      CASE WHEN "turnType" = 'idle' THEN
        "turnId" IS NULL AND "turnSide" IS NULL AND "turnExpectedSeq" IS NULL
        AND "turnStartedAt" IS NULL AND "turnDeadline" IS NULL AND "pendingMove" IS NULL
      ELSE
        "status" = 'running' AND "turnType" IN ('model', 'human', 'human-move')
        AND "turnId" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND "turnSide" IN ('w', 'b') AND "turnExpectedSeq" >= 0
        AND "turnStartedAt" IS NOT NULL AND "turnDeadline" IS NOT NULL
        AND "turnDeadline" > "turnStartedAt"
        AND "turnDeadline" <= "turnStartedAt" + INTERVAL '300 seconds'
        AND CASE WHEN "turnType" = 'model' THEN "runToken" IS NOT NULL AND length("runToken") > 0
          ELSE "runToken" IS NULL END
        AND CASE WHEN "turnType" = 'human-move' THEN
          jsonb_typeof("pendingMove") = 'object'
          AND octet_length("pendingMove"::text) <= 160
          AND "pendingMove" - 'move' - 'receivedAt' = '{}'::jsonb
          AND jsonb_typeof("pendingMove"->'move') = 'string'
          AND "pendingMove"->>'move' ~ '^[a-h][1-8][a-h][1-8][qrbn]?$'
          AND jsonb_typeof("pendingMove"->'receivedAt') = 'string'
          AND "pendingMove"->>'receivedAt' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
          AND ("pendingMove"->>'receivedAt')::timestamptz >= "turnStartedAt" AT TIME ZONE 'UTC'
          AND ("pendingMove"->>'receivedAt')::timestamptz < "turnDeadline" AT TIME ZONE 'UTC'
        ELSE "pendingMove" IS NULL END
      END, false
    )),
    CONSTRAINT "chess_match_runner_partition" CHECK (
      ("source" = 'runner' AND "runnerState" IS NOT NULL AND "runnerState" IN ('offered', 'accepted', 'starting', 'running', 'stopped', 'rejected', 'abandoned', 'completed', 'error')
        AND "credentialSource" = 'runner-local' AND ("archive"->>'source') IS NOT DISTINCT FROM 'local')
      OR ("source" <> 'runner' AND "runnerState" IS NULL AND "runnerMachineId" IS NULL AND "runnerGeneration" IS NULL)
    ),
    CONSTRAINT "chess_match_runner_sequence" CHECK (
      "runnerRevision" >= 0 AND "runnerAcceptedSeq" >= 0 AND ("runnerGeneration" IS NULL OR "runnerGeneration" > 0)
    )
);

-- CreateTable
CREATE TABLE "device_code" (
    "id" TEXT NOT NULL,
    "deviceCode" TEXT NOT NULL,
    "userCode" TEXT NOT NULL,
    "userId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "lastPolledAt" TIMESTAMP(3),
    "pollingInterval" INTEGER,
    "clientId" TEXT,
    "scope" TEXT,

    CONSTRAINT "device_code_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "apikey" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "configId" TEXT NOT NULL DEFAULT 'default',
    "name" TEXT,
    "start" TEXT,
    "prefix" TEXT,
    "key" TEXT NOT NULL,
    "referenceId" TEXT NOT NULL,
    "refillInterval" INTEGER,
    "refillAmount" INTEGER,
    "lastRefillAt" TIMESTAMP(3),
    "enabled" BOOLEAN DEFAULT true,
    "rateLimitEnabled" BOOLEAN DEFAULT true,
    "rateLimitTimeWindow" INTEGER,
    "rateLimitMax" INTEGER,
    "requestCount" INTEGER DEFAULT 0,
    "remaining" INTEGER,
    "lastRequest" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "permissions" TEXT,
    "metadata" TEXT,

    CONSTRAINT "apikey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "openrouter_connection" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "keyCiphertext" BYTEA NOT NULL,
    "keyNonce" BYTEA NOT NULL,
    "keySecretId" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "keyHint" TEXT NOT NULL,
    "label" TEXT,
    "limitMicros" BIGINT,
    "expiresAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastCheckedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "openrouter_connection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "runner_machine" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "credentialDigest" TEXT NOT NULL,
    "credentialPrefix" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3),
    "connectionGeneration" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "runner_machine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chess_creation" (
    "id" TEXT NOT NULL,
    "configDigest" TEXT NOT NULL,
    "matchId" TEXT,

    CONSTRAINT "chess_creation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chess_official_entry" (
    "id" TEXT NOT NULL,
    "matchId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "promptVersion" TEXT NOT NULL,
    "promptHash" TEXT NOT NULL,
    "rulesKey" TEXT NOT NULL,
    "rules" JSONB NOT NULL,
    "initialFen" TEXT NOT NULL,
    "initialPositionHash" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "billingCohort" TEXT NOT NULL,
    "opponentType" TEXT NOT NULL,
    "whiteModel" TEXT NOT NULL,
    "whiteProtocol" TEXT NOT NULL,
    "blackModel" TEXT NOT NULL,
    "blackProtocol" TEXT NOT NULL,
    "moveFormat" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "cause" TEXT,
    "settledAt" TIMESTAMP(3),
    "result" TEXT,
    "finalFen" TEXT,
    "whiteIllegal" INTEGER,
    "blackIllegal" INTEGER,
    "whiteTruncated" INTEGER,
    "blackTruncated" INTEGER,
    "whiteCostMicros" BIGINT,
    "blackCostMicros" BIGINT,

    CONSTRAINT "chess_official_entry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "runner_claim" (
    "id" TEXT NOT NULL,
    "tokenDigest" TEXT NOT NULL,
    "proofDigest" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "claimedAt" TIMESTAMP(3),
    "userId" TEXT,
    "sessionId" TEXT,
    "machineId" TEXT,

    CONSTRAINT "runner_claim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chess_replay_report" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "matchId" TEXT NOT NULL,
    "reporterId" TEXT,
    "dedupKey" TEXT NOT NULL,
    "reason" "ChessModerationReason" NOT NULL,
    "note" TEXT,
    "reviewedAt" TIMESTAMP(3),

    CONSTRAINT "chess_replay_report_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chess_replay_report_note_bound" CHECK ("note" IS NULL OR char_length("note") <= 1000),
    CONSTRAINT "chess_replay_report_reason" CHECK ("reason" <> 'no_violation'),
    CONSTRAINT "chess_replay_report_digest" CHECK ("dedupKey" ~ '^[a-f0-9]{64}$')
);

-- CreateTable
CREATE TABLE "chess_moderation_action" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "matchId" TEXT NOT NULL,
    "actorId" TEXT,
    "hidden" BOOLEAN NOT NULL,
    "reason" "ChessModerationReason" NOT NULL,
    "note" TEXT NOT NULL,

    CONSTRAINT "chess_moderation_action_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chess_moderation_action_note_bound" CHECK (char_length(btrim("note")) BETWEEN 1 AND 1000),
    CONSTRAINT "chess_moderation_action_hide_reason" CHECK (NOT "hidden" OR "reason" <> 'no_violation')
);

-- CreateTable
CREATE TABLE "runner_command" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "ackedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),

    CONSTRAINT "runner_command_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "runner_command_bounds" CHECK ("kind" IN ('offer', 'start', 'stop', 'resume', 'human-move') AND "revision" > 0 AND octet_length("payload"::text) <= 65536 AND "expiresAt" > "createdAt")
);

-- CreateTable
CREATE TABLE "runner_event" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "payloadDigest" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "runner_event_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "runner_event_digest" CHECK ("payloadDigest" ~ '^[0-9a-f]{64}$')
);

-- CreateIndex
CREATE INDEX "user_role_idx" ON "user"("role");

-- CreateIndex
CREATE INDEX "user_email_idx" ON "user" USING GIN ("email" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "user_name_idx" ON "user" USING GIN ("name" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "user_email_key" ON "user"("email");

-- CreateIndex
CREATE INDEX "session_userId_idx" ON "session"("userId");

-- CreateIndex
CREATE INDEX "session_expiresAt_idx" ON "session"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "session_token_key" ON "session"("token");

-- CreateIndex
CREATE INDEX "account_userId_idx" ON "account"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "account_issuer_accountId_key" ON "account"("issuer", "accountId");

-- CreateIndex
CREATE INDEX "verification_identifier_idx" ON "verification"("identifier");

-- CreateIndex
CREATE INDEX "verification_expiresAt_idx" ON "verification"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "two_factor_userId_key" ON "two_factor"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "chess_match_slug_key" ON "chess_match"("slug");

-- CreateIndex
CREATE INDEX "chess_match_published_createdAt_id_idx" ON "chess_match"("published", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "chess_match_ownerId_createdAt_idx" ON "chess_match"("ownerId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "chess_match_status_heartbeatAt_idx" ON "chess_match"("status", "heartbeatAt");

-- CreateIndex
CREATE INDEX "device_code_userId_idx" ON "device_code"("userId");

-- CreateIndex
CREATE INDEX "device_code_expiresAt_idx" ON "device_code"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "device_code_deviceCode_key" ON "device_code"("deviceCode");

-- CreateIndex
CREATE UNIQUE INDEX "device_code_userCode_key" ON "device_code"("userCode");

-- CreateIndex
CREATE INDEX "apikey_key_idx" ON "apikey"("key");

-- CreateIndex
CREATE INDEX "apikey_configId_idx" ON "apikey"("configId");

-- CreateIndex
CREATE INDEX "apikey_referenceId_idx" ON "apikey"("referenceId");

-- CreateIndex
CREATE INDEX "apikey_expiresAt_idx" ON "apikey"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "openrouter_connection_userId_key" ON "openrouter_connection"("userId");

-- CreateIndex
CREATE INDEX "chess_match_status_createdAt_idx" ON "chess_match"("status", "createdAt");

-- CreateIndex
CREATE INDEX "user_deletionState_id_idx" ON "user"("deletionState", "id");

-- CreateIndex
CREATE INDEX "chess_match_promptVersion_createdAt_id_idx" ON "chess_match"("promptVersion", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "chess_match_turnType_turnDeadline_id_idx" ON "chess_match"("turnType", "turnDeadline", "id");

-- CreateIndex
CREATE UNIQUE INDEX "chess_match_publicId_key" ON "chess_match"("publicId");

-- CreateIndex
CREATE INDEX "chess_match_published_createdAt_publicId_idx" ON "chess_match"("published", "createdAt" DESC, "publicId" DESC);

-- CreateIndex
CREATE INDEX "chess_match_hiddenAt_createdAt_id_idx" ON "chess_match"("hiddenAt", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "chess_match_runnerMachineId_runnerState_id_idx" ON "chess_match"("runnerMachineId", "runnerState", "id");

-- CreateIndex
CREATE INDEX "chess_match_source_status_createdAt_idx" ON "chess_match"("source", "status", "createdAt");

-- CreateIndex
CREATE INDEX "chess_match_source_runnerResumeDeadline_id_idx" ON "chess_match"("source", "runnerResumeDeadline", "id");

-- CreateIndex
CREATE UNIQUE INDEX "runner_machine_credentialDigest_key" ON "runner_machine"("credentialDigest");

-- CreateIndex
CREATE INDEX "runner_machine_userId_id_idx" ON "runner_machine"("userId", "id");

-- CreateIndex
CREATE INDEX "runner_machine_expiresAt_idx" ON "runner_machine"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "chess_creation_matchId_key" ON "chess_creation"("matchId");

-- CreateIndex
CREATE UNIQUE INDEX "chess_official_entry_matchId_key" ON "chess_official_entry"("matchId");

-- CreateIndex
CREATE INDEX "chess_official_entry_startedAt_id_idx" ON "chess_official_entry"("startedAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "chess_official_entry_promptVersion_rulesKey_initialPosition_idx" ON "chess_official_entry"("promptVersion", "rulesKey", "initialPositionHash", "billingCohort", "opponentType");

-- CreateIndex
CREATE INDEX "chess_official_entry_scopeKey_idx" ON "chess_official_entry"("scopeKey");

-- CreateIndex
CREATE UNIQUE INDEX "runner_claim_tokenDigest_key" ON "runner_claim"("tokenDigest");

-- CreateIndex
CREATE UNIQUE INDEX "runner_claim_machineId_key" ON "runner_claim"("machineId");

-- CreateIndex
CREATE INDEX "runner_claim_expiresAt_id_idx" ON "runner_claim"("expiresAt", "id");

-- CreateIndex
CREATE INDEX "runner_claim_userId_machineId_expiresAt_idx" ON "runner_claim"("userId", "machineId", "expiresAt");

-- CreateIndex
CREATE INDEX "runner_claim_sessionId_idx" ON "runner_claim"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "chess_replay_report_dedupKey_key" ON "chess_replay_report"("dedupKey");

-- CreateIndex
CREATE INDEX "chess_replay_report_matchId_createdAt_id_idx" ON "chess_replay_report"("matchId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "chess_replay_report_reporterId_id_idx" ON "chess_replay_report"("reporterId", "id");

-- CreateIndex
CREATE INDEX "chess_replay_report_reviewedAt_createdAt_id_idx" ON "chess_replay_report"("reviewedAt", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "chess_moderation_action_matchId_createdAt_id_idx" ON "chess_moderation_action"("matchId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "chess_moderation_action_actorId_id_idx" ON "chess_moderation_action"("actorId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "runner_command_matchId_revision_key" ON "runner_command"("matchId", "revision");

-- CreateIndex
CREATE INDEX "runner_command_matchId_ackedAt_cancelledAt_expiresAt_idx" ON "runner_command"("matchId", "ackedAt", "cancelledAt", "expiresAt");

-- CreateIndex
CREATE INDEX "runner_command_expiresAt_id_idx" ON "runner_command"("expiresAt", "id");

-- CreateIndex
CREATE INDEX "runner_event_createdAt_id_idx" ON "runner_event"("createdAt", "id");

-- CreateIndex
CREATE INDEX "runner_event_matchId_idx" ON "runner_event"("matchId");

-- AddForeignKey
ALTER TABLE "session" ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account" ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chess_match" ADD CONSTRAINT "chess_match_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_code" ADD CONSTRAINT "device_code_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "apikey" ADD CONSTRAINT "apikey_referenceId_fkey" FOREIGN KEY ("referenceId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "openrouter_connection" ADD CONSTRAINT "openrouter_connection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chess_match" ADD CONSTRAINT "chess_match_runnerMachineId_fkey" FOREIGN KEY ("runnerMachineId") REFERENCES "runner_machine"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runner_machine" ADD CONSTRAINT "runner_machine_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chess_creation" ADD CONSTRAINT "chess_creation_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "chess_match"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chess_official_entry" ADD CONSTRAINT "chess_official_entry_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "chess_match"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runner_claim" ADD CONSTRAINT "runner_claim_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runner_claim" ADD CONSTRAINT "runner_claim_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runner_claim" ADD CONSTRAINT "runner_claim_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "runner_machine"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chess_replay_report" ADD CONSTRAINT "chess_replay_report_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "chess_match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chess_replay_report" ADD CONSTRAINT "chess_replay_report_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chess_moderation_action" ADD CONSTRAINT "chess_moderation_action_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "chess_match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chess_moderation_action" ADD CONSTRAINT "chess_moderation_action_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runner_command" ADD CONSTRAINT "runner_command_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "chess_match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runner_event" ADD CONSTRAINT "runner_event_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "chess_match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- cockpit-chess:official-ledger v1
-- server-only enrollment guard binds immutable minimal fields to a hosted acceptance; no archive/free text is copied
CREATE FUNCTION chess_official_enrollment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m "chess_match"%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO m FROM "chess_match" WHERE id = NEW."matchId";
    IF NOT FOUND OR m.source <> 'hosted' OR m.status <> 'queued'
      OR m.archive->>'source' IS DISTINCT FROM 'hosted'
      OR m."promptVersion" IS NULL OR m."promptHash" IS NULL
      OR NEW."promptVersion" IS DISTINCT FROM m."promptVersion"
      OR NEW."promptHash" IS DISTINCT FROM m."promptHash"
      OR NEW."promptVersion" IS DISTINCT FROM m.archive#>>'{config,prompt,version}'
      OR NEW."promptHash" IS DISTINCT FROM m.archive#>>'{config,prompt,hash}'
      OR m.archive#>'{config,prompt,promptApplied}' IS DISTINCT FROM 'true'::jsonb
      OR NEW."rulesKey" IS DISTINCT FROM m."rulesKey"
      OR NEW.rules IS DISTINCT FROM m.archive#>'{config,rules}'
      OR NEW."initialFen" IS DISTINCT FROM m.archive#>>'{config,initialFen}'
      OR NEW."whiteModel" IS DISTINCT FROM m.archive#>>'{config,white,model}'
      OR NEW."blackModel" IS DISTINCT FROM m.archive#>>'{config,black,model}'
      OR NEW."whiteProtocol" IS DISTINCT FROM m.archive#>>'{config,white,protocol}'
      OR NEW."blackProtocol" IS DISTINCT FROM m.archive#>>'{config,black,protocol}'
      OR NEW."whiteProtocol" NOT IN ('openai-chat','openai-responses','anthropic','random')
      OR NEW."blackProtocol" NOT IN ('openai-chat','openai-responses','anthropic','random')
      OR (NEW."whiteProtocol" = 'random' AND NEW."blackProtocol" = 'random')
      OR NEW."billingCohort" NOT IN ('operator','owner-openrouter')
      OR NEW."billingCohort" IS DISTINCT FROM m."credentialSource"
      OR NEW."moveFormat" IS DISTINCT FROM m.archive#>>'{config,rules,moveFormat}'
      OR NEW."opponentType" IS DISTINCT FROM
        (CASE WHEN 'random' IN (NEW."whiteProtocol",NEW."blackProtocol") THEN 'model-v-random' ELSE 'model-v-model' END)
      OR NEW.state <> 'pending' OR NEW."settledAt" IS NOT NULL
      OR NEW.result IS NOT NULL OR NEW.cause IS NOT NULL OR NEW."finalFen" IS NOT NULL
    THEN RAISE EXCEPTION 'Invalid official acceptance'; END IF;
  ELSE
    IF (to_jsonb(NEW) - ARRAY['matchId','state','cause','settledAt','result','finalFen','whiteIllegal','blackIllegal','whiteTruncated','blackTruncated','whiteCostMicros','blackCostMicros'])
      IS DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['matchId','state','cause','settledAt','result','finalFen','whiteIllegal','blackIllegal','whiteTruncated','blackTruncated','whiteCostMicros','blackCostMicros'])
      OR (NEW."matchId" IS DISTINCT FROM OLD."matchId" AND NEW."matchId" IS NOT NULL)
      OR (OLD.state <> 'pending' AND (to_jsonb(NEW) - 'matchId') IS DISTINCT FROM (to_jsonb(OLD) - 'matchId'))
    THEN RAISE EXCEPTION 'Official commitment is immutable'; END IF;
    IF NEW.state NOT IN ('pending','scored','withdrawal','provider-error','account-error','infrastructure-error')
    THEN RAISE EXCEPTION 'Invalid official settlement'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
-- guards only the new minimal ledger, without changing authentication or existing match writes
CREATE TRIGGER chess_official_enrollment_guard BEFORE INSERT OR UPDATE ON "chess_official_entry"
  FOR EACH ROW EXECUTE FUNCTION chess_official_enrollment_guard();

-- settles once in the existing match CAS transaction; deletion keeps the ledger and only detaches its match FK
CREATE FUNCTION chess_official_settle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m "chess_match"%ROWTYPE; category text; why text; position text;
BEGIN
  IF TG_OP = 'DELETE' THEN m := OLD; ELSE m := NEW; END IF;
  IF TG_OP <> 'DELETE' AND m.status IN ('queued','running','draft') THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT FROM "chess_official_entry" WHERE "matchId" = m.id AND state = 'pending')
    THEN IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END IF;

  why := coalesce(m."terminalCause", m.ending->>'kind', 'unknown-terminal');
  IF TG_OP = 'DELETE' AND m.status IN ('queued','running','draft') THEN why := 'owner-delete'; END IF;
  IF m.status = 'completed' AND m.result IN ('1-0','0-1','1/2-1/2')
    AND m.ending->>'kind' IN ('checkmate','draw','illegal-forfeit','timeout','move-timeout','token-budget','cost-budget','resignation')
  THEN category := 'scored';
  ELSIF why IN ('owner-stop','owner-disconnect','owner-reset','owner-delete','cancelled') THEN category := 'withdrawal';
  ELSIF why = 'provider-error' THEN category := 'provider-error';
  ELSIF why IN ('account-limit','credential-revoked') THEN category := 'account-error';
  ELSE category := 'infrastructure-error';
  END IF;
  -- Only bounded server cause codes, never provider text or arbitrary archive content.
  IF why NOT IN ('checkmate','draw','illegal-forfeit','timeout','move-timeout','token-budget','cost-budget','resignation',
    'owner-stop','owner-disconnect','owner-reset','owner-delete','cancelled','provider-error','account-limit',
    'credential-revoked','interrupted','engine-error','event-limit','worker-lost','queue-lost','archive-invalid','enqueue-failed')
    THEN why := 'unknown-terminal'; END IF;

  SELECT e.value->>'fen' INTO position
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.archive->'events') = 'array' THEN m.archive->'events' ELSE '[]'::jsonb END)
      WITH ORDINALITY e(value, seq)
    WHERE e.value->>'type' = 'attempt' AND e.value->'accepted' = 'true'::jsonb
      AND length(e.value->>'fen') BETWEEN 1 AND 160
    ORDER BY e.seq DESC LIMIT 1;
  UPDATE "chess_official_entry" SET
    state = category, cause = why, "settledAt" = CURRENT_TIMESTAMP,
    result = CASE WHEN category = 'scored' THEN m.result ELSE NULL END,
    "finalFen" = coalesce(position, "initialFen"),
    "whiteIllegal" = m."whiteIllegal", "blackIllegal" = m."blackIllegal",
    "whiteTruncated" = m."whiteTruncated", "blackTruncated" = m."blackTruncated",
    "whiteCostMicros" = m."whiteCostMicros", "blackCostMicros" = m."blackCostMicros"
    WHERE "matchId" = m.id AND state = 'pending';
  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
-- terminal updates inherit status/runToken/heartbeat CAS ownership from the guarded match write
CREATE TRIGGER chess_official_terminal AFTER UPDATE OF status ON "chess_match"
  FOR EACH ROW EXECUTE FUNCTION chess_official_settle();
-- account cascade or explicit match deletion records pending withdrawal before SET NULL detaches the public entry
CREATE TRIGGER chess_official_delete BEFORE DELETE ON "chess_match"
  FOR EACH ROW EXECUTE FUNCTION chess_official_settle();
-- end cockpit-chess:official-ledger

-- All app-defined functions (two functions serving three official-ledger
-- triggers) are pinned independently of callers and pg_restore's empty path.
-- pg_temp must be explicit and last: PostgreSQL otherwise searches it first
-- for relations, even before pg_catalog. No caller-controlled schemas are used.
-- Save and restore the caller's search_path so any later DDL in the same
-- transaction (including test fixtures) does not resolve unqualified names to pg_catalog.
SELECT pg_catalog.set_config('app.prev_search_path', pg_catalog.current_setting('search_path'), true);
SELECT pg_catalog.set_config('search_path',
  pg_catalog.format('pg_catalog, %I, pg_temp', pg_catalog.current_schema()), true);
-- cockpit-chess:reviewed Pin the audited enrollment function to the trusted transaction-local path without changing its body or authority.
ALTER FUNCTION chess_official_enrollment_guard() SET search_path FROM CURRENT;
-- cockpit-chess:reviewed Pin the audited settlement function to the trusted transaction-local path without changing its body or authority.
ALTER FUNCTION chess_official_settle() SET search_path FROM CURRENT;
SELECT pg_catalog.set_config('search_path', pg_catalog.current_setting('app.prev_search_path'), true);

-- cockpit-chess:commit-marker (lets the runner prove this transaction committed; keep it last)
DO $cockpit_chess$ DECLARE history text := current_setting('cockpit_chess.history', true); BEGIN IF history <> '' THEN EXECUTE format('UPDATE %s SET "logs" = %L WHERE "id" = (SELECT "id" FROM %s WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL ORDER BY "started_at" DESC LIMIT 1)', history::oid::regclass, 'cockpit-chess:committed', history::oid::regclass); END IF; END $cockpit_chess$;
COMMIT;
