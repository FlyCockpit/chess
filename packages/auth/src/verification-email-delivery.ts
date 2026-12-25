/**
 * Bounded, tracked in-process dispatcher for email-verification delivery.
 *
 * Better-Auth invokes `emailVerification.sendVerificationEmail` only for a
 * genuinely new sign-up (never for a duplicate address) and for unverified
 * addresses on `/send-verification-email`. Awaiting SMTP inside the HTTP
 * request therefore exposes a free-address timing side channel whenever SMTP
 * latency exceeds a few milliseconds.
 *
 * Moving delivery off the request path closes that SMTP timing channel without
 * persisting live signed verification links in Redis/BullMQ:
 * - `schedule()` returns synchronously and starts delivery on the next microtask,
 *   so neither locale lookup nor SMTP I/O sits on the request path.
 * - Both synchronous throws and async rejections are caught and logged with
 *   sanitized metadata only (never recipient email, verification URL/token, or
 *   raw error messages), so background failures can never trigger an
 *   `unhandledRejection` server shutdown.
 * - In-flight dispatcher tasks are capped by `maxInFlight` (bounding concurrent
 *   tasks awaiting `deliver()` settlement; if the mailer abandons a stalled
 *   attempt at `SMTP_SEND_DEADLINE_MS` with `SmtpDeadlineError`, the task slot
 *   frees while nodemailer's underlying socket finishes or hits
 *   `SMTP_SOCKET_TIMEOUT_MS`). `drain(timeoutMs)` lets graceful server shutdown
 *   wait for pending tasks after HTTP close and before disconnecting Postgres.
 */

const MAX_IN_FLIGHT_VERIFICATION_EMAILS = 64;

export interface VerificationEmailPayload {
  userId: string;
  email: string;
  url: string;
  locale?: string | null;
  /** Reset-flow only: the minted reset token, for the send-then-record ordering. */
  token?: string;
}

export interface VerificationEmailDispatcher {
  schedule(payload: VerificationEmailPayload): boolean;
  drain(timeoutMs?: number): Promise<boolean>;
  inFlightCount(): number;
}

function defaultOnError(error: unknown): void {
  const kind = error instanceof Error ? error.constructor.name : "UnknownError";
  console.error(`[auth] verification email delivery failed (${kind})`);
}

function defaultOnDrop(droppedCount: number): void {
  console.warn(
    `[auth] verification email background queue full; dropped ${droppedCount} delivery(ies)`,
  );
}

export function createVerificationEmailDispatcher(
  deliver: (payload: VerificationEmailPayload) => Promise<void>,
  options: {
    maxInFlight?: number;
    onError?: (error: unknown) => void;
    onDrop?: (droppedCount: number) => void;
  } = {},
): VerificationEmailDispatcher {
  const maxInFlight = options.maxInFlight ?? MAX_IN_FLIGHT_VERIFICATION_EMAILS;
  const onError = options.onError ?? defaultOnError;
  const onDrop = options.onDrop ?? defaultOnDrop;
  const inFlight = new Set<Promise<void>>();
  let droppedSinceLastReport = 0;
  let dropReportScheduled = false;

  function scheduleDropReport(): void {
    droppedSinceLastReport += 1;
    if (dropReportScheduled) return;
    dropReportScheduled = true;
    // Defer to a macrotask turn so stderr logging never runs before the
    // awaiting HTTP callback/response promise settles.
    const timer = setTimeout(() => {
      const count = droppedSinceLastReport;
      droppedSinceLastReport = 0;
      dropReportScheduled = false;
      if (count > 0) onDrop(count);
    }, 0);
    timer.unref?.();
  }

  return {
    schedule(payload) {
      if (inFlight.size >= maxInFlight) {
        // Never perform synchronous stderr I/O on the HTTP request path.
        scheduleDropReport();
        return false;
      }
      const task = Promise.resolve()
        .then(() => deliver(payload))
        .catch((error: unknown) => {
          onError(error);
        })
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
      return true;
    },

    async drain(timeoutMs = 5_000) {
      if (inFlight.size === 0) return true;
      const deadline = performance.now() + Math.max(0, timeoutMs);
      while (inFlight.size > 0) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settled = await Promise.race([
          Promise.allSettled([...inFlight]).then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), remaining);
          }),
        ]).finally(() => clearTimeout(timer));
        if (!settled) return false;
      }
      return true;
    },

    inFlightCount: () => inFlight.size,
  };
}
