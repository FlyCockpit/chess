import { beforeEach, describe, expect, it, vi } from "vitest";

// Never a real DB: the default client and an interactive transaction's `tx`
// are separate mocks, so a test sees which one each statement went to.
const db = vi.hoisted(() => ({
  verification: { deleteMany: vi.fn(), findMany: vi.fn() },
  $executeRaw: vi.fn(),
}));
const tx = vi.hoisted(() => ({
  verification: { deleteMany: vi.fn(), findMany: vi.fn() },
  $executeRaw: vi.fn(),
}));
vi.mock("@cockpit-chess/db", () => ({ default: db }));

const { deleteResetLinks, lockSetPasswordLinks, setPasswordLinkLockKey, snapshotResetLinkIds } =
  await import("./set-password-link-lock");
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

  it("with a reset-link id snapshot, deletes only those exact pre-existing links", () => {
    deleteResetLinks("u9", prisma, ["v1", "v2"]);
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        value: "u9",
        identifier: { startsWith: "reset-password:" },
        id: { in: ["v1", "v2"] },
      },
    });
  });
});

describe("snapshotResetLinkIds", () => {
  it("takes the set-password-link lock before reading the user's existing reset-link ids", async () => {
    tx.$executeRaw.mockResolvedValueOnce(1);
    tx.verification.findMany.mockResolvedValueOnce([{ id: "v1" }, { id: "v2" }]);
    const ids = await snapshotResetLinkIds("u9", tx as never);
    expect(ids).toEqual(["v1", "v2"]);
    const [strings, key] = tx.$executeRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join("?")).toBe("SELECT pg_advisory_xact_lock(hashtext(?))");
    expect(key).toBe("set-password-link:u9");
    expect(tx.verification.findMany).toHaveBeenCalledWith({
      where: { value: "u9", identifier: { startsWith: "reset-password:" } },
      select: { id: true },
    });
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.verification.findMany.mock.invocationCallOrder[0]!,
    );
  });
});
