import { ADMIN_EMAILS, env, FORCE_SSO } from "@cockpit-chess/env/server";
import { ORPCError, type } from "@orpc/server";
import { z } from "zod";

import { publicProcedure } from "../index";
import {
  BOOTSTRAP_TOKEN_MAX_LENGTH,
  type ClaimBootstrapAdminResult,
  type ClaimFirstAdminResult,
  claimBootstrapAdmin,
  claimFirstAdmin,
} from "../lib/admin-bootstrap";
import { createProcedureBudget } from "../lib/procedure-budget";

/** Error code the web reset-password page treats as "this link is dead". */
const SETUP_LINK_INVALID = "SETUP_LINK_INVALID";

/** Error codes the web `/setup` page maps to inline field errors. */
const BOOTSTRAP_TOKEN_INVALID = "BOOTSTRAP_TOKEN_INVALID";
const BOOTSTRAP_EMAIL_NOT_ALLOWED = "BOOTSTRAP_EMAIL_NOT_ALLOWED";
const BOOTSTRAP_EMAIL_TAKEN = "BOOTSTRAP_EMAIL_TAKEN";

/**
 * Distinct from `SETUP_LINK_INVALID` so the web reset-password page can say
 * "that email already has an account" instead of claiming the link expired:
 * the link itself is still valid, only the address is taken.
 */
const SETUP_EMAIL_TAKEN = "SETUP_EMAIL_TAKEN";

/** `[audit]` event name for claim attempts (the issuing route logs `setup.first_admin`). */
const SETUP_CLAIM_AUDIT_EVENT = "setup.first_admin_claim";

/** `[audit]` event name for boot-log `[bootstrap]` token claim attempts. */
const BOOTSTRAP_CLAIM_AUDIT_EVENT = "setup.bootstrap_first_admin";

/**
 * Per-IP claim budget, charged before the token lookup and the password hash:
 * the hash is the expensive step, and one batched `/rpc` request can carry
 * many calls. Ten attempts per 15 minutes covers an owner fumbling the
 * password policy; fail-closed, like the issuing route's `setupLimiter`.
 */
const consumeClaimBudget = createProcedureBudget({
  keyPrefix: "rl:setup-claim",
  points: 10,
  durationSeconds: 15 * 60,
  failClosed: true,
  overBudgetMessage: (retryAfterSeconds) =>
    `Too many attempts. Try again in ${retryAfterSeconds}s.`,
  unavailableMessage: "Setup is temporarily unavailable. Please try again in a moment.",
  unavailableLog: "[setup] claim limiter unavailable, failing closed:",
});

/**
 * Per-IP budget for boot-log `[bootstrap]` token claims. Charged before token
 * lookup and password hashing so a batched `/rpc` request cannot brute-force
 * or burn scrypt CPU. Matches `setupLimiter`: 5 attempts / 15 min per IP with
 * a 15-minute block, fail-closed on Redis outage.
 */
const consumeBootstrapBudget = createProcedureBudget({
  keyPrefix: "rl:setup-bootstrap",
  points: 5,
  durationSeconds: 15 * 60,
  blockDurationSeconds: 15 * 60,
  failClosed: true,
  overBudgetMessage: (retryAfterSeconds) =>
    `Too many attempts. Try again in ${retryAfterSeconds}s.`,
  unavailableMessage: "Setup is temporarily unavailable. Please try again in a moment.",
  unavailableLog: "[setup] bootstrap limiter unavailable, failing closed:",
});

type ClaimAuditOutcome =
  | ClaimFirstAdminResult["kind"]
  | "rate_limited"
  | "invalid_request"
  | "password_signin_disabled"
  | "error";

type BootstrapAuditOutcome =
  | ClaimBootstrapAdminResult["kind"]
  | "rate_limited"
  | "invalid_request"
  | "password_signin_disabled"
  | "error";

// Validated in the handler, after the 404 gate, the budget and the audit, so
// a malformed call is a 404 while SETUP_KEY is unset and an audited attempt
// otherwise. Better-Auth's length policy is enforced in claimFirstAdmin; this
// only bounds the request.
const claimInput = z.object({
  token: z.string().min(1).max(256),
  newPassword: z.string().max(1024),
});

const bootstrapInput = z.object({
  token: z.string().trim().min(1).max(BOOTSTRAP_TOKEN_MAX_LENGTH),
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().max(1024),
  locale: z.string().max(32).optional(),
});

/** One secret-free line per attempt: never the token or the password. */
function auditClaim(outcome: ClaimAuditOutcome, ip: string, userId?: string) {
  console.info(
    `[audit] ${JSON.stringify({ event: SETUP_CLAIM_AUDIT_EVENT, outcome, ip, ...(userId ? { userId } : {}) })}`,
  );
}

/** One secret-free line per boot-token attempt: never token, email, name, or password. */
function auditBootstrap(outcome: BootstrapAuditOutcome, ip: string, userId?: string) {
  console.info(
    `[audit] ${JSON.stringify({ event: BOOTSTRAP_CLAIM_AUDIT_EVENT, outcome, ip, ...(userId ? { userId } : {}) })}`,
  );
}

export const setupRouter = {
  /**
   * Spend a SETUP_KEY setup link (printed by `pnpm deploy:generate-admin`):
   * create the first admin with its password. Public on purpose — the link's
   * token is the credential, exactly like a password-reset link — and it only
   * ever works while no admin exists (lib/admin-bootstrap.ts). Like the
   * bootstrap route, it does not exist while SETUP_KEY is unset, so removing
   * the key also kills any unspent link.
   */
  claimFirstAdmin: publicProcedure
    .input(type<z.input<typeof claimInput>>())
    .handler(async ({ input: rawInput, context }) => {
      if (!env.SETUP_KEY) throw new ORPCError("NOT_FOUND");
      const ip = context.clientIp ?? "unknown";
      try {
        await consumeClaimBudget(ip);
      } catch (err) {
        auditClaim("rate_limited", ip);
        throw err;
      }
      // Like the issuing route: under FORCE_SSO a password-only admin could
      // never sign in, so the link is refused and left unspent.
      if (FORCE_SSO) {
        auditClaim("password_signin_disabled", ip);
        throw new ORPCError("CONFLICT", {
          message: "Password sign-in is disabled (FORCE_SSO), so this setup link cannot be used.",
        });
      }
      const parsed = claimInput.safeParse(rawInput);
      if (!parsed.success) {
        auditClaim("invalid_request", ip);
        throw new ORPCError("BAD_REQUEST", { message: "Invalid input." });
      }

      let result: ClaimFirstAdminResult;
      try {
        result = await claimFirstAdmin(parsed.data);
      } catch (err) {
        auditClaim("error", ip);
        throw err;
      }
      auditClaim(result.kind, ip, result.kind === "claimed" ? result.userId : undefined);

      if (result.kind === "invalid_token") {
        throw new ORPCError(SETUP_LINK_INVALID, {
          status: 400,
          message: "This setup link has expired, was replaced, or was already used.",
        });
      }
      if (result.kind === "email_taken") {
        throw new ORPCError(SETUP_EMAIL_TAKEN, {
          status: 409,
          message: "An account with that email already exists. Choose a different email address.",
        });
      }
      if (result.kind !== "claimed") {
        throw new ORPCError("BAD_REQUEST", {
          message:
            result.kind === "password_too_short"
              ? "Password is too short."
              : "Password is too long.",
        });
      }
      return { success: true as const };
    }),

  /**
   * Spend the one-time `[bootstrap]` token printed to server stdout at boot to
   * create the first verified administrator from the browser `/setup` page
   * without SMTP or `SETUP_KEY`. Public on purpose — the 256-bit boot-log
   * token is the credential — rate-limited fail-closed per client IP, audited,
   * and closed permanently once any admin exists.
   */
  bootstrapFirstAdmin: publicProcedure
    .input(type<z.input<typeof bootstrapInput>>())
    .handler(async ({ input: rawInput, context }) => {
      const ip = context.clientIp ?? "unknown";
      try {
        await consumeBootstrapBudget(ip);
      } catch (err) {
        auditBootstrap("rate_limited", ip);
        throw err;
      }
      if (FORCE_SSO) {
        auditBootstrap("password_signin_disabled", ip);
        throw new ORPCError("CONFLICT", {
          message: "Password sign-in is disabled (FORCE_SSO), so first-admin setup cannot run.",
        });
      }
      const parsed = bootstrapInput.safeParse(rawInput);
      if (!parsed.success) {
        auditBootstrap("invalid_request", ip);
        throw new ORPCError("BAD_REQUEST", { message: "Invalid input." });
      }

      let result: ClaimBootstrapAdminResult;
      try {
        result = await claimBootstrapAdmin({
          ...parsed.data,
          adminEmails: ADMIN_EMAILS,
        });
      } catch (err) {
        auditBootstrap("error", ip);
        throw err;
      }
      auditBootstrap(result.kind, ip, result.kind === "claimed" ? result.userId : undefined);

      if (result.kind === "invalid_token") {
        throw new ORPCError(BOOTSTRAP_TOKEN_INVALID, {
          status: 400,
          message: "This setup token is invalid, expired, or has already been used.",
        });
      }
      if (result.kind === "email_not_allowed") {
        throw new ORPCError(BOOTSTRAP_EMAIL_NOT_ALLOWED, {
          status: 403,
          message: "This server restricts the first administrator to an address in ADMIN_EMAILS.",
        });
      }
      if (result.kind === "email_taken") {
        throw new ORPCError(BOOTSTRAP_EMAIL_TAKEN, {
          status: 409,
          message: "An account with that email already exists. Choose a different email address.",
        });
      }
      if (result.kind !== "claimed") {
        throw new ORPCError("BAD_REQUEST", {
          message:
            result.kind === "password_too_short"
              ? "Password is too short."
              : "Password is too long.",
        });
      }
      return { success: true as const };
    }),
};
