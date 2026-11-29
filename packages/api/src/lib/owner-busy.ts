import { CliCredentialLockBusyError } from "@cockpit-chess/auth/device-redemption-lock";
import { ORPCError } from "@orpc/server";

/**
 * How long a user-facing owner action (create, move, publish, import,
 * moderation) waits for
 * the owner's CLI-credential lock before answering "busy". Below Prisma's 5 s
 * default transaction budget, so the refusal is prompt and clean. The lock's
 * holders are short (a provider request is aborted if its headers take longer
 * than PROVIDER_HEADER_TIMEOUT_MS, packages/auth/src/account-deletion.ts).
 */
export const OWNER_ACTION_LOCK_WAIT_MS = 3_000;

/** Seconds the client should wait before sending a busy-refused action again. */
export const BUSY_RETRY_AFTER_SECONDS = 2;

/**
 * The retryable answer for an action that could not get its turn: 503 with
 * `data.reason` "busy" and `data.retryAfterSeconds` (also sent as Retry-After
 * by {@link retryableBusyInterceptor}). Nothing was changed.
 */
export function busyError(): ORPCError<
  "SERVICE_UNAVAILABLE",
  { reason: "busy"; retryAfterSeconds: number }
> {
  return new ORPCError("SERVICE_UNAVAILABLE", {
    message: "This account is finishing another request. Try again in a few seconds.",
    data: { reason: "busy", retryAfterSeconds: BUSY_RETRY_AFTER_SECONDS },
  });
}

/**
 * Only a bounded lock wait that ran out before the transaction did anything
 * (lockCliCredentialsWithin) is "busy". Other failures, including a Prisma
 * transaction timeout whose effects are unknown, keep their own answer.
 */
function isRetryableBusy(error: unknown): boolean {
  return error instanceof CliCredentialLockBusyError;
}

function retryAfterSeconds(error: unknown): number | undefined {
  if (!(error instanceof ORPCError) || error.status !== 503) return undefined;
  const data: unknown = error.data;
  const value =
    data && typeof data === "object" && "retryAfterSeconds" in data
      ? data.retryAfterSeconds
      : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : undefined;
}

/**
 * oRPC client interceptor for every handler serving the app router: turns
 * {@link isRetryableBusy} failures into {@link busyError}, and sets Retry-After
 * (through ResponseHeadersPlugin's `resHeaders`, when present) for any 503 that
 * names a retry delay.
 */
export async function retryableBusyInterceptor(options: {
  next: () => Promise<unknown>;
  context: object;
}): Promise<unknown> {
  try {
    return await options.next();
  } catch (error) {
    const answer = isRetryableBusy(error) ? busyError() : error;
    const seconds = retryAfterSeconds(answer);
    const { context } = options;
    if (seconds !== undefined && "resHeaders" in context && context.resHeaders instanceof Headers)
      context.resHeaders.set("Retry-After", String(seconds));
    throw answer;
  }
}
