import type { Session } from "@cockpit-chess/auth";
import { createRouterClient, ORPCError } from "@orpc/server";
import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Context } from "../context";
import { settingsRouter } from "./settings";

const requestAccountDeletion = vi.hoisted(() => vi.fn());
const consumeBudget = vi.hoisted(() => vi.fn());
vi.mock("../lib/account-deletion", () => ({ requestAccountDeletion }));
vi.mock("../lib/procedure-budget", () => ({ createProcedureBudget: () => consumeBudget }));

// Mock @cockpit-chess/db before importing the module
vi.mock("@cockpit-chess/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  const db = mockDeep();
  db.appSetting.findMany.mockResolvedValue([]);
  return { default: db };
});

const mockEnv = vi.hoisted(() => ({
  SETUP_KEY: undefined as string | undefined,
  SMTP_HOST: undefined as string | undefined,
  SMTP_FROM: undefined as string | undefined,
  FORCE_SSO: false,
}));
vi.mock("@cockpit-chess/env/server", () => ({
  env: mockEnv,
  ADMIN_EMAILS: new Set<string>(),
  get FORCE_SSO() {
    return mockEnv.FORCE_SSO;
  },
}));

// Re-import the mocked module so we can configure return values
const { default: prisma } = await import("@cockpit-chess/db");

// Re-import the mocked ADMIN_EMAILS Set so tests can mutate it. Both settings.ts
// and this file receive the same Set instance from the vi.mock factory above.
const { ADMIN_EMAILS: mockAdminEmails } = (await import("@cockpit-chess/env/server")) as {
  ADMIN_EMAILS: Set<string>;
};

// Type-safe handle to the mocked Prisma methods
const db = prisma as unknown as {
  $queryRaw: MockInstance;
  verification: { findFirst: MockInstance };
  appSetting: {
    findMany: MockInstance;
    upsert: MockInstance;
  };
  user: {
    findUnique: MockInstance;
    update: MockInstance;
  };
};

/** Build a minimal oRPC context for testing. */
function buildContext(
  sessionOverride?: Partial<{
    user: Partial<Session["user"]>;
    session: Partial<Session["session"]>;
  }> | null,
): Context {
  if (sessionOverride === null) return { session: null };

  return {
    session: {
      user: {
        id: "test-user-id",
        email: "test@example.com",
        name: "Test User",
        emailVerified: true,
        role: "user",
        twoFactorEnabled: false,
        image: null,
        banned: false,
        banReason: null,
        banExpires: null,
        createdAt: new Date("2025-01-01"),
        updatedAt: new Date("2025-01-01"),
        ...sessionOverride?.user,
      },
      session: {
        id: "test-session-id",
        userId: sessionOverride?.user?.id ?? "test-user-id",
        token: "test-token",
        expiresAt: new Date(Date.now() + 86_400_000),
        ipAddress: "127.0.0.1",
        userAgent: "vitest",
        createdAt: new Date("2025-01-01"),
        updatedAt: new Date("2025-01-01"),
        ...sessionOverride?.session,
      },
    } as Session,
  };
}

describe("settingsRouter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdminEmails.clear();
    delete mockEnv.SETUP_KEY;
  });

  describe("getAll", () => {
    it("returns allowlisted settings as a key-value map and filters at the DB", async () => {
      db.appSetting.findMany.mockResolvedValue([
        { key: "force2faPublicUsers", value: "false" },
        { key: "force2faInternalUsers", value: "true" },
      ]);

      const ctx = buildContext(); // authenticated user
      const client = createRouterClient(settingsRouter, { context: ctx });

      const result = await client.getAll();

      expect(result).toEqual({
        force2faPublicUsers: "false",
        force2faInternalUsers: "true",
      });
      expect(db.appSetting.findMany).toHaveBeenCalledOnce();
      // Verify the allowlist is enforced at the query level so non-allowlisted
      // keys (e.g. future secrets/integration flags) never leave the DB.
      const call = db.appSetting.findMany.mock.calls[0]?.[0] as {
        where: { key: { in: string[] } };
      };
      expect(call.where.key.in).toContain("force2faPublicUsers");
      expect(call.where.key.in).toContain("force2faInternalUsers");
      expect(call.where.key.in).not.toContain("siteName");
    });

    it("remains readable when scoped 2FA is enabled and the user has not enrolled yet", async () => {
      db.appSetting.findMany.mockResolvedValue([{ key: "force2faPublicUsers", value: "true" }]);

      const ctx = buildContext({ user: { twoFactorEnabled: false } });
      const client = createRouterClient(settingsRouter, { context: ctx });

      await expect(client.getAll()).resolves.toEqual({ force2faPublicUsers: "true" });
    });

    it("returns an empty object when no settings exist", async () => {
      db.appSetting.findMany.mockResolvedValue([]);

      const ctx = buildContext();
      const client = createRouterClient(settingsRouter, { context: ctx });

      const result = await client.getAll();

      expect(result).toEqual({});
    });

    it("throws UNAUTHORIZED for unauthenticated requests", async () => {
      const ctx = buildContext(null);
      const client = createRouterClient(settingsRouter, { context: ctx });

      await expect(client.getAll()).rejects.toSatisfy((error: ORPCError) => {
        expect(error).toBeInstanceOf(ORPCError);
        expect(error.code).toBe("UNAUTHORIZED");
        return true;
      });
    });
  });

  describe("myNotificationPreferences", () => {
    it("returns the user's operational alert preference", async () => {
      db.user.findUnique.mockResolvedValue({ operationalAlerts: false });

      const client = createRouterClient(settingsRouter, { context: buildContext() });

      await expect(client.myNotificationPreferences()).resolves.toEqual({
        operationalAlerts: false,
      });
      expect(db.user.findUnique).toHaveBeenCalledWith({
        where: { id: "test-user-id" },
        select: { operationalAlerts: true },
      });
    });

    it("defaults operational alerts on when the row is unavailable", async () => {
      db.user.findUnique.mockResolvedValue(null);

      const client = createRouterClient(settingsRouter, { context: buildContext() });

      await expect(client.myNotificationPreferences()).resolves.toEqual({
        operationalAlerts: true,
      });
    });
  });

  describe("updateMyNotificationPreferences", () => {
    it("updates the user's operational alert preference", async () => {
      db.user.update.mockResolvedValue({});

      const client = createRouterClient(settingsRouter, { context: buildContext() });

      await expect(
        client.updateMyNotificationPreferences({ operationalAlerts: false }),
      ).resolves.toEqual({ success: true });
      expect(db.user.update).toHaveBeenCalledWith({
        where: { id: "test-user-id" },
        data: { operationalAlerts: false },
      });
    });
  });

  describe("adminSetupStatus", () => {
    beforeEach(() => {
      mockEnv.FORCE_SSO = false;
      mockEnv.SETUP_KEY = undefined;
      mockEnv.SMTP_HOST = undefined;
      mockEnv.SMTP_FROM = undefined;
      mockAdminEmails.clear();
      db.verification.findFirst.mockReset();
      db.verification.findFirst.mockResolvedValue(null);
    });

    it("reports adminMissing when no admin exists and no bootstrap path or active boot token is present", async () => {
      db.$queryRaw.mockResolvedValueOnce([{ exists: false }]);
      const client = createRouterClient(settingsRouter, { context: buildContext() });

      expect(await client.adminSetupStatus()).toEqual({ adminMissing: true });
    });

    it("is quiet while an unexpired [bootstrap] token is available and FORCE_SSO is off", async () => {
      db.$queryRaw.mockResolvedValueOnce([{ exists: false }]);
      db.verification.findFirst.mockResolvedValueOnce({ id: "v-boot" });
      const client = createRouterClient(settingsRouter, { context: buildContext() });

      expect(await client.adminSetupStatus()).toEqual({ adminMissing: false });
    });

    it("reports adminMissing under FORCE_SSO when no admin exists even if env or a token exists", async () => {
      mockEnv.FORCE_SSO = true;
      mockEnv.SETUP_KEY = "k".repeat(32);
      mockAdminEmails.add("admin@example.com");
      db.$queryRaw.mockResolvedValueOnce([{ exists: false }]);
      db.verification.findFirst.mockResolvedValueOnce({ id: "v-boot" });
      const client = createRouterClient(settingsRouter, { context: buildContext() });

      expect(await client.adminSetupStatus()).toEqual({ adminMissing: true });
      expect(db.verification.findFirst).not.toHaveBeenCalled();
    });

    it("is quiet once an admin exists, even with ADMIN_EMAILS and SETUP_KEY cleared", async () => {
      db.$queryRaw.mockResolvedValueOnce([{ exists: true }]);
      const client = createRouterClient(settingsRouter, { context: buildContext() });

      expect(await client.adminSetupStatus()).toEqual({ adminMissing: false });
    });

    it("is quiet without a DB read while ADMIN_EMAILS has entries and SMTP is configured", async () => {
      mockAdminEmails.add("admin@example.com");
      mockEnv.SMTP_HOST = "smtp.example.com";
      mockEnv.SMTP_FROM = "App <no-reply@example.com>";
      const client = createRouterClient(settingsRouter, { context: buildContext() });

      expect(await client.adminSetupStatus()).toEqual({ adminMissing: false });
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it("falls through to boot-token status when ADMIN_EMAILS is set without SMTP", async () => {
      mockAdminEmails.add("admin@example.com");
      const client = createRouterClient(settingsRouter, { context: buildContext() });

      // Active boot token: setup is available, no lockout warning.
      db.$queryRaw.mockResolvedValueOnce([{ exists: false }]);
      db.verification.findFirst.mockResolvedValueOnce({ id: "v-boot" });
      expect(await client.adminSetupStatus()).toEqual({ adminMissing: false });

      // Expired/absent boot token without SMTP: no setup path currently active.
      db.$queryRaw.mockResolvedValueOnce([{ exists: false }]);
      db.verification.findFirst.mockResolvedValueOnce(null);
      expect(await client.adminSetupStatus()).toEqual({ adminMissing: true });
    });

    it("is quiet without a DB read while SETUP_KEY is set", async () => {
      mockEnv.SETUP_KEY = "k".repeat(32);
      const client = createRouterClient(settingsRouter, { context: buildContext() });

      expect(await client.adminSetupStatus()).toEqual({ adminMissing: false });
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it("throws UNAUTHORIZED for unauthenticated requests", async () => {
      const ctx = buildContext(null);
      const client = createRouterClient(settingsRouter, { context: ctx });

      await expect(client.adminSetupStatus()).rejects.toSatisfy((error: ORPCError) => {
        expect(error).toBeInstanceOf(ORPCError);
        expect(error.code).toBe("UNAUTHORIZED");
        return true;
      });
    });
  });

  describe("setupKeyStatus", () => {
    it("tells an admin that SETUP_KEY is still set", async () => {
      mockEnv.SETUP_KEY = "k".repeat(32);
      const client = createRouterClient(settingsRouter, {
        context: buildContext({ user: { role: "admin", twoFactorEnabled: true } }),
      });

      expect(await client.setupKeyStatus()).toEqual({ setupKeySet: true });
    });

    it("reports false once SETUP_KEY is removed", async () => {
      const client = createRouterClient(settingsRouter, {
        context: buildContext({ user: { role: "admin", twoFactorEnabled: true } }),
      });

      expect(await client.setupKeyStatus()).toEqual({ setupKeySet: false });
    });

    it("is hidden (NOT_FOUND) from non-admins", async () => {
      mockEnv.SETUP_KEY = "k".repeat(32);
      const client = createRouterClient(settingsRouter, { context: buildContext() });

      await expect(client.setupKeyStatus()).rejects.toSatisfy(
        (error: ORPCError<string, unknown>) => {
          expect(error.code).toBe("NOT_FOUND");
          return true;
        },
      );
    });
  });

  describe("update", () => {
    it("upserts the setting and returns success", async () => {
      db.appSetting.upsert.mockResolvedValue({
        key: "force2faPublicUsers",
        value: "false",
      });

      const ctx = buildContext({ user: { role: "admin", twoFactorEnabled: true } });
      const client = createRouterClient(settingsRouter, { context: ctx });

      const result = await client.update({
        key: "force2faPublicUsers",
        value: "false",
      });

      expect(result).toEqual({ success: true });
      expect(db.appSetting.upsert).toHaveBeenCalledWith({
        where: { key: "force2faPublicUsers" },
        update: { value: "false" },
        create: { key: "force2faPublicUsers", value: "false" },
      });
    });

    // The escape hatch for an owner who does not want forced admin 2FA: the
    // internal default is on, so turning it off has to be reachable during the
    // enrollment grace window, before the gate starts rejecting them.
    it("lets an admin inside the enrollment grace window turn internal enforcement off", async () => {
      db.appSetting.upsert.mockResolvedValue({
        key: "force2faInternalUsers",
        value: "false",
      });

      const ctx = buildContext({
        user: { role: "admin", twoFactorEnabled: false, createdAt: new Date(Date.now() - 60_000) },
      });
      const client = createRouterClient(settingsRouter, { context: ctx });

      await expect(
        client.update({ key: "force2faInternalUsers", value: "false" }),
      ).resolves.toEqual({ success: true });
    });

    it("rejects unknown setting keys", async () => {
      const ctx = buildContext({ user: { role: "admin", twoFactorEnabled: true } });
      const client = createRouterClient(settingsRouter, { context: ctx });
      const update = client.update as (input: { key: string; value: string }) => Promise<unknown>;

      await expect(update({ key: "siteName", value: "Nope" })).rejects.toThrow();
      expect(db.appSetting.upsert).not.toHaveBeenCalled();
    });

    // Inside the enrollment grace window this admin still gets past
    // `adminOr404Procedure`, so the self-2FA precondition is the check that
    // actually answers — which is what this test is about.
    it("throws FORBIDDEN when enabling scoped 2FA without 2FA on own account", async () => {
      const ctx = buildContext({
        user: { role: "admin", twoFactorEnabled: false, createdAt: new Date(Date.now() - 60_000) },
      });
      const client = createRouterClient(settingsRouter, { context: ctx });

      await expect(
        client.update({ key: "force2faInternalUsers", value: "true" }),
      ).rejects.toSatisfy((error: ORPCError) => {
        expect(error).toBeInstanceOf(ORPCError);
        expect(error.code).toBe("FORBIDDEN");
        expect(error.message).toMatch(/enable 2FA/i);
        return true;
      });

      expect(db.appSetting.upsert).not.toHaveBeenCalled();
    });

    it("rejects writes to keys outside the writable enum", async () => {
      const ctx = buildContext({ user: { role: "admin", twoFactorEnabled: true } });
      const client = createRouterClient(settingsRouter, { context: ctx });
      const update = client.update as (input: { key: string; value: string }) => Promise<unknown>;

      await expect(update({ key: "siteName", value: "false" })).rejects.toThrow();
      expect(db.appSetting.upsert).not.toHaveBeenCalled();
    });

    it("throws NOT_FOUND for unauthenticated requests", async () => {
      const ctx = buildContext(null);
      const client = createRouterClient(settingsRouter, { context: ctx });

      await expect(client.update({ key: "force2faPublicUsers", value: "false" })).rejects.toSatisfy(
        (error: ORPCError) => {
          expect(error).toBeInstanceOf(ORPCError);
          expect(error.code).toBe("NOT_FOUND");
          return true;
        },
      );
    });

    it("throws NOT_FOUND for non-admin users", async () => {
      const ctx = buildContext({ user: { role: "user" } });
      const client = createRouterClient(settingsRouter, { context: ctx });

      await expect(client.update({ key: "force2faPublicUsers", value: "false" })).rejects.toSatisfy(
        (error: ORPCError) => {
          expect(error).toBeInstanceOf(ORPCError);
          expect(error.code).toBe("NOT_FOUND");
          return true;
        },
      );
    });

    it("throws NOT_FOUND when admin email is not verified", async () => {
      const ctx = buildContext({ user: { role: "admin", emailVerified: false } });
      const client = createRouterClient(settingsRouter, { context: ctx });

      await expect(client.update({ key: "force2faPublicUsers", value: "false" })).rejects.toSatisfy(
        (error: ORPCError) => {
          expect(error).toBeInstanceOf(ORPCError);
          expect(error.code).toBe("NOT_FOUND");
          return true;
        },
      );
    });
  });
  describe("deleteAccount", () => {
    beforeEach(() => {
      requestAccountDeletion.mockReset();
      consumeBudget.mockReset();
    });
    it("uses only the cookie session identity and returns pending", async () => {
      const pending = {
        status: "pending",
        phase: "pending",
        complete: false,
        requestedAt: new Date(),
      };
      requestAccountDeletion.mockResolvedValue(pending);
      const context = buildContext();
      const client = createRouterClient(settingsRouter, { context });
      await expect(client.deleteAccount({ confirmation: "DELETE" })).resolves.toEqual(pending);
      expect(requestAccountDeletion).toHaveBeenCalledWith("test-user-id", {
        kind: "self",
        sessionId: context.session?.session.id,
      });
      expect(consumeBudget).toHaveBeenCalledWith("test-user-id");
    });
    it.each(["session-token", "api-key"] as const)(
      "refuses the %s bearer surface",
      async (credential) => {
        const context = { ...buildContext(), credential };
        const client = createRouterClient(settingsRouter, { context });
        await expect(client.deleteAccount({ confirmation: "DELETE" })).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        expect(requestAccountDeletion).not.toHaveBeenCalled();
      },
    );
    it("rejects body identities and wrong confirmation", async () => {
      const client = createRouterClient(settingsRouter, { context: buildContext() });
      const invoke = client.deleteAccount as (input: unknown) => Promise<unknown>;
      await expect(invoke({ confirmation: "DELETE", userId: "other" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(invoke({ confirmation: "delete" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(requestAccountDeletion).not.toHaveBeenCalled();
    });
    it("fails closed when its dedicated budget is unavailable", async () => {
      consumeBudget.mockRejectedValue(new ORPCError("SERVICE_UNAVAILABLE"));
      const client = createRouterClient(settingsRouter, { context: buildContext() });
      await expect(client.deleteAccount({ confirmation: "DELETE" })).rejects.toMatchObject({
        code: "SERVICE_UNAVAILABLE",
      });
      expect(requestAccountDeletion).not.toHaveBeenCalled();
    });
  });
});
