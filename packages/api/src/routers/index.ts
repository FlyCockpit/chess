import {
  ADMIN_EMAILS,
  env,
  FORCE_SSO,
  SIGNUP_ENABLED,
  SSO_ENABLED,
} from "@cockpit-chess/env/server";
import { isEmailConfigured } from "@cockpit-chess/mailer";
import type { RouterClient } from "@orpc/server";

import { protectedProcedure, publicProcedure } from "../index";
import { hasActiveBootstrapToken } from "../lib/admin-bootstrap";
import { adminExistsForAppConfig } from "../lib/admin-presence";
import { authRouter } from "./auth";
import { chessRouter } from "./chess";
import { chessModerationRouter } from "./chess-moderation";
import { cliAccessRouter } from "./cli-access";
import { openrouterRouter } from "./openrouter";
import { queueRouter } from "./queue";
import { settingsRouter } from "./settings";
import { setupRouter } from "./setup";
import { usersRouter } from "./users";

export const appRouter = {
  health: {
    // No RPC readiness probe: a DB-touching `ready` procedure would be an
    // anonymous datastore-drain vector bounded only by the generic /rpc
    // limiter. Readiness is the HTTP /ready route, which has its own
    // readyLimiter bucket (apps/server/src/rate-limit.ts).
    check: publicProcedure.handler(() => {
      return "OK";
    }),
  },
  appConfig: publicProcedure.handler(async () => {
    // Only check admin presence when password setup is possible; once an admin
    // exists, `adminExistsForAppConfig` caches `true` for 60 s so established
    // servers run zero extra token checks per page view.
    const adminExists = FORCE_SSO ? null : await adminExistsForAppConfig();
    const bootstrapSetupState: "available" | "expired" | null =
      FORCE_SSO || adminExists !== false
        ? null
        : (await hasActiveBootstrapToken())
          ? "available"
          : "expired";
    const emailEnabled = isEmailConfigured();
    return {
      ssoEnabled: SSO_ENABLED,
      forceSso: FORCE_SSO,
      ssoProviderName: env.SSO_PROVIDER_NAME,
      signupEnabled: SIGNUP_ENABLED,
      // Sign-up is closed, `ADMIN_EMAILS` names the operator, SMTP is wired up
      // so the verification email can be delivered, and no admin exists yet:
      // sign-in and `/signup` offer the email-verified admin bootstrap. Once an
      // admin exists (or without SMTP, where the boot-log `[bootstrap]` flow at
      // `/setup` handles first-admin creation instead) this turns false so an
      // established server never greets visitors with a set-up step. Revealing
      // "no admin yet" is acceptable: such a server is not usable by anyone
      // else either. The DB read is skipped under FORCE_SSO, and a "yes" is
      // cached (lib/admin-presence.ts).
      adminBootstrapSignupEnabled:
        !FORCE_SSO &&
        !SIGNUP_ENABLED &&
        ADMIN_EMAILS.size > 0 &&
        emailEnabled &&
        adminExists === false,
      // One-time `[bootstrap]` boot-log token setup state (/$lang/setup).
      // Non-null only while no admin exists and FORCE_SSO is off:
      //   - "available": an unexpired boot-log token can create the first admin
      //   - "expired": no active token (restart the server to print a fresh one)
      //   - null: an admin exists (or FORCE_SSO is on)
      bootstrapSetupState,
      // Only surfaced while bootstrap setup is open, so an established server
      // never reveals whether ADMIN_EMAILS is configured.
      bootstrapRequiresAdminEmail: bootstrapSetupState !== null && ADMIN_EMAILS.size > 0,
      // Gates the login challenge's "email me a code" affordance. The delivery
      // unreliability of Better-Auth's send-otp endpoint (it swallows SMTP
      // failures) is handled separately by the `auth.verifyEmailTransport`
      // preflight; this flag only reflects whether email is configured at all.
      emailEnabled,
    };
  }),
  privateData: protectedProcedure.handler(({ context }) => {
    // Explicit pick-list, not `context.session?.user`: the raw session user is
    // Better-Auth's full row (banned/banExpires, deletionState/cursor/attempts,
    // operationalAlerts, ...) and this procedure is the only RPC that would
    // hand it to every signed-in client. Narrow to the fields the web client
    // actually renders/uses.
    const user = context.session?.user;
    return {
      message: "This is private",
      ...(user
        ? {
            user: {
              id: user.id,
              email: user.email,
              name: user.name,
              emailVerified: user.emailVerified,
              role: user.role,
              twoFactorEnabled: user.twoFactorEnabled,
              locale: user.locale,
              image: user.image,
            },
          }
        : {}),
    };
  }),
  auth: authRouter,
  settings: settingsRouter,
  // First-admin setup link (SETUP_KEY) — lib/admin-bootstrap.ts.
  setup: setupRouter,
  queue: queueRouter,
  chess: chessRouter,
  chessModeration: chessModerationRouter,
  // The caller's own OpenRouter key (Settings → OpenRouter); connecting is the OAuth
  // flow in apps/server/src/openrouter-routes.ts.
  openrouter: openrouterRouter,
  users: usersRouter,
  // Web-side companion-CLI access (install command, API keys). The CLI's own
  // API is `cliRouter`, served on /api/cli/rpc — packages/api/src/routers/cli.ts.
  cliAccess: cliAccessRouter,
};
export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;
