import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { auth } from "@cockpit-chess/auth";
import {
  BOOTSTRAP_LOCK_KEY,
  BOOTSTRAP_TOKEN_IDENTIFIER,
  SETUP_TOKEN_PREFIX,
} from "@cockpit-chess/auth/user-creation-policy";
import { DEFAULT_LOCALE, isSupportedLocale, type Locale } from "@cockpit-chess/config/locales";
import prisma, { type Prisma } from "@cockpit-chess/db";
import { ADMIN_EMAILS, env } from "@cockpit-chess/env/server";

import { adminUserExists, hasActiveBootstrapToken } from "./admin-presence";

/**
 * First-admin bootstrap for `SETUP_KEY`: `bootstrapFirstAdmin` (called by
 * apps/server/src/setup-routes.ts) hands out a one-time setup link;
 * `claimFirstAdmin` (the public `setup.claimFirstAdmin` procedure, spent from
 * the web reset-password page) creates the first admin with its password.
 *
 * "Admin" means what `isAdminRole` (packages/auth/src/roles.ts) means; the SQL
 * mirrors it in `adminUserExists` (./admin-presence.ts).
 *
 * The rule the whole design rests on: no user row exists until the link is
 * spent. Issuing a link writes only a `setup-admin:<sha256(token)>`
 * verification row whose value is the address; the claim then creates the
 * admin user and its credential account in one transaction. So nothing
 * Better-Auth does (a reset, an SSO link or unlink, the admin plugin) can race
 * the bootstrap: all of those need a user row, and there is none until the
 * claim commits it together with its account. Once any admin exists the key is
 * closed for good, whatever later happens to that admin's accounts.
 *
 * The link is not a Better-Auth reset token and only its hash is stored, so no
 * Better-Auth endpoint can read or spend it. There is one live link at a time:
 * issuing a new one (for any address) replaces it.
 *
 * Concurrency. Issuing and claiming both take the bootstrap advisory lock
 * (`BOOTSTRAP_LOCK_KEY`) and re-check "no admin exists" under it, and
 * Better-Auth admin creation (`packages/auth/src/credential-setup-adapter.ts`)
 * takes the exact same lock around inserting an admin user and purging
 * `BOOTSTRAP_TOKEN_IDENTIFIER` + `setup-admin:*`. Two claims, a claim and a
 * re-issue, or an SMTP `ADMIN_EMAILS` signup and a claim therefore strictly
 * serialize: if the signup commits first, the racing claim sees the admin row
 * (and deleted token) and refuses. A non-admin sign-up racing a claim for the
 * same address is settled by the unique email: the claim rolls back and never
 * promotes that account. A claim is one transaction (token check, user,
 * account, link deletion), so a timeout or crash leaves nothing half done.
 */

export { BOOTSTRAP_TOKEN_IDENTIFIER, hasActiveBootstrapToken, SETUP_TOKEN_PREFIX };

/** How long a boot-log `[bootstrap]` token stays valid before requiring a restart. */
export const BOOTSTRAP_TOKEN_TTL_SECONDS = 30 * 60;

/** Interval between re-printing an unclaimed `[bootstrap]` token notice (5 minutes). */
export const BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS = 5 * 60_000;

/** Upper bound on presented bootstrap tokens before hashing (real token = 43 base64url chars). */
export const BOOTSTRAP_TOKEN_MAX_LENGTH = 256;

const BOOTSTRAP_TOKEN_BYTES = 32;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
// Compared against whenever no valid digest is present, so `timingSafeEqual`
// always compares two 32-byte digests along the same code path.
const PLACEHOLDER_DIGEST = createHash("sha256").update(randomBytes(BOOTSTRAP_TOKEN_BYTES)).digest();

// Monotonically increasing generation bumped on every issue/stop so an
// in-flight reminder check can never outlive the token it was started for.
let reminderGeneration = 0;
// Stored at module scope (never captured in a reminder closure) so claiming an
// admin, expiry, replacement, or shutdown clears the plaintext notice
// immediately even if a DB check is still pending.
let activeReminderNotice: string | null = null;
let activeReminderStop: (() => void) | null = null;

/** Better-Auth's id for an email/password account (`Account.providerId`). */
const CREDENTIAL_PROVIDER_ID = "credential";

/**
 * The outcome of a bootstrap call. Only `ready` hands out a link.
 *
 * - `admin_exists`: an admin exists. The bootstrap is over.
 * - `email_taken`: an account already uses the address. The bootstrap never
 *   promotes an existing account — whoever created it may hold its password,
 *   sessions, API keys or second factor.
 * - `ready`: `url` is a fresh one-time setup link for `email`; every earlier
 *   link stops working.
 */
export type AdminBootstrapResult =
  | { kind: "admin_exists" }
  | { kind: "email_taken" }
  | { kind: "ready"; url: string; expiresAt: Date };

/** The display name a bootstrap admin starts with: the address's local part. */
export function bootstrapAdminName(email: string): string {
  const local = email.split("@")[0]?.trim() ?? "";
  return (local || "Admin").slice(0, 100);
}

/** The stored identifier for a raw setup token: only its hash is kept. */
export function setupTokenIdentifier(token: string): string {
  return `${SETUP_TOKEN_PREFIX}${createHash("sha256").update(token).digest("base64url")}`;
}

/**
 * The setup link: the web app's reset-password page in setup mode. Absolute
 * against the web origin, so a split-origin deploy (`CORS_ORIGIN` set) lands on
 * the app, not the API host. The token rides in the query string, as Better-
 * Auth's own reset links put it once they redirect to that page.
 */
export function setupLinkUrl(token: string): string {
  const url = new URL(`/${DEFAULT_LOCALE}/reset-password`, env.CORS_ORIGIN ?? env.BETTER_AUTH_URL);
  url.searchParams.set("setup", "1");
  url.searchParams.set("token", token);
  return url.toString();
}

type Tx = Prisma.TransactionClient;

async function takeBootstrapLock(tx: Tx): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${BOOTSTRAP_LOCK_KEY}))`;
}

async function emailTaken(tx: Tx, email: string): Promise<boolean> {
  return (await tx.user.findUnique({ where: { email }, select: { id: true } })) !== null;
}

function deleteSetupLinks(tx: Tx) {
  return tx.verification.deleteMany({ where: { identifier: { startsWith: SETUP_TOKEN_PREFIX } } });
}

function deleteBootstrapTokens(tx: Tx) {
  return tx.verification.deleteMany({ where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER } });
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time check of a presented boot-log bootstrap token against its
 * stored SHA-256 hex digest. Both sides are 32-byte buffers, so
 * `timingSafeEqual` runs unconditionally regardless of input length or
 * whether an active token exists.
 */
export function verifyBootstrapTokenDigest(
  candidate: unknown,
  storedHex: string | null | undefined,
): boolean {
  const presented =
    typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate.length <= BOOTSTRAP_TOKEN_MAX_LENGTH
      ? candidate
      : "";
  const expected =
    typeof storedHex === "string" && SHA256_HEX_PATTERN.test(storedHex)
      ? Buffer.from(storedHex, "hex")
      : null;
  const equal = timingSafeEqual(sha256Digest(presented), expected ?? PLACEHOLDER_DIGEST);
  return equal && expected !== null && presented !== "";
}

/** Absolute URL of the browser first-admin setup page (`/$lang/setup`). */
export function bootstrapSetupUrl(locale: Locale = DEFAULT_LOCALE): string {
  return new URL(`/${locale}/setup`, env.CORS_ORIGIN ?? env.BETTER_AUTH_URL).toString();
}

export type IssueBootstrapTokenResult =
  | { kind: "admin_exists" }
  | { kind: "force_sso" }
  | { kind: "cancelled" }
  | { kind: "issued"; expiresAt: Date };

class BootstrapIssueCancelled extends Error {
  constructor() {
    super("Bootstrap token issuance cancelled");
  }
}

function formatBootstrapNotice({
  token,
  url,
  ttlSeconds,
}: {
  token: string;
  url: string;
  ttlSeconds: number;
}): string {
  const minutes = Math.max(1, Math.round(ttlSeconds / 60));
  return [
    "[bootstrap] No administrator account exists yet. One-time first-admin setup token:",
    `[bootstrap]   ${token}`,
    `[bootstrap] Open ${url} in your browser and paste this token to create the first administrator.`,
    `[bootstrap] Valid for ${minutes} minutes, single-use, closed as soon as an admin exists, and replaced on every restart.`,
  ].join("\n");
}

/**
 * Stop any scheduled reminder for the current unclaimed `[bootstrap]` token
 * and clear its in-memory notice immediately without deleting the token in
 * Postgres (so an in-flight `/setup` claim during shutdown can still finish).
 */
export function stopBootstrapNoticeReminder(): void {
  reminderGeneration += 1;
  activeReminderNotice = null;
  const stop = activeReminderStop;
  activeReminderStop = null;
  stop?.();
}

function startBootstrapNoticeReminder(opts: {
  generation: number;
  digestHex: string;
  expiresAt: Date;
  intervalMs: number;
  clock: () => Date;
  log: (message: string) => void;
  warn?: (message: string) => void;
}): void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (activeReminderStop === stop) {
      activeReminderStop = null;
      activeReminderNotice = null;
    }
  };
  const isCurrent = () =>
    !stopped && reminderGeneration === opts.generation && activeReminderNotice !== null;
  const scheduleNext = () => {
    if (!isCurrent()) {
      stop();
      return;
    }
    const remainingMs = opts.expiresAt.getTime() - opts.clock().getTime();
    if (remainingMs <= opts.intervalMs) {
      // The next reminder cadence would land at or after token expiry: never
      // print again, and clear the plaintext notice from memory immediately.
      stop();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void onTick().catch(() => {
        if (isCurrent()) {
          scheduleNext();
        } else {
          stop();
        }
      });
    }, opts.intervalMs);
    timer.unref?.();
  };
  const onTick = async () => {
    if (!isCurrent() || opts.clock().getTime() >= opts.expiresAt.getTime()) {
      stop();
      return;
    }
    try {
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
          await takeBootstrapLock(tx);
          await tx.$executeRaw`LOCK TABLE "user" IN SHARE MODE`;
          if (!isCurrent()) {
            stop();
            return;
          }
          if (opts.clock().getTime() >= opts.expiresAt.getTime()) {
            stop();
            return;
          }
          if (await adminUserExists(tx)) {
            // An admin appeared (via /setup, SETUP_KEY, SMTP signup, or out of
            // band): purge any stale bootstrap token and stop reminding forever.
            await deleteBootstrapTokens(tx);
            stop();
            return;
          }
          const current = await tx.verification.findFirst({
            where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
            orderBy: { createdAt: "desc" },
            select: { value: true, expiresAt: true },
          });
          const emitNowMs = opts.clock().getTime();
          if (
            !current ||
            current.value !== opts.digestHex ||
            emitNowMs >= opts.expiresAt.getTime() ||
            emitNowMs >= current.expiresAt.getTime()
          ) {
            // Token was claimed, replaced by another restart/replica, or expired
            // (including if expiry passed while the DB queries above were pending).
            stop();
            return;
          }
          const noticeToLog = activeReminderNotice;
          if (!isCurrent() || noticeToLog === null) {
            stop();
            return;
          }
          opts.log(noticeToLog);
        },
        { maxWait: 2_000, timeout: 5_000 },
      );
    } catch (err) {
      // Fail closed on transient DB/lock/logger errors: never crash the server
      // via unhandledRejection and never print when admin/token state is unknown.
      const errLabel = err instanceof Error ? err.name : "unknown error";
      try {
        opts.warn?.(`[bootstrap] Reminder check failed (${errLabel}); retrying on next interval.`);
      } catch {
        // Never let secondary warning output trigger an unhandled rejection.
      }
    } finally {
      if (isCurrent()) {
        scheduleNext();
      } else {
        stop();
      }
    }
  };
  activeReminderStop = stop;
  scheduleNext();
}

/**
 * Startup step: when no admin exists (and password sign-in is enabled), issue
 * a short-lived single-use `[bootstrap]` setup token, store ONLY its SHA-256
 * digest in `Verification`, print the plaintext token to stdout under the
 * `[bootstrap]` prefix, and re-print that same unclaimed-token notice every
 * 5 minutes until an admin exists or the token expires (never after).
 *
 * Replaces any earlier boot-log token (restarting the container while no admin
 * exists prints a fresh token). Under `FORCE_SSO` no token is issued because a
 * password-created admin could not sign in; prints recovery guidance instead.
 */
export async function issueBootstrapTokenIfNeeded(
  opts: {
    ttlSeconds?: number;
    now?: Date;
    /** Clock used for reminder expiry checks. Defaults to `() => new Date()`. */
    clock?: () => Date;
    forceSso?: boolean;
    setupUrl?: string;
    log?: (message: string) => void;
    /** Optional sanitized warning sink for reminder failures. */
    warn?: (message: string) => void;
    /**
     * Cadence for re-printing the same unclaimed-token notice. Defaults to
     * {@link BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS} (5 minutes); pass `0` or
     * `null` to disable periodic reminders.
     */
    reminderIntervalMs?: number | null;
  } = {},
): Promise<IssueBootstrapTokenResult> {
  stopBootstrapNoticeReminder();
  // Capture generation before the first await so a concurrent stop/shutdown
  // cannot be defeated by a newly incremented generation inside the transaction.
  const generation = reminderGeneration;

  const ttlSeconds = opts.ttlSeconds ?? BOOTSTRAP_TOKEN_TTL_SECONDS;
  const clock = opts.clock ?? (() => new Date());
  const now = opts.now ?? clock();
  const forceSso = opts.forceSso ?? false;
  const log = opts.log ?? ((message: string) => console.info(message));
  const url = opts.setupUrl ?? bootstrapSetupUrl();

  let outcome:
    | { kind: "admin_exists" }
    | { kind: "force_sso" }
    | { kind: "issued"; digestHex: string; expiresAt: Date; notice: string; generation: number };
  try {
    outcome = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
        await takeBootstrapLock(tx);
        await tx.$executeRaw`LOCK TABLE "user" IN SHARE MODE`;
        if (reminderGeneration !== generation) {
          throw new BootstrapIssueCancelled();
        }
        if (await adminUserExists(tx)) {
          await deleteBootstrapTokens(tx);
          return { kind: "admin_exists" as const };
        }
        if (reminderGeneration !== generation) {
          throw new BootstrapIssueCancelled();
        }
        if (forceSso) {
          await deleteBootstrapTokens(tx);
          if (reminderGeneration !== generation) {
            throw new BootstrapIssueCancelled();
          }
          log(
            [
              "[bootstrap] No administrator exists yet, but FORCE_SSO=true disables password sign-in.",
              "[bootstrap] Temporarily unset FORCE_SSO, restart the server to print a one-time [bootstrap] token, create the first administrator at /setup, sign in once with SSO to link the account, then turn FORCE_SSO back on.",
            ].join("\n"),
          );
          return { kind: "force_sso" as const };
        }
        const token = randomBytes(BOOTSTRAP_TOKEN_BYTES).toString("base64url");
        const digestHex = sha256Digest(token).toString("hex");
        const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
        await deleteBootstrapTokens(tx);
        await tx.verification.create({
          data: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER, value: digestHex, expiresAt },
          select: { id: true },
        });
        if (reminderGeneration !== generation) {
          throw new BootstrapIssueCancelled();
        }
        const notice = formatBootstrapNotice({ token, url, ttlSeconds });
        log(notice);
        return {
          kind: "issued" as const,
          digestHex,
          expiresAt,
          notice,
          generation,
        };
      },
      { maxWait: 2_000, timeout: 5_000 },
    );
  } catch (err) {
    if (err instanceof BootstrapIssueCancelled) {
      return { kind: "cancelled" };
    }
    throw err;
  }

  if (outcome.kind !== "issued") return outcome;

  const intervalMs =
    opts.reminderIntervalMs === undefined
      ? BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS
      : opts.reminderIntervalMs;
  if (
    typeof intervalMs === "number" &&
    Number.isFinite(intervalMs) &&
    intervalMs > 0 &&
    reminderGeneration === outcome.generation &&
    outcome.expiresAt.getTime() > clock().getTime()
  ) {
    activeReminderNotice = outcome.notice;
    startBootstrapNoticeReminder({
      generation: outcome.generation,
      digestHex: outcome.digestHex,
      expiresAt: outcome.expiresAt,
      intervalMs,
      clock,
      log,
      warn: opts.warn,
    });
  }

  return { kind: "issued", expiresAt: outcome.expiresAt };
}

export type ClaimBootstrapAdminResult =
  | { kind: "claimed"; userId: string }
  | { kind: "invalid_token" }
  | { kind: "email_not_allowed" }
  | { kind: "email_taken" }
  | { kind: "password_too_short" | "password_too_long" };

/**
 * Spend the boot-log `[bootstrap]` token from the browser `/setup` page to
 * create the first administrator (email verified) with a password.
 *
 * Security invariants:
 *   - Constant-time SHA-256 digest check runs BEFORE password hashing, admin
 *     existence checks, allowlist checks, or email-taken checks, so a caller
 *     without the 256-bit token cannot burn scrypt CPU or probe emails/state.
 *   - Re-verifies the token, expiry, and `!adminUserExists` under the shared
 *     bootstrap advisory lock (`takeBootstrapLock`), then creates `User` +
 *     credential `Account` and deletes both boot-log and `SETUP_KEY` tokens in
 *     one transaction.
 *   - When `ADMIN_EMAILS` is non-empty, restricts the first admin to listed
 *     addresses (defense-in-depth when an operator explicitly set the allowlist);
 *     when empty (e.g. one-click Dokploy deploys), any valid email is accepted.
 *   - Never promotes an existing account (`email_taken`), and does not burn the
 *     token on fixable operator errors (`email_not_allowed`, `email_taken`,
 *     password policy).
 */
export async function claimBootstrapAdmin({
  token,
  name,
  email,
  password,
  locale,
  adminEmails = ADMIN_EMAILS,
  clock = () => new Date(),
}: {
  token: string;
  name: string;
  email: string;
  password: string;
  locale?: string;
  adminEmails?: ReadonlySet<string>;
  clock?: () => Date;
}): Promise<ClaimBootstrapAdminResult> {
  const live = await prisma.verification.findFirst({
    where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    orderBy: { createdAt: "desc" },
    select: { value: true, expiresAt: true },
  });
  const tokenValid = verifyBootstrapTokenDigest(token, live?.value);
  if (!tokenValid || !live || live.expiresAt <= clock()) {
    return { kind: "invalid_token" };
  }

  const authContext = await auth.$context;
  const { minPasswordLength, maxPasswordLength } = authContext.password.config;
  if (password.length < minPasswordLength) return { kind: "password_too_short" };
  if (password.length > maxPasswordLength) return { kind: "password_too_long" };

  // Hash outside the advisory lock so scrypt never holds a DB lock.
  const passwordHash = await authContext.password.hash(password);
  const normalizedEmail = email.trim().toLowerCase();
  const trimmedName = name.trim().slice(0, 100);
  const resolvedLocale: Locale = isSupportedLocale(locale) ? locale : DEFAULT_LOCALE;

  try {
    let adminFound = false;
    const result = await prisma.$transaction(async (tx): Promise<ClaimBootstrapAdminResult> => {
      await takeBootstrapLock(tx);
      const current = await tx.verification.findFirst({
        where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
        orderBy: { createdAt: "desc" },
        select: { value: true, expiresAt: true },
      });
      const stillValid = verifyBootstrapTokenDigest(token, current?.value);
      if (!stillValid || !current || current.expiresAt <= clock()) {
        return { kind: "invalid_token" };
      }
      if (await adminUserExists(tx)) {
        adminFound = true;
        await deleteBootstrapTokens(tx);
        await deleteSetupLinks(tx);
        return { kind: "invalid_token" };
      }
      if (adminEmails.size > 0 && !adminEmails.has(normalizedEmail)) {
        return { kind: "email_not_allowed" };
      }
      if (await emailTaken(tx, normalizedEmail)) {
        return { kind: "email_taken" };
      }
      const user = await tx.user.create({
        data: {
          email: normalizedEmail,
          name: trimmedName,
          emailVerified: true,
          role: "admin",
          locale: resolvedLocale,
        },
        select: { id: true },
      });
      await tx.account.create({
        data: {
          userId: user.id,
          providerId: CREDENTIAL_PROVIDER_ID,
          accountId: user.id,
          password: passwordHash,
        },
        select: { id: true },
      });
      await deleteBootstrapTokens(tx);
      await deleteSetupLinks(tx);
      return { kind: "claimed", userId: user.id };
    });
    if (result.kind === "claimed" || adminFound) {
      stopBootstrapNoticeReminder();
    }
    return result;
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: "email_taken" };
    throw err;
  }
}

/**
 * Hand out a one-time setup link for `email`, replacing any earlier link.
 * `email` must already be normalized (trimmed, lowercased, validated) by the
 * caller. Writes no user: the admin is created when the link is spent.
 */
export async function bootstrapFirstAdmin(
  email: string,
  { ttlSeconds, now = new Date() }: { ttlSeconds: number; now?: Date },
): Promise<AdminBootstrapResult> {
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  // 32 random bytes, URL-safe: the token rides in a URL.
  const token = randomBytes(32).toString("base64url");
  const outcome = await prisma.$transaction(async (tx) => {
    await takeBootstrapLock(tx);
    if (await adminUserExists(tx)) return "admin_exists" as const;
    if (await emailTaken(tx, email)) return "email_taken" as const;
    await deleteSetupLinks(tx);
    await tx.verification.create({
      data: { identifier: setupTokenIdentifier(token), value: email, expiresAt },
      select: { id: true },
    });
    return "issued" as const;
  });
  if (outcome === "admin_exists") {
    stopBootstrapNoticeReminder();
    return { kind: outcome };
  }
  if (outcome !== "issued") return { kind: outcome };
  return { kind: "ready", url: setupLinkUrl(token), expiresAt };
}

export type ClaimFirstAdminResult =
  | { kind: "claimed"; userId: string }
  | { kind: "invalid_token" }
  | { kind: "email_taken" }
  | { kind: "password_too_short" | "password_too_long" };

/**
 * Spend a setup link: create the first admin (email verified) with its
 * password. Refused (`invalid_token`) for an unknown, expired or replaced
 * link and once any admin exists; refused (`email_taken`) when the address
 * has been taken since the link was issued — the link itself stays valid, so
 * the operator can retry with a different address (mirrors
 * `claimBootstrapAdmin`, which never burns the token on fixable errors).
 *
 * The password is checked against Better-Auth's length policy and hashed with
 * Better-Auth's own hasher, then written as the credential account Better-Auth
 * itself would create (`accountId` = user id), so sign-in, password change and
 * forgot-password all work on it as on any other account. The token is looked
 * up before hashing, so a caller without a live link cannot make the server
 * hash anything. Expiry is checked again with a fresh clock once the lock is
 * held.
 */
export async function claimFirstAdmin({
  token,
  newPassword,
  clock = () => new Date(),
}: {
  token: string;
  newPassword: string;
  clock?: () => Date;
}): Promise<ClaimFirstAdminResult> {
  const identifier = setupTokenIdentifier(token);
  const live = await prisma.verification.findFirst({
    where: { identifier, expiresAt: { gt: clock() } },
    select: { id: true },
  });
  if (!live) return { kind: "invalid_token" };

  const authContext = await auth.$context;
  const { minPasswordLength, maxPasswordLength } = authContext.password.config;
  if (newPassword.length < minPasswordLength) return { kind: "password_too_short" };
  if (newPassword.length > maxPasswordLength) return { kind: "password_too_long" };
  // Hashed before the transaction: the slow step never holds the lock.
  const passwordHash = await authContext.password.hash(newPassword);

  try {
    let adminFound = false;
    const result = await prisma.$transaction(async (tx): Promise<ClaimFirstAdminResult> => {
      await takeBootstrapLock(tx);
      const link = await tx.verification.findFirst({
        where: { identifier, expiresAt: { gt: clock() } },
        select: { value: true },
      });
      if (!link) return { kind: "invalid_token" };
      const email = link.value;
      if (await adminUserExists(tx)) {
        adminFound = true;
        await deleteBootstrapTokens(tx);
        await deleteSetupLinks(tx);
        return { kind: "invalid_token" };
      }
      if (await emailTaken(tx, email)) {
        return { kind: "email_taken" };
      }
      const user = await tx.user.create({
        data: { email, name: bootstrapAdminName(email), emailVerified: true, role: "admin" },
        select: { id: true },
      });
      await tx.account.create({
        data: {
          userId: user.id,
          providerId: CREDENTIAL_PROVIDER_ID,
          accountId: user.id,
          password: passwordHash,
        },
        select: { id: true },
      });
      await deleteBootstrapTokens(tx);
      await deleteSetupLinks(tx);
      return { kind: "claimed", userId: user.id };
    });
    if (result.kind === "claimed" || adminFound) {
      stopBootstrapNoticeReminder();
    }
    return result;
  } catch (err) {
    // A sign-up for the same address committed after the check above.
    if (isUniqueViolation(err)) return { kind: "email_taken" };
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002";
}
