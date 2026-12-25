import { createRouterClient } from "@orpc/server";
import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Context } from "../context";

// Mutable env mock — emailEnabled reads SMTP_HOST/SMTP_FROM (via the mailer's
// isEmailConfigured, mocked below against this same object) at call time, so
// flipping them between tests exercises both branches of the flag.
const envMock = {
  SMTP_HOST: undefined as string | undefined,
  SMTP_FROM: undefined as string | undefined,
  SSO_PROVIDER_NAME: "SSO",
  SSO_ENABLED: false,
  FORCE_SSO: false,
  SIGNUP_ENABLED: true,
  RATE_LIMIT_AUTH_POINTS: 30,
  RATE_LIMIT_AUTH_WINDOW_SECONDS: 60,
  RATE_LIMIT_RPC_POINTS: 100,
  RATE_LIMIT_RPC_WINDOW_SECONDS: 60,
  RATE_LIMIT_EMAIL_POINTS: 3,
  RATE_LIMIT_EMAIL_WINDOW_SECONDS: 3600,
};
const adminEmailsMock = new Set<string>();
vi.mock("@cockpit-chess/env/server", () => ({
  env: envMock,
  get SSO_ENABLED() {
    return envMock.SSO_ENABLED;
  },
  get FORCE_SSO() {
    return envMock.FORCE_SSO;
  },
  get SIGNUP_ENABLED() {
    return envMock.SIGNUP_ENABLED;
  },
  ADMIN_EMAILS: adminEmailsMock,
}));

// Chess reads provider availability from the shared env module. Stub it so
// importing the router graph never validates deployment configuration.
vi.mock("@cockpit-chess/env/shared", () => ({
  env: { OPENROUTER_API_KEY: "test-key" },
}));

// Mock @cockpit-chess/db so importing the full appRouter graph never touches Postgres.
vi.mock("@cockpit-chess/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

// @cockpit-chess/queue opens IORedis sockets at import time — mock every producer the
// import graph touches or the suite hangs in CI (no Redis). See
// scripts/test-io-guard.ts
vi.mock("@cockpit-chess/queue", () => {
  const fakeQueue = { add: vi.fn() };
  return {
    chessRunQueue: fakeQueue,
    chessReconcileQueue: fakeQueue,
    reapExpiredAuthTokensQueue: fakeQueue,
    checkBackupFreshnessQueue: fakeQueue,
    notifyDataDeletionsQueue: fakeQueue,
    ensureRunnableJob: vi.fn(),
    QUEUE_NAMES: {
      chessRun: "chess-run",
      chessReconcile: "chess-reconcile",
      reapExpiredAuthTokens: "reap-expired-auth-tokens",
      checkBackupFreshness: "check-backup-freshness",
      notifyDataDeletions: "notify-data-deletions",
    },
    redisConnection: {},
  };
});
vi.mock("@cockpit-chess/queue/chess-job-registry", () => ({
  publishRegisteredChessJob: vi.fn(),
}));

// @cockpit-chess/auth builds the Better-Auth instance (prismaAdapter, plugins) at
// import time — stub it so the graph loads without that machinery.
vi.mock("@cockpit-chess/auth", () => ({
  auth: { api: {} },
}));

// @cockpit-chess/mailer would open SMTP — stub the surface the import graph uses.
// isEmailConfigured mirrors the real implementation against the env mock.
vi.mock("@cockpit-chess/mailer", () => ({
  sendEmail: vi.fn(),
  renderInviteUser: vi.fn(() => ({ subject: "", html: "" })),
  verifyTransport: vi.fn(async () => false),
  isEmailConfigured: () => Boolean(envMock.SMTP_HOST && envMock.SMTP_FROM),
}));

const { appRouter } = await import("./index");
const { resetAdminPresenceCache } = await import("../lib/admin-presence");
const { default: prisma } = await import("@cockpit-chess/db");
const db = prisma as unknown as {
  $queryRaw: MockInstance;
  verification: { findFirst: MockInstance };
};

const publicContext: Context = { session: null, clientIp: "127.0.0.1" };

describe("health", () => {
  it("exposes only the cheap check — no RPC readiness probe on the datastore", () => {
    // A DB-touching `ready` procedure was removed as an anonymous
    // datastore-drain vector bounded only by the generic /rpc limiter;
    // readiness is the HTTP /ready route with its own readyLimiter bucket.
    expect(Object.keys(appRouter.health)).toEqual(["check"]);
  });

  it("answers check without a session", async () => {
    const client = createRouterClient(appRouter, { context: publicContext });

    await expect(client.health.check()).resolves.toBe("OK");
  });
});

describe("appConfig", () => {
  beforeEach(() => {
    envMock.SMTP_HOST = undefined;
    envMock.SMTP_FROM = undefined;
    envMock.SSO_ENABLED = false;
    envMock.FORCE_SSO = false;
    envMock.SIGNUP_ENABLED = true;
    envMock.SSO_PROVIDER_NAME = "SSO";
    adminEmailsMock.clear();
    db.$queryRaw.mockReset();
    db.$queryRaw.mockResolvedValue([{ exists: true }]);
    db.verification.findFirst.mockReset();
    db.verification.findFirst.mockResolvedValue(null);
    resetAdminPresenceCache();
  });

  it("reports emailEnabled=false when SMTP_HOST is unset", async () => {
    const client = createRouterClient(appRouter, { context: publicContext });
    const config = await client.appConfig();

    expect(config.emailEnabled).toBe(false);
  });

  it("reports emailEnabled=true when SMTP_HOST and SMTP_FROM are configured", async () => {
    envMock.SMTP_HOST = "smtp.example.com";
    envMock.SMTP_FROM = "App <no-reply@example.com>";
    const client = createRouterClient(appRouter, { context: publicContext });
    const config = await client.appConfig();

    expect(config.emailEnabled).toBe(true);
  });

  it("reports emailEnabled=false when SMTP_HOST is set without SMTP_FROM", async () => {
    envMock.SMTP_HOST = "smtp.example.com";
    const client = createRouterClient(appRouter, { context: publicContext });
    const config = await client.appConfig();

    expect(config.emailEnabled).toBe(false);
  });

  it("surfaces the SSO and signup flags alongside emailEnabled", async () => {
    envMock.SSO_ENABLED = true;
    envMock.FORCE_SSO = true;
    envMock.SIGNUP_ENABLED = false;
    envMock.SSO_PROVIDER_NAME = "Okta";
    envMock.SMTP_HOST = "smtp.example.com";
    envMock.SMTP_FROM = "App <no-reply@example.com>";

    const client = createRouterClient(appRouter, { context: publicContext });
    const config = await client.appConfig();

    expect(config).toEqual({
      ssoEnabled: true,
      forceSso: true,
      ssoProviderName: "Okta",
      signupEnabled: false,
      adminBootstrapSignupEnabled: false,
      bootstrapSetupState: null,
      bootstrapRequiresAdminEmail: false,
      emailEnabled: true,
    });
  });

  it("offers the admin bootstrap while sign-up is closed, SMTP is configured, and no admin exists yet", async () => {
    envMock.SIGNUP_ENABLED = false;
    envMock.SMTP_HOST = "smtp.example.com";
    envMock.SMTP_FROM = "App <no-reply@example.com>";
    adminEmailsMock.add("admin@example.com");
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.findFirst.mockResolvedValue({ id: "v1" });

    const client = createRouterClient(appRouter, { context: publicContext });
    const config = await client.appConfig();

    expect(config.adminBootstrapSignupEnabled).toBe(true);
    expect(config.bootstrapSetupState).toBe("available");
    expect(config.bootstrapRequiresAdminEmail).toBe(true);
  });

  it("keeps adminBootstrapSignupEnabled off when SMTP is not configured even if ADMIN_EMAILS is set", async () => {
    envMock.SIGNUP_ENABLED = false;
    adminEmailsMock.add("admin@example.com");
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.findFirst.mockResolvedValue({ id: "v1" });

    const client = createRouterClient(appRouter, { context: publicContext });
    const config = await client.appConfig();

    expect(config.emailEnabled).toBe(false);
    expect(config.adminBootstrapSignupEnabled).toBe(false);
    expect(config.bootstrapSetupState).toBe("available");
    expect(config.bootstrapRequiresAdminEmail).toBe(true);
  });

  it("reports bootstrapSetupState=expired when no admin exists and no active token row is present", async () => {
    envMock.SIGNUP_ENABLED = false;
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.findFirst.mockResolvedValue(null);

    const client = createRouterClient(appRouter, { context: publicContext });
    const config = await client.appConfig();

    expect(config.bootstrapSetupState).toBe("expired");
    expect(config.bootstrapRequiresAdminEmail).toBe(false);
  });

  it("turns the bootstrap off once an admin exists, and reuses that answer without checking tokens", async () => {
    envMock.SIGNUP_ENABLED = false;
    adminEmailsMock.add("admin@example.com");
    db.$queryRaw.mockResolvedValue([{ exists: true }]);

    const client = createRouterClient(appRouter, { context: publicContext });
    const first = await client.appConfig();
    const second = await client.appConfig();
    expect(first.adminBootstrapSignupEnabled).toBe(false);
    expect(first.bootstrapSetupState).toBeNull();
    expect(first.bootstrapRequiresAdminEmail).toBe(false);
    expect(second.adminBootstrapSignupEnabled).toBe(false);
    expect(second.bootstrapSetupState).toBeNull();
    // A public procedure every sign-in page asks: "an admin exists" is cached.
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.verification.findFirst).not.toHaveBeenCalled();
  });

  it("never caches 'no admin yet', so bootstrap flips to closed on the next call", async () => {
    envMock.SIGNUP_ENABLED = false;
    envMock.SMTP_HOST = "smtp.example.com";
    envMock.SMTP_FROM = "App <no-reply@example.com>";
    adminEmailsMock.add("admin@example.com");
    db.$queryRaw.mockResolvedValueOnce([{ exists: false }]);
    db.$queryRaw.mockResolvedValueOnce([{ exists: true }]);
    db.verification.findFirst.mockResolvedValue({ id: "v1" });

    const client = createRouterClient(appRouter, { context: publicContext });
    const before = await client.appConfig();
    expect(before.adminBootstrapSignupEnabled).toBe(true);
    expect(before.bootstrapSetupState).toBe("available");
    const after = await client.appConfig();
    expect(after.adminBootstrapSignupEnabled).toBe(false);
    expect(after.bootstrapSetupState).toBeNull();
  });

  it("does not query Postgres when FORCE_SSO rules password bootstrap out", async () => {
    envMock.FORCE_SSO = true;
    envMock.SIGNUP_ENABLED = false;
    adminEmailsMock.add("admin@example.com");
    const client = createRouterClient(appRouter, { context: publicContext });
    const config = await client.appConfig();
    expect(config.adminBootstrapSignupEnabled).toBe(false);
    expect(config.bootstrapSetupState).toBeNull();
    expect(config.bootstrapRequiresAdminEmail).toBe(false);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.verification.findFirst).not.toHaveBeenCalled();
  });
});

describe("privateData", () => {
  // The raw Better-Auth session user row carries operational bookkeeping this
  // RPC must never hand to the browser (ban/deletion fields, alert state, …).
  // The pick-list in `routers/index.ts` selects exactly the fields the web
  // client renders; these fixtures carry an EXTRA field so the narrowing
  // assertion would fail if the handler ever returned the raw row again.
  const sessionUser = {
    id: "u1",
    name: "Ada",
    email: "ada@example.test",
    emailVerified: true,
    image: null,
    twoFactorEnabled: true,
    locale: "en-US",
    role: "user",
    // fields the pick-list must NOT disclose:
    banned: null,
    banExpires: null,
    banReason: null,
    deletionState: "none",
    deletionCursor: null,
    deletionAttempts: 0,
    operationalAlerts: false,
  };
  const protectedContext = {
    session: { user: sessionUser, session: { id: "s1", userId: "u1" } },
    clientIp: "127.0.0.1",
  } as unknown as Context;

  it("discloses only the picked user fields to a signed-in client", async () => {
    const client = createRouterClient(appRouter, { context: protectedContext });
    const data = await client.privateData();

    expect(data.message).toBe("This is private");
    expect(data.user).toEqual({
      id: "u1",
      name: "Ada",
      email: "ada@example.test",
      emailVerified: true,
      image: null,
      twoFactorEnabled: true,
      locale: "en-US",
      role: "user",
    });
  });

  it("stays a protected procedure: a sessionless context is rejected before any data is built", async () => {
    const client = createRouterClient(appRouter, { context: publicContext });
    // The 2FA/authenticated chain runs before the handler, so an anonymous
    // caller never reaches the pick-list — the guard is the disclosure control.
    await expect(client.privateData()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});
