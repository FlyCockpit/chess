import { createHash } from "node:crypto";
import type { MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cockpit-chess/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});
vi.mock("@cockpit-chess/env/server", () => ({
  env: { BETTER_AUTH_URL: "https://app.example.com" },
  ADMIN_EMAILS: new Set<string>(),
}));
const hashPassword = vi.hoisted(() => vi.fn(async (password: string) => `hashed:${password}`));
vi.mock("@cockpit-chess/auth", () => ({
  auth: {
    $context: Promise.resolve({
      password: {
        hash: hashPassword,
        config: { minPasswordLength: 12, maxPasswordLength: 128 },
      },
    }),
  },
}));

const { default: prisma } = await import("@cockpit-chess/db");
const {
  BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS,
  BOOTSTRAP_TOKEN_IDENTIFIER,
  bootstrapAdminName,
  bootstrapFirstAdmin,
  bootstrapSetupUrl,
  claimBootstrapAdmin,
  claimFirstAdmin,
  hasActiveBootstrapToken,
  issueBootstrapTokenIfNeeded,
  setupTokenIdentifier,
  stopBootstrapNoticeReminder,
  verifyBootstrapTokenDigest,
} = await import("./admin-bootstrap");

const db = prisma as unknown as {
  $transaction: MockInstance;
  $executeRaw: MockInstance;
  $queryRaw: MockInstance;
  user: { findUnique: MockInstance; create: MockInstance };
  account: { create: MockInstance };
  verification: { findFirst: MockInstance; deleteMany: MockInstance; create: MockInstance };
};

/** The SQL text of a tagged-template raw call. */
function sqlOf(call: unknown[] | undefined): string {
  const strings = call?.[0] as TemplateStringsArray | undefined;
  return strings ? strings.join("?") : "";
}

/** The order calls happened in, by mock. */
function order(...mocks: MockInstance[]): number[] {
  return mocks.map((mock) => mock.mock.invocationCallOrder[0] ?? -1);
}

const adminExists = (flag: boolean) => db.$queryRaw.mockResolvedValueOnce([{ exists: flag }]);

const NOW = new Date("2026-11-23T12:00:00Z");
const TTL = 3600;
const run = (email = "owner@example.com") =>
  bootstrapFirstAdmin(email, { ttlSeconds: TTL, now: NOW });

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (operation: (tx: unknown) => unknown) => operation(db));
  db.$executeRaw.mockResolvedValue(1);
  db.$queryRaw.mockReset();
  db.user.findUnique.mockResolvedValue(null);
  db.user.create.mockResolvedValue({ id: "new-admin" });
  db.account.create.mockResolvedValue({ id: "acc" });
  db.verification.findFirst.mockResolvedValue(null);
  db.verification.deleteMany.mockResolvedValue({ count: 0 });
  db.verification.create.mockResolvedValue({ id: "v1" });
});

afterEach(() => {
  stopBootstrapNoticeReminder();
  vi.useRealTimers();
});

describe("bootstrapFirstAdmin", () => {
  it("writes no user, only the hash of a one-hour setup token naming the address", async () => {
    adminExists(false);

    const result = await run();

    expect(result.kind).toBe("ready");
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.account.create).not.toHaveBeenCalled();
    if (result.kind !== "ready") throw new Error("expected ready");
    const link = new URL(result.url);
    expect(`${link.origin}${link.pathname}`).toBe("https://app.example.com/en-US/reset-password");
    expect(link.searchParams.get("setup")).toBe("1");
    const token = link.searchParams.get("token") ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const written = db.verification.create.mock.calls[0]?.[0].data;
    // Only the hash is stored, under a prefix no Better-Auth endpoint reads.
    expect(written).toEqual({
      identifier: `setup-admin:${createHash("sha256").update(token).digest("base64url")}`,
      value: "owner@example.com",
      expiresAt: new Date(NOW.getTime() + TTL * 1000),
    });
    expect(written.identifier).not.toContain(token);
    expect(result.expiresAt).toEqual(written.expiresAt);
  });

  it("replaces every earlier link: one live link at a time", async () => {
    adminExists(false);
    await run();
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: { startsWith: "setup-admin:" } },
    });
    const [deleted, created] = order(db.verification.deleteMany, db.verification.create);
    expect(deleted).toBeLessThan(created ?? 0);
  });

  it("takes the bootstrap advisory lock before checking for an admin", async () => {
    adminExists(false);
    await run();
    expect(sqlOf(db.$executeRaw.mock.calls[0])).toContain("pg_advisory_xact_lock");
    const [locked, checked] = order(db.$executeRaw, db.$queryRaw);
    expect(locked).toBeLessThan(checked ?? 0);
  });

  it("is closed for good once any admin exists, whatever its accounts", async () => {
    adminExists(true);
    expect(await run()).toEqual({ kind: "admin_exists" });
    expect(db.verification.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });

  it("never issues a link for an address an account already uses", async () => {
    adminExists(false);
    db.user.findUnique.mockResolvedValueOnce({ id: "someone" });
    expect(await run()).toEqual({ kind: "email_taken" });
    expect(db.user.findUnique).toHaveBeenCalledWith({
      where: { email: "owner@example.com" },
      select: { id: true },
    });
    expect(db.verification.create).not.toHaveBeenCalled();
  });

  it("matches the admin token the way isAdminRole does", async () => {
    adminExists(false);
    await run();
    const sql = sqlOf(db.$queryRaw.mock.calls[0]);
    expect(sql).toContain("string_to_array(u.role, ',')");
    expect(sql).toContain("~* '^\\s*admin\\s*$'");
  });
});

describe("claimFirstAdmin", () => {
  const PASSWORD = "a-long-new-password";
  const EMAIL = "owner@example.com";
  const identifier = setupTokenIdentifier("tok");
  const claim = (newPassword = PASSWORD, clock = () => NOW) =>
    claimFirstAdmin({ token: "tok", newPassword, clock });
  /** The pre-lock lookup, then the re-read under the lock. */
  const links = (first: unknown, second: unknown) => {
    db.verification.findFirst.mockResolvedValueOnce(first);
    db.verification.findFirst.mockResolvedValueOnce(second);
  };

  it("refuses an unknown or expired link before hashing or locking anything", async () => {
    db.verification.findFirst.mockResolvedValueOnce(null);

    expect((await claim()).kind).toBe("invalid_token");
    expect(db.verification.findFirst).toHaveBeenCalledWith({
      where: { identifier, expiresAt: { gt: NOW } },
      select: { id: true },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("enforces Better-Auth's password length policy before the transaction", async () => {
    db.verification.findFirst.mockResolvedValue({ id: "v1" });

    expect(await claim("short")).toEqual({ kind: "password_too_short" });
    expect((await claim("x".repeat(129))).kind).toBe("password_too_long");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("creates the verified admin and its password atomically, then spends every link", async () => {
    links({ id: "v1" }, { value: EMAIL });
    adminExists(false);

    expect(await claim()).toEqual({ kind: "claimed", userId: "new-admin" });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(sqlOf(db.$executeRaw.mock.calls[0])).toContain("pg_advisory_xact_lock");
    // Lock → re-read the link → admin check → create, in that order.
    const [locked, checked, created] = order(db.$executeRaw, db.$queryRaw, db.user.create);
    const reread = db.verification.findFirst.mock.invocationCallOrder[1];
    expect(locked).toBeLessThan(reread ?? 0);
    expect(reread).toBeLessThan(checked ?? 0);
    expect(checked).toBeLessThan(created ?? 0);
    expect(db.verification.findFirst.mock.calls[1]?.[0]).toEqual({
      where: { identifier, expiresAt: { gt: NOW } },
      select: { value: true },
    });
    expect(db.user.create).toHaveBeenCalledWith({
      data: { email: EMAIL, name: "owner", emailVerified: true, role: "admin" },
      select: { id: true },
    });
    expect(db.account.create).toHaveBeenCalledWith({
      data: {
        userId: "new-admin",
        providerId: "credential",
        accountId: "new-admin",
        password: `hashed:${PASSWORD}`,
      },
      select: { id: true },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: { startsWith: "setup-admin:" } },
    });
  });

  it("re-checks expiry with a fresh clock once the lock is held", async () => {
    links({ id: "v1" }, null);
    const later = new Date(NOW.getTime() + 60_000);
    const times = [NOW, later];
    const clock = () => times.shift() ?? later;

    expect((await claim(PASSWORD, clock)).kind).toBe("invalid_token");
    expect(db.verification.findFirst.mock.calls[1]?.[0].where.expiresAt).toEqual({ gt: later });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it("refuses if the link was replaced before the lock was granted", async () => {
    links({ id: "v1" }, null);
    expect((await claim()).kind).toBe("invalid_token");
    expect(db.user.create).not.toHaveBeenCalled();
  });

  // An unspent link must die once another admin exists (ADMIN_EMAILS, say).
  it("refuses once any admin exists, checked under the lock, and purges stale tokens", async () => {
    links({ id: "v1" }, { value: EMAIL });
    adminExists(true);
    expect((await claim()).kind).toBe("invalid_token");
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.account.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: { startsWith: "setup-admin:" } },
    });
  });

  it("never promotes an account that took the address after the link was issued", async () => {
    links({ id: "v1" }, { value: EMAIL });
    adminExists(false);
    db.user.findUnique.mockResolvedValueOnce({ id: "signed-up" });
    expect((await claim()).kind).toBe("email_taken");
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.user.findUnique).toHaveBeenCalledWith({
      where: { email: EMAIL },
      select: { id: true },
    });
  });

  // Fixable operator error: the link is NOT burned, so the operator can fix
  // the address conflict (or free it) and retry the same link. Mirrors
  // claimBootstrapAdmin's email_taken behavior.
  it("returns email_taken without burning the link when the address is gone", async () => {
    links({ id: "v1" }, { value: EMAIL });
    adminExists(false);
    db.user.findUnique.mockResolvedValueOnce({ id: "signed-up" });

    expect(await claim()).toEqual({ kind: "email_taken" });

    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.account.create).not.toHaveBeenCalled();
    // The setup link stays spendable: no purge on a fixable error.
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });

  it("treats a sign-up that wins the unique email mid-claim as email_taken", async () => {
    links({ id: "v1" }, { value: EMAIL });
    adminExists(false);
    db.user.create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    expect((await claim()).kind).toBe("email_taken");
    expect(db.account.create).not.toHaveBeenCalled();
  });

  it("rethrows any other failure (the transaction rolls back)", async () => {
    links({ id: "v1" }, { value: EMAIL });
    adminExists(false);
    db.account.create.mockRejectedValueOnce(new Error("db down"));
    await expect(claim()).rejects.toThrow("db down");
  });
});

describe("bootstrapAdminName", () => {
  it("uses the local part, bounded", () => {
    expect(bootstrapAdminName("jane.doe@example.com")).toBe("jane.doe");
    expect(bootstrapAdminName(`${"x".repeat(150)}@example.com`)).toHaveLength(100);
  });
});

describe("verifyBootstrapTokenDigest", () => {
  it("matches only the exact token against its 64-char sha256 hex digest", () => {
    const token = "a".repeat(43);
    const digest = createHash("sha256").update(token, "utf8").digest("hex");
    expect(verifyBootstrapTokenDigest(token, digest)).toBe(true);
    expect(verifyBootstrapTokenDigest(`${token}x`, digest)).toBe(false);
    expect(verifyBootstrapTokenDigest("", digest)).toBe(false);
    expect(verifyBootstrapTokenDigest("x".repeat(300), digest)).toBe(false);
    expect(verifyBootstrapTokenDigest(null, digest)).toBe(false);
    expect(verifyBootstrapTokenDigest(token, null)).toBe(false);
    expect(verifyBootstrapTokenDigest(token, "not-hex")).toBe(false);
  });
});

describe("issueBootstrapTokenIfNeeded", () => {
  it("stores only the sha256 hex digest and prints the token once under [bootstrap]", async () => {
    adminExists(false);
    const logged: string[] = [];

    const result = await issueBootstrapTokenIfNeeded({
      ttlSeconds: 1800,
      now: NOW,
      log: (line) => logged.push(line),
    });

    expect(result).toEqual({ kind: "issued", expiresAt: new Date(NOW.getTime() + 1800 * 1000) });
    expect(logged).toHaveLength(1);
    const lines = logged[0]!.split("\n");
    for (const line of lines) expect(line.startsWith("[bootstrap]")).toBe(true);
    const token = /\[bootstrap\] {3}(\S+)/.exec(logged[0]!)?.[1];
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(logged[0]).toContain(bootstrapSetupUrl());

    const [locked, checked, deleted, created] = order(
      db.$executeRaw,
      db.$queryRaw,
      db.verification.deleteMany,
      db.verification.create,
    );
    expect(locked).toBeLessThan(checked ?? 0);
    expect(checked).toBeLessThan(deleted ?? 0);
    expect(deleted).toBeLessThan(created ?? 0);

    const written = db.verification.create.mock.calls[0]?.[0].data;
    expect(written).toEqual({
      identifier: BOOTSTRAP_TOKEN_IDENTIFIER,
      value: createHash("sha256").update(token!, "utf8").digest("hex"),
      expiresAt: new Date(NOW.getTime() + 1800 * 1000),
    });
    expect(written.value).not.toContain(token!);
  });

  it("issues nothing and purges any stale token when an admin already exists", async () => {
    adminExists(true);
    const logged: string[] = [];

    const result = await issueBootstrapTokenIfNeeded({ log: (line) => logged.push(line) });

    expect(result).toEqual({ kind: "admin_exists" });
    expect(logged).toEqual([]);
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
    expect(db.verification.create).not.toHaveBeenCalled();
  });

  it("issues no token under FORCE_SSO and prints recovery guidance instead", async () => {
    adminExists(false);
    const logged: string[] = [];

    const result = await issueBootstrapTokenIfNeeded({
      forceSso: true,
      log: (line) => logged.push(line),
    });

    expect(result).toEqual({ kind: "force_sso" });
    expect(db.verification.create).not.toHaveBeenCalled();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("FORCE_SSO=true");
    for (const line of logged[0]!.split("\n")) expect(line.startsWith("[bootstrap]")).toBe(true);
  });
});

describe("hasActiveBootstrapToken", () => {
  it("checks for an unexpired singleton bootstrap token row", async () => {
    db.verification.findFirst.mockResolvedValueOnce({ id: "v1" });
    expect(await hasActiveBootstrapToken(NOW)).toBe(true);
    expect(db.verification.findFirst).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER, expiresAt: { gt: NOW } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });

    db.verification.findFirst.mockResolvedValueOnce(null);
    expect(await hasActiveBootstrapToken(NOW)).toBe(false);
  });
});

describe("claimBootstrapAdmin", () => {
  const TOKEN = "t".repeat(43);
  const DIGEST = createHash("sha256").update(TOKEN, "utf8").digest("hex");
  const FUTURE = new Date(NOW.getTime() + 60_000);
  const PAST = new Date(NOW.getTime() - 1000);
  const PASSWORD = "a-long-new-password";
  const base = {
    token: TOKEN,
    name: "Ada Lovelace",
    email: "Ada@Example.com",
    password: PASSWORD,
    locale: "es-MX",
    clock: () => NOW,
  };

  it("refuses wrong, missing, or expired tokens before password hashing, admin checks, or locking", async () => {
    db.verification.findFirst.mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });
    expect(await claimBootstrapAdmin({ ...base, token: "wrong-token" })).toEqual({
      kind: "invalid_token",
    });
    expect(hashPassword).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();

    db.verification.findFirst.mockResolvedValueOnce({ value: DIGEST, expiresAt: PAST });
    expect(await claimBootstrapAdmin(base)).toEqual({ kind: "invalid_token" });
    expect(hashPassword).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();

    db.verification.findFirst.mockResolvedValueOnce(null);
    expect(await claimBootstrapAdmin(base)).toEqual({ kind: "invalid_token" });
    expect(hashPassword).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("enforces Better-Auth password length policy before hashing or locking", async () => {
    db.verification.findFirst.mockResolvedValue({ value: DIGEST, expiresAt: FUTURE });
    expect(await claimBootstrapAdmin({ ...base, password: "short" })).toEqual({
      kind: "password_too_short",
    });
    expect(await claimBootstrapAdmin({ ...base, password: "x".repeat(129) })).toEqual({
      kind: "password_too_long",
    });
    expect(hashPassword).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("creates the verified admin atomically under the bootstrap lock and deletes all setup tokens", async () => {
    db.verification.findFirst
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE })
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });
    adminExists(false);

    expect(await claimBootstrapAdmin(base)).toEqual({ kind: "claimed", userId: "new-admin" });

    const [locked, checked, created] = order(db.$executeRaw, db.$queryRaw, db.user.create);
    expect(locked).toBeLessThan(checked ?? 0);
    expect(checked).toBeLessThan(created ?? 0);
    expect(db.user.create).toHaveBeenCalledWith({
      data: {
        email: "ada@example.com",
        name: "Ada Lovelace",
        emailVerified: true,
        role: "admin",
        locale: "es-MX",
      },
      select: { id: true },
    });
    expect(db.account.create).toHaveBeenCalledWith({
      data: {
        userId: "new-admin",
        providerId: "credential",
        accountId: "new-admin",
        password: `hashed:${PASSWORD}`,
      },
      select: { id: true },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: { startsWith: "setup-admin:" } },
    });
  });

  it("falls back to en-US for unsupported locales", async () => {
    db.verification.findFirst
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE })
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });
    adminExists(false);

    expect(await claimBootstrapAdmin({ ...base, locale: "fr-FR" })).toEqual({
      kind: "claimed",
      userId: "new-admin",
    });
    expect(db.user.create.mock.calls[0]?.[0].data.locale).toBe("en-US");
  });

  it("closes permanently and purges tokens once any admin exists", async () => {
    db.verification.findFirst
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE })
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });
    adminExists(true);

    expect(await claimBootstrapAdmin(base)).toEqual({ kind: "invalid_token" });
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
  });

  it("enforces ADMIN_EMAILS when non-empty without burning the token on mismatch", async () => {
    db.verification.findFirst
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE })
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });
    adminExists(false);

    expect(
      await claimBootstrapAdmin({ ...base, adminEmails: new Set(["owner@example.com"]) }),
    ).toEqual({ kind: "email_not_allowed" });
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses email_taken without promoting an existing user or burning the token", async () => {
    db.verification.findFirst
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE })
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });
    adminExists(false);
    db.user.findUnique.mockResolvedValueOnce({ id: "existing" });

    expect(await claimBootstrapAdmin(base)).toEqual({ kind: "email_taken" });
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });

  it("treats a concurrent unique-email race (P2002) as email_taken", async () => {
    db.verification.findFirst
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE })
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });
    adminExists(false);
    db.user.create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));

    expect(await claimBootstrapAdmin(base)).toEqual({ kind: "email_taken" });
    expect(db.account.create).not.toHaveBeenCalled();
  });

  it("refuses without creating credentials or consuming the replacement token when rotated mid-claim", async () => {
    const replacementDigest = createHash("sha256").update("r".repeat(43), "utf8").digest("hex");
    db.verification.findFirst
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE })
      .mockResolvedValueOnce({ value: replacementDigest, expiresAt: FUTURE });

    expect(await claimBootstrapAdmin(base)).toEqual({ kind: "invalid_token" });
    expect(hashPassword).toHaveBeenCalledTimes(1);
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.account.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses without creating credentials or deleting the token when it expires mid-claim", async () => {
    const times = [NOW, new Date(FUTURE.getTime() + 1_000)];
    db.verification.findFirst
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE })
      .mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });

    expect(await claimBootstrapAdmin({ ...base, clock: () => times.shift() ?? FUTURE })).toEqual({
      kind: "invalid_token",
    });
    expect(hashPassword).toHaveBeenCalledTimes(1);
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.account.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });
});

describe("unclaimed bootstrap notice reminder", () => {
  it("re-prints the exact same notice every 5 minutes without rotating the token and stops at expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => storedToken);
    const log = vi.fn();

    const issued = await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log });
    expect(issued.kind).toBe("issued");
    expect(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS).toBe(5 * 60_000);
    expect(log).toHaveBeenCalledTimes(1);
    const initialNotice = String(log.mock.calls[0]?.[0]);
    const initialToken = /\[bootstrap\] {3}(\S+)/.exec(initialNotice)?.[1];
    expect(initialToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const initialDigest = storedToken!.value;

    // 4m59.999s: not yet time for the first reminder.
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS - 1);
    expect(log).toHaveBeenCalledTimes(1);

    // 5m, 10m, 15m, 20m, 25m: exact same notice re-printed each time, same DB digest.
    for (let expectedCalls = 2; expectedCalls <= 6; expectedCalls++) {
      await vi.advanceTimersByTimeAsync(
        expectedCalls === 2 ? 1 : BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS,
      );
      expect(log).toHaveBeenCalledTimes(expectedCalls);
      expect(log.mock.calls[expectedCalls - 1]?.[0]).toBe(initialNotice);
      expect(db.verification.create).toHaveBeenCalledTimes(1);
      expect(storedToken!.value).toBe(initialDigest);
      expect(verifyBootstrapTokenDigest(initialToken, storedToken!.value)).toBe(true);
    }

    // At 30m (expiry) and beyond: never prints again and stops querying DB.
    const txCallsBeforeExpiry = db.$transaction.mock.calls.length;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(6);
    expect(db.$transaction.mock.calls.length).toBe(txCallsBeforeExpiry);
  });

  it("stops immediately once claimed via claimBootstrapAdmin and never prints again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    let hasAdmin = false;
    db.$queryRaw.mockImplementation(async () => [{ exists: hasAdmin }]);
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => storedToken);
    db.user.create.mockImplementation(async () => {
      hasAdmin = true;
      return { id: "new-admin" };
    });
    db.verification.deleteMany.mockImplementation(async () => {
      storedToken = null;
      return { count: 1 };
    });
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log });
    const token = /\[bootstrap\] {3}(\S+)/.exec(String(log.mock.calls[0]?.[0]))?.[1] ?? "";
    expect(log).toHaveBeenCalledTimes(1);

    const claim = await claimBootstrapAdmin({
      token,
      name: "Ada",
      email: "ada@example.com",
      password: "a-long-new-password",
    });
    expect(claim).toEqual({ kind: "claimed", userId: "new-admin" });

    const txCallsAfterClaim = db.$transaction.mock.calls.length;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 5);
    expect(log).toHaveBeenCalledTimes(1);
    expect(db.$transaction.mock.calls.length).toBe(txCallsAfterClaim);
  });

  it("stops, purges stale bootstrap tokens, and never prints once an admin exists in DB", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    let hasAdmin = false;
    db.$queryRaw.mockImplementation(async () => [{ exists: hasAdmin }]);
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => storedToken);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log });
    expect(log).toHaveBeenCalledTimes(1);
    db.verification.deleteMany.mockClear();

    // Admin created out-of-band (or via SMTP ADMIN_EMAILS signup on another worker).
    hasAdmin = true;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(1);
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });

    const txCallsAfterStop = db.$transaction.mock.calls.length;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 4);
    expect(log).toHaveBeenCalledTimes(1);
    expect(db.$transaction.mock.calls.length).toBe(txCallsAfterStop);
  });

  it("stops and never prints if the DB token was deleted, replaced, or expired in DB", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => storedToken);

    // Case 1: replaced by another replica's token digest.
    const logReplaced = vi.fn();
    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log: logReplaced });
    storedToken = { value: "0".repeat(64), expiresAt: new Date(NOW.getTime() + 30 * 60_000) };
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(logReplaced).toHaveBeenCalledTimes(1);

    // Case 2: deleted from DB.
    const logDeleted = vi.fn();
    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log: logDeleted });
    storedToken = null;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(logDeleted).toHaveBeenCalledTimes(1);

    // Case 3: DB row expiresAt shortened to the past.
    const logExpiredDb = vi.fn();
    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log: logExpiredDb });
    storedToken = { value: storedToken!.value, expiresAt: new Date(NOW.getTime() + 1000) };
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(logExpiredDb).toHaveBeenCalledTimes(1);
  });

  it("never prints if stopBootstrapNoticeReminder runs while a reminder DB check is in flight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    let releaseCheck: (() => void) | undefined;
    let queryCount = 0;
    db.$queryRaw.mockImplementation(async () => {
      queryCount += 1;
      if (queryCount === 1) return [{ exists: false }];
      await new Promise<void>((resolve) => {
        releaseCheck = resolve;
      });
      return [{ exists: false }];
    });
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => storedToken);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log });
    expect(log).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(releaseCheck).toBeDefined();

    stopBootstrapNoticeReminder();
    releaseCheck?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(log).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("serializes startup and reminder ticks under lock_timeout, advisory lock, and SHARE lock on user", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const events: string[] = [];
    let storedToken: { value: string; expiresAt: Date } | null = null;
    db.$executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      events.push(`exec:${strings.join("?")}`);
      return 1;
    });
    db.$queryRaw.mockImplementation(async () => {
      events.push("query:adminExists");
      return [{ exists: false }];
    });
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        events.push("create:token");
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => {
      events.push("findFirst:token");
      return storedToken;
    });
    const log = vi.fn(() => {
      events.push("log:notice");
    });

    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log });
    expect(events).toEqual([
      "exec:SET LOCAL lock_timeout = '2s'",
      "exec:SELECT pg_advisory_xact_lock(hashtext(?))",
      'exec:LOCK TABLE "user" IN SHARE MODE',
      "query:adminExists",
      "create:token",
      "log:notice",
    ]);
    expect(db.$transaction.mock.calls[0]?.[1]).toEqual({ maxWait: 2_000, timeout: 5_000 });

    events.length = 0;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(events).toEqual([
      "exec:SET LOCAL lock_timeout = '2s'",
      "exec:SELECT pg_advisory_xact_lock(hashtext(?))",
      'exec:LOCK TABLE "user" IN SHARE MODE',
      "query:adminExists",
      "findFirst:token",
      "log:notice",
    ]);
    expect(db.$transaction.mock.calls[1]?.[1]).toEqual({ maxWait: 2_000, timeout: 5_000 });
  });

  it("fails closed on transient DB errors, warns with sanitized name only, and retries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    let queryCall = 0;
    db.$queryRaw.mockImplementation(async () => {
      queryCall += 1;
      if (queryCall === 2) throw new TypeError("postgres://secret:pass@db/app");
      return [{ exists: false }];
    });
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => storedToken);
    const log = vi.fn();
    const warn = vi.fn();

    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log, warn });
    expect(log).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("TypeError");
    expect(warn.mock.calls[0]?.[0]).not.toContain("secret:pass");

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1]?.[0]).toBe(log.mock.calls[0]?.[0]);
  });

  it("handles throwing log and warn callbacks on reminder ticks without unhandledRejection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let storedToken: { value: string; expiresAt: Date } | null = null;
      db.$queryRaw.mockResolvedValue([{ exists: false }]);
      db.verification.create.mockImplementation(
        async ({ data }: { data: { value: string; expiresAt: Date } }) => {
          storedToken = { value: data.value, expiresAt: data.expiresAt };
          return { id: "v1" };
        },
      );
      db.verification.findFirst.mockImplementation(async () => storedToken);
      let logCalls = 0;
      const log = vi.fn((_message: string) => {
        logCalls += 1;
        if (logCalls === 2) throw new RangeError("stdout broken");
      });
      const warn = vi.fn((_message: string) => {
        throw new Error("stderr broken");
      });

      await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log, warn });
      expect(log).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
      expect(log).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[0]).toContain("RangeError");
      expect(warn.mock.calls[0]?.[0]).not.toContain("stdout broken");
      expect(unhandled).toEqual([]);

      await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
      expect(log).toHaveBeenCalledTimes(3);
      expect(log.mock.calls[2]?.[0]).toBe(log.mock.calls[0]?.[0]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("stops reminders on shutdown without deleting the DB token, and replaces prior reminders on re-issue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => storedToken);

    const logFirst = vi.fn();
    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log: logFirst });
    const logSecond = vi.fn();
    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log: logSecond });

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(logFirst).toHaveBeenCalledTimes(1);
    expect(logSecond).toHaveBeenCalledTimes(2);
    expect(logSecond.mock.calls[1]?.[0]).toBe(logSecond.mock.calls[0]?.[0]);

    db.verification.deleteMany.mockClear();
    stopBootstrapNoticeReminder();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(logSecond).toHaveBeenCalledTimes(2);
  });

  it("starts no reminder when disabled, under FORCE_SSO, or when TTL <= reminder interval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    db.$queryRaw.mockResolvedValue([{ exists: false }]);

    const disabledLog = vi.fn();
    await issueBootstrapTokenIfNeeded({
      ttlSeconds: 30 * 60,
      log: disabledLog,
      reminderIntervalMs: 0,
    });
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(disabledLog).toHaveBeenCalledTimes(1);

    const shortTtlLog = vi.fn();
    await issueBootstrapTokenIfNeeded({ ttlSeconds: 5 * 60, log: shortTtlLog });
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(shortTtlLog).toHaveBeenCalledTimes(1);

    const ssoLog = vi.fn();
    await issueBootstrapTokenIfNeeded({ forceSso: true, log: ssoLog });
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(ssoLog).toHaveBeenCalledTimes(1);
  });

  it("cancels issuance and never prints or starts reminders if stopBootstrapNoticeReminder runs mid-issuance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let releaseCreate: (() => void) | undefined;
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.create.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      return { id: "v1" };
    });
    const log = vi.fn();

    const pending = issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log });
    await vi.waitFor(() => expect(releaseCreate).toBeDefined());

    // Shutdown (or a concurrent claim/re-issue) calls stop while issuance awaits DB.
    stopBootstrapNoticeReminder();
    releaseCreate?.();

    expect(await pending).toEqual({ kind: "cancelled" });
    expect(log).not.toHaveBeenCalled();

    const txCallsAfterCancel = db.$transaction.mock.calls.length;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).not.toHaveBeenCalled();
    expect(db.$transaction.mock.calls.length).toBe(txCallsAfterCancel);
  });

  it("never starts reminders if stopBootstrapNoticeReminder runs while issuance transaction is committing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    let releaseCommit: (() => void) | undefined;
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementation(async () => storedToken);
    db.$transaction.mockImplementationOnce(async (operation: (tx: unknown) => Promise<unknown>) => {
      const result = await operation(db);
      await new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      return result;
    });
    const log = vi.fn();

    const pending = issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, log });
    await vi.waitFor(() => expect(releaseCommit).toBeDefined());
    expect(log).toHaveBeenCalledTimes(1);

    stopBootstrapNoticeReminder();
    releaseCommit?.();
    expect((await pending).kind).toBe("issued");

    const txCallsAfterStop = db.$transaction.mock.calls.length;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(db.$transaction.mock.calls.length).toBe(txCallsAfterStop);
  });

  it("re-samples the clock after awaited DB queries and skips printing if expiry passed mid-query", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    let currentTime = NOW;
    const clock = () => currentTime;
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementationOnce(async () => {
      // Token expires while the DB verification lookup is pending.
      currentTime = new Date(NOW.getTime() + 10 * 60_000);
      return storedToken;
    });
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({ ttlSeconds: 10 * 60, clock, log });
    expect(log).toHaveBeenCalledTimes(1);

    // Advance to +5m (still before 10m expiry when tick starts).
    currentTime = new Date(NOW.getTime() + BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);

    expect(log).toHaveBeenCalledTimes(1);
    const txCallsAfterExpiry = db.$transaction.mock.calls.length;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(db.$transaction.mock.calls.length).toBe(txCallsAfterExpiry);
  });

  it("re-samples the clock after awaited DB queries and stops if shortened DB expiresAt passes mid-query", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let storedToken: { value: string; expiresAt: Date } | null = null;
    let currentTime = NOW;
    const clock = () => currentTime;
    db.$queryRaw.mockResolvedValue([{ exists: false }]);
    db.verification.create.mockImplementation(
      async ({ data }: { data: { value: string; expiresAt: Date } }) => {
        storedToken = { value: data.value, expiresAt: data.expiresAt };
        return { id: "v1" };
      },
    );
    db.verification.findFirst.mockImplementationOnce(async () => {
      // Shortened DB expiry (5m + 500ms) passes while the lookup is pending.
      currentTime = new Date(NOW.getTime() + BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS + 500);
      return {
        value: storedToken!.value,
        expiresAt: new Date(NOW.getTime() + BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS + 250),
      };
    });
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({ ttlSeconds: 30 * 60, clock, log });
    expect(log).toHaveBeenCalledTimes(1);

    currentTime = new Date(NOW.getTime() + BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);

    expect(log).toHaveBeenCalledTimes(1);
    const txCallsAfterExpiry = db.$transaction.mock.calls.length;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(db.$transaction.mock.calls.length).toBe(txCallsAfterExpiry);
  });
});
