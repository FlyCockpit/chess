import prisma from "@cockpit-chess/db";
import { ADMIN_EMAILS, env, FORCE_SSO } from "@cockpit-chess/env/server";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import { adminOr404Procedure, authenticatedProcedure, protectedProcedure } from "../index";
import { requestAccountDeletion } from "../lib/account-deletion";
import { adminUserExists, hasActiveBootstrapToken } from "../lib/admin-presence";
import { createProcedureBudget } from "../lib/procedure-budget";
import {
  FORCE_2FA_SETTING_KEYS,
  invalidateForceTwoFactorSettingsCache,
} from "../lib/two-factor-policy";

// Leak-prevention boundary: only keys listed here are exposed to clients via getAll; future settings must be explicitly opted in.
const CLIENT_READABLE_SETTING_KEYS: readonly string[] = FORCE_2FA_SETTING_KEYS;
const writableSettingKeySchema = z.enum(FORCE_2FA_SETTING_KEYS);
const consumeDeletionBudget = createProcedureBudget({
  keyPrefix: "rl:account-deletion",
  points: 5,
  durationSeconds: 600,
  failClosed: true,
  overBudgetMessage: () => "Too many deletion requests. Try again later.",
  unavailableMessage: "Account deletion is temporarily unavailable. Try again shortly.",
  unavailableLog: "[settings.deleteAccount] budget unavailable",
});

export const settingsRouter = {
  deleteAccount: protectedProcedure
    .input(z.object({ confirmation: z.literal("DELETE") }).strict())
    .handler(async ({ input: _input, context }) => {
      if (context.credential)
        throw new ORPCError("FORBIDDEN", {
          message: "Use a signed-in browser to delete your account.",
        });
      await consumeDeletionBudget(context.session.user.id);
      return requestAccountDeletion(context.session.user.id, {
        kind: "self",
        sessionId: context.session.session.id,
      });
    }),
  getAll: authenticatedProcedure.handler(async () => {
    const settings = await prisma.appSetting.findMany({
      where: { key: { in: [...CLIENT_READABLE_SETTING_KEYS] } },
      // pagination:audited — bounded by the compile-time settings key list
      take: CLIENT_READABLE_SETTING_KEYS.length,
      select: { key: true, value: true },
    });
    return Object.fromEntries(settings.map((s) => [s.key, s.value]));
  }),

  /**
   * Returns admin-setup status so the client can render a prominent warning
   * banner when no administrator exists and no first-admin bootstrap path is
   * currently active (neither `ADMIN_EMAILS`, `SETUP_KEY`, nor an active
   * `[bootstrap]` boot-log token with `FORCE_SSO` off). Once any admin exists
   * the answer is false without regard to env variables — clearing them after
   * setup is the expected state. Authenticated so the banner only shows to
   * logged-in users.
   */
  adminSetupStatus: authenticatedProcedure.handler(async () => {
    const emailBootstrapActive = ADMIN_EMAILS.size > 0 && Boolean(env.SMTP_HOST && env.SMTP_FROM);
    if (!FORCE_SSO && (emailBootstrapActive || env.SETUP_KEY)) return { adminMissing: false };
    if (await adminUserExists()) return { adminMissing: false };
    if (!FORCE_SSO && (await hasActiveBootstrapToken())) return { adminMissing: false };
    return { adminMissing: true };
  }),

  /**
   * Whether SETUP_KEY is still set, so admins see a warning to remove it once
   * the first admin exists (apps/server/src/setup-routes.ts). Admin-only: to
   * anyone else it would only advertise an open bootstrap route.
   */
  setupKeyStatus: adminOr404Procedure.handler(() => ({ setupKeySet: Boolean(env.SETUP_KEY) })),

  myNotificationPreferences: authenticatedProcedure.handler(async ({ context }) => {
    const user = await prisma.user.findUnique({
      where: { id: context.session.user.id },
      select: { operationalAlerts: true },
    });
    return {
      operationalAlerts: user?.operationalAlerts ?? true,
    };
  }),

  updateMyNotificationPreferences: authenticatedProcedure
    .input(
      z.object({
        operationalAlerts: z.boolean(),
      }),
    )
    .handler(async ({ input, context }) => {
      await prisma.user.update({
        where: { id: context.session.user.id },
        data: { operationalAlerts: input.operationalAlerts },
      });
      return { success: true };
    }),

  update: adminOr404Procedure
    .input(
      z.object({
        key: writableSettingKeySchema,
        value: z.enum(["true", "false"]),
      }),
    )
    .handler(async ({ input, context }) => {
      // Strict by design: an admin must secure their own account before
      // requiring 2FA for either public users or internal/admin users.
      if (input.value === "true") {
        if (!context.session.user.twoFactorEnabled) {
          throw new ORPCError("FORBIDDEN", {
            message: "You must enable 2FA for your own account before requiring it for others",
          });
        }
      }

      await prisma.appSetting.upsert({
        where: { key: input.key },
        update: { value: input.value },
        create: { key: input.key, value: input.value },
      });
      invalidateForceTwoFactorSettingsCache();

      return { success: true };
    }),
};
