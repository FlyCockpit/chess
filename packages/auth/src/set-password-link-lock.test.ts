import { beforeEach, describe, expect, it, vi } from "vitest";

// Never a real DB: the default client and an interactive transaction's `tx`
// are separate mocks, so a test sees which one each statement went to.
const db = vi.hoisted(() => ({
  verification: { deleteMany: vi.fn() },
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
}));
const tx = vi.hoisted(() => ({
  verification: { deleteMany: vi.fn() },
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
}));
vi.mock("@cockpit-chess/db", () => ({ default: db }));

const {
  deleteResetLinks,
  lockSetPasswordLinks,
  parseDatabaseTimestamp,
  readDatabaseNow,
  setPasswordLinkLockKey,
} = await import("./set-password-link-lock");
const prisma = (await import("@cockpit-chess/db")).default;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("lockSetPasswordLinks", () => {
  it("is a transaction-scoped advisory lock keyed by the user, on the default client", () => {
    lockSetPasswordLinks("u9");
    const [strings, key] = db.$executeRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join("?")).toBe("SELECT pg_advisory_xact_lock(hashtext(?))");
    expect(key).toBe("set-password-link:u9");
    expect(key).toBe(setPasswordLinkLockKey("u9"));
  });

  it("runs inside an interactive transaction when given its tx", () => {
    lockSetPasswordLinks("u9", tx as never);
    expect(db.$executeRaw).not.toHaveBeenCalled();
    const [strings, key] = tx.$executeRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join("?")).toBe("SELECT pg_advisory_xact_lock(hashtext(?))");
    expect(key).toBe("set-password-link:u9");
  });
});

describe("deleteResetLinks", () => {
  const where = { where: { value: "u9", identifier: { startsWith: "reset-password:" } } };

  it("deletes every reset link of the user, on the default client", () => {
    deleteResetLinks("u9");
    expect(db.verification.deleteMany).toHaveBeenCalledWith(where);
  });

  it("runs inside an interactive transaction when given its tx", () => {
    deleteResetLinks("u9", tx as never);
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
    expect(tx.verification.deleteMany).toHaveBeenCalledWith(where);
  });

  it("with a createdAt fence, deletes only links created no later than it", () => {
    const fence = new Date(Date.UTC(2024, 0, 1));
    deleteResetLinks("u9", prisma, fence);
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        value: "u9",
        identifier: { startsWith: "reset-password:" },
        createdAt: { lte: fence },
      },
    });
  });
});

describe("readDatabaseNow and parseDatabaseTimestamp", () => {
  it("reads PostgreSQL's millisecond-truncated clock_timestamp on the default client or tx", async () => {
    const stamped = new Date("2026-12-26T08:15:30.123Z");
    db.$queryRaw.mockResolvedValueOnce([{ now: stamped }]);
    await expect(readDatabaseNow()).resolves.toEqual(stamped);
    const [defaultStrings] = db.$queryRaw.mock.calls[0] as [TemplateStringsArray];
    expect(defaultStrings.join("?").replace(/\s+/g, " ").trim()).toBe(
      "SELECT date_trunc('milliseconds', clock_timestamp()) AS now",
    );

    tx.$queryRaw.mockResolvedValueOnce([{ now: stamped.toISOString() }]);
    await expect(readDatabaseNow(tx as never)).resolves.toEqual(stamped);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the database clock query returns nothing or an invalid timestamp", async () => {
    db.$queryRaw.mockResolvedValueOnce([]);
    await expect(readDatabaseNow()).rejects.toThrow(/valid timestamp/);
    expect(() => parseDatabaseTimestamp(null)).toThrow(/valid timestamp/);
    expect(() => parseDatabaseTimestamp("not-a-timestamp")).toThrow(/valid timestamp/);
    expect(() => parseDatabaseTimestamp(new Date(Number.NaN))).toThrow(/valid timestamp/);
  });
});
