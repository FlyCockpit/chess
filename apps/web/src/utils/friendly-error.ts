/**
 * Map an unknown error (oRPC ORPCError, fetch error, thrown Error) to safe
 * user-facing copy. Never returns `error.message` — that may contain raw
 * Prisma / auth.api / third-party SDK strings. See apps/web/src/utils/friendly-error.ts.
 *
 * Mapped copy lives in the `errors` locale namespace so every locale gets it.
 * Pass an optional `fallback` for context-specific copy ("Couldn't update
 * that user. Try again."). It is used only when we have no specific code
 * mapping; known codes (CONFLICT, FORBIDDEN, …) still return their mapped
 * copy, and so does a network failure (offline / server unreachable), which
 * says what to do instead of "Something didn't work".
 */
import i18n from "../i18n";
import { networkFailureKind } from "../lib/network-failure";

export function friendly(error: unknown, fallback?: string): string {
  const e = asErrorShape(error);
  const generic = fallback ?? i18n.t("errors:generic");

  const network = networkFailureKind(error);
  if (network === "offline") return i18n.t("errors:offline");
  if (network === "unreachable") return i18n.t("errors:unreachable");

  if (!e) return generic;

  if (e.code === "TOO_MANY_REQUESTS" || e.status === 429) {
    const retryAfter = getRetryAfter(e);
    return retryAfter !== null
      ? i18n.t("errors:rateLimitedWithSeconds", { seconds: retryAfter })
      : i18n.t("errors:rateLimited");
  }

  if (e.code === "UNAUTHORIZED" || e.status === 401) {
    return i18n.t("errors:sessionEnded");
  }
  if (e.code === "FORBIDDEN" || e.status === 403) {
    return i18n.t("errors:forbidden");
  }
  if (e.code === "NOT_FOUND" || e.status === 404) {
    return i18n.t("errors:notFound");
  }
  if (e.code === "CONFLICT" || e.status === 409) {
    return i18n.t("errors:conflict");
  }
  if (e.code === "BAD_REQUEST" || e.status === 400) {
    return i18n.t("errors:badRequest");
  }
  if (isBusy(e)) {
    return i18n.t("errors:busy");
  }
  if (e.code === "INTERNAL_SERVER_ERROR" || (typeof e.status === "number" && e.status >= 500)) {
    return fallback ?? i18n.t("errors:serverError");
  }

  return generic;
}

/**
 * True if the error looks like a 429 / TOO_MANY_REQUESTS response from oRPC.
 */
export function isRateLimit(error: unknown): boolean {
  const e = asErrorShape(error);
  if (!e) return false;
  return e.status === 429 || e.code === "TOO_MANY_REQUESTS";
}

/**
 * True for Better-Auth's answer to a wrong email or password
 * (`INVALID_EMAIL_OR_PASSWORD`). Only that is the user's input; a rate limit,
 * a server or network failure, or a 401 `FAILED_TO_CREATE_SESSION` (sent after
 * Better-Auth accepted correct credentials) is not.
 */
export function isCredentialRejection(error: unknown): boolean {
  const e = asErrorShape(error);
  if (!e || isRateLimit(e)) return false;
  // The code, not the status: Better-Auth also answers 401 for a failed session.
  return e.code === "INVALID_EMAIL_OR_PASSWORD";
}

/**
 * True for Better-Auth's answer to a wrong or expired one-time code (2FA app
 * code, emailed code, backup code). A rate limit, a lockout, an expired 2FA
 * session or a server/network failure is not the code's fault.
 */
export function isCodeRejection(error: unknown): boolean {
  const e = asErrorShape(error);
  if (!e) return false;
  return (
    e.code === "INVALID_CODE" || e.code === "INVALID_BACKUP_CODE" || e.code === "OTP_HAS_EXPIRED"
  );
}

/**
 * The toast for a sign-in or 2FA request that failed for a reason other than
 * the user's input (a thrown fetch error or a Better-Auth `result.error`):
 * offline / unreachable / rate-limited copy from `friendly()`, and "Something
 * didn't work on our end" for a server failure. Better-Auth's 401
 * `FAILED_TO_CREATE_SESSION` is the server's failure too, never "Your session
 * has ended" on a page where the user is signing in.
 */
export function authRequestFailure(error: unknown): string {
  if (asErrorShape(error)?.code === "FAILED_TO_CREATE_SESSION") {
    return i18n.t("errors:serverError");
  }
  return friendly(error);
}

/**
 * A failed email/password sign-in (a thrown error or `result.error`): the
 * caller's "doesn't match" copy only for a true credential rejection,
 * otherwise `authRequestFailure`, so the same credentials can simply be sent
 * again. `EMAIL_NOT_VERIFIED` is handled by the caller before this.
 */
export function signInFailureMessage(error: unknown, invalidCredentials: string): string {
  return isCredentialRejection(error) ? invalidCredentials : authRequestFailure(error);
}

/**
 * A failed 2FA code check (sign-in challenge, forced-2FA gate, Settings →
 * Security): the caller's "That code didn't work" copy only when Better-Auth
 * rejected the code itself; a network, server or rate-limit failure says so
 * instead. Callers keep the typed code either way.
 */
export function codeFailureMessage(error: unknown, invalidCode: string): string {
  return isCodeRejection(error) ? invalidCode : authRequestFailure(error);
}

/**
 * True for an oRPC error carrying an application code — the current shape is
 * `error.code` at the top level (`isSetupLinkInvalid` in the reset-password
 * page predates the `data.code` envelope some oRPC versions document, so both
 * are accepted here). Use for protocol decisions (which card/branch to show);
 * user-facing copy still comes from `friendly()` or the caller's own strings.
 */
export function isErrorCode(error: unknown, ...codes: string[]): boolean {
  const e = asErrorShape(error);
  if (!e) return false;
  const data = e.data;
  const dataCode =
    data && typeof data === "object" && "code" in data && typeof data.code === "string"
      ? data.code
      : undefined;
  return codes.some((code) => e.code === code || dataCode === code);
}

type ErrorShape = {
  status?: number;
  code?: string;
  data?: unknown;
  cause?: unknown;
  message?: string;
};

function asErrorShape(error: unknown): ErrorShape | null {
  if (!error || typeof error !== "object") return null;
  return error as ErrorShape;
}

/**
 * The server's retryable "account busy" 503 (packages/api/src/lib/owner-busy.ts):
 * nothing was changed, and sending the same action again shortly is safe.
 */
export function isBusyError(error: unknown): boolean {
  const e = asErrorShape(error);
  return !!e && isBusy(e);
}

function isBusy(e: ErrorShape): boolean {
  const data = e.data;
  return (
    e.code === "SERVICE_UNAVAILABLE" &&
    !!data &&
    typeof data === "object" &&
    "reason" in data &&
    data.reason === "busy"
  );
}

function readRetryAfter(source: unknown): unknown {
  if (!source || typeof source !== "object") return undefined;
  const record = source as { retryAfter?: unknown; retryAfterSeconds?: unknown };
  return record.retryAfter ?? record.retryAfterSeconds;
}

function getRetryAfter(e: ErrorShape): number | null {
  const raw = readRetryAfter(e.data) ?? readRetryAfter(e.cause);
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : null;
}
