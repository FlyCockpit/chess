import prisma, { type Prisma } from "@cockpit-chess/db";
import { isAccountDeletionPending } from "./account-state.js";
import { isUserBanned } from "./ban.js";
import { lockCliCredentials } from "./device-redemption-lock.js";
import { withLockSlot } from "./lock-slots.js";
import { isAdminRole } from "./roles.js";

/** A stored operator-funded game never acquires another funding source. */
export class OperatorFundingRevokedError extends Error {
  constructor() {
    super("Operator billing requires an admin owner");
    this.name = "OperatorFundingRevokedError";
  }
}

/** Shared durable account authority; absence and storage failure both fail closed. */
export async function isOwnerActive(userId: string): Promise<boolean> {
  try {
    return await ownerActiveInTransaction(prisma, userId);
  } catch {
    return false;
  }
}

/** Caller may already hold the credential lock; never query through another client. */
export async function ownerActiveInTransaction(
  db: Pick<Prisma.TransactionClient, "user">,
  userId: string,
): Promise<boolean> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { deletionRequestedAt: true, banned: true, banExpires: true },
  });
  return !!user && !isAccountDeletionPending(user) && !isUserBanned(user);
}

/**
 * How long an admitted provider request may take to answer with response
 * headers while it holds the owner's credential lock. Well under the
 * admission transaction's 25 s statement / 30 s transaction budget, so a
 * provider that withholds headers is aborted and the lock released instead of
 * parking every same-owner action behind it. Streaming providers answer with
 * headers at once; the body is not bounded by this.
 */
export const PROVIDER_HEADER_TIMEOUT_MS = 15_000;

/**
 * How long after admission starts the lock may still be held: two seconds
 * before the 30 s transaction timeout, after which Prisma would roll back and
 * release the lock while the request kept waiting. A request admitted late
 * (after a long lock wait) gets only what is left of this, never a fresh
 * {@link PROVIDER_HEADER_TIMEOUT_MS}.
 */
const ADMISSION_HOLD_MS = 28_000;

/**
 * The provider accepted the connection but sent no response headers within
 * {@link PROVIDER_HEADER_TIMEOUT_MS}. The request was aborted. It reads as a
 * gateway timeout (`status` 504), which the runtime retries like any other
 * transient provider failure.
 */
export class ProviderHeaderTimeoutError extends Error {
  readonly status = 504;
  readonly code = "provider_header_timeout";
  constructor() {
    super("The model provider did not answer in time");
    this.name = "ProviderHeaderTimeoutError";
  }
}

/**
 * Serialize actual provider request admission with deletion. Operator-funded
 * requests also hold SHARE on the owner row, conflicting with every role UPDATE
 * until HTTP headers arrive. Keep credential -> user-row order: role mutations
 * must not acquire a second user's credential lock (reciprocal admin writes).
 * The request begins
 * while the same CLI-credential lock as the tombstone is held. Waiting for headers
 * keeps the critical section bounded by {@link PROVIDER_HEADER_TIMEOUT_MS}, and
 * always inside the transaction's lifetime ({@link ADMISSION_HOLD_MS}), so the
 * lock is never released while an admitted request still awaits headers:
 * `dispatch` must pass the supplied signal to its fetch, and the wait ends at
 * that deadline even if it does not. No new request can begin here once the
 * lock is released.
 * The caller's synchronous lease/signal checks belong INSIDE dispatch.
 */
export function dispatchForActiveOwner(
  userId: string,
  dispatch: (signal: AbortSignal) => Promise<Response>,
  funding?: "operator",
): Promise<Response> {
  return withLockSlot(() =>
    prisma.$transaction(
      async (tx) => {
        const started = performance.now();
        const deadline = started + 25_000;
        await tx.$executeRaw`SELECT set_config('statement_timeout', '25000ms', true)`;
        await lockCliCredentials(userId, tx);
        if (funding === "operator") {
          await tx.$executeRaw`SELECT id FROM "user" WHERE id = ${userId} FOR SHARE`;
          const owner = await tx.user.findUnique({ where: { id: userId }, select: { role: true } });
          if (!owner || !isAdminRole(owner.role)) throw new OperatorFundingRevokedError();
        }
        if (!(await ownerActiveInTransaction(tx, userId)) || performance.now() >= deadline)
          throw new Error("Account authority is no longer active");
        const headersBy = Math.min(
          performance.now() + PROVIDER_HEADER_TIMEOUT_MS,
          started + ADMISSION_HOLD_MS,
        );
        return withHeaderDeadline(dispatch, headersBy);
      },
      { isolationLevel: "ReadCommitted", timeout: 30_000 },
    ),
  );
}

/** Abort `dispatch` and stop waiting for it once its headers are overdue (at `headersBy`). */
async function withHeaderDeadline(
  dispatch: (signal: AbortSignal) => Promise<Response>,
  headersBy: number,
): Promise<Response> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const overdue = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        const error = new ProviderHeaderTimeoutError();
        controller.abort(error);
        reject(error);
      },
      Math.max(0, headersBy - performance.now()),
    );
  });
  try {
    // Only the headers are bounded: the timer is cleared once they arrive, so
    // the signal never aborts the body that streams after the lock is released.
    return await Promise.race([dispatch(controller.signal), overdue]);
  } finally {
    clearTimeout(timer);
  }
}
