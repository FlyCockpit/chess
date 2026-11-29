import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
}));
vi.mock("@cockpit-chess/db", () => ({ default: db }));
vi.mock("@cockpit-chess/env/shared", () => ({ env: { DATABASE_POOL_MAX: 3 } }));
const {
  dispatchForActiveOwner,
  isOwnerActive,
  PROVIDER_HEADER_TIMEOUT_MS,
  ProviderHeaderTimeoutError,
} = await import("./account-deletion");
const { isAccountDeletionPending } = await import("./account-state");

beforeEach(() => {
  vi.resetAllMocks();
  db.user.findUnique.mockResolvedValue({ deletionRequestedAt: null, banned: false });
  db.$executeRaw.mockResolvedValue(0);
  db.$transaction.mockImplementation(async (run: (tx: typeof db) => Promise<unknown>) => run(db));
});

describe("durable owner authority", () => {
  it("permits an active account, including an expired temporary ban", async () => {
    expect(await isOwnerActive("u1")).toBe(true);
    db.user.findUnique.mockResolvedValue({
      deletionRequestedAt: null,
      banned: true,
      banExpires: new Date(Date.now() - 1),
    });
    expect(await isOwnerActive("u1")).toBe(true);
  });

  it.each([
    null,
    { deletionRequestedAt: new Date(), banned: false },
    { deletionRequestedAt: null, banned: true, banExpires: null },
    { deletionRequestedAt: "invalid", banned: false },
  ])("fails closed for missing, pending or banned owners", async (user) => {
    db.user.findUnique.mockResolvedValue(user);
    expect(await isOwnerActive("u1")).toBe(false);
  });

  it("fails closed on unavailable storage without exposing the driver error", async () => {
    db.user.findUnique.mockRejectedValue(new Error("private-driver-message"));
    expect(await isOwnerActive("u1")).toBe(false);
  });

  it("treats any non-null projected marker as pending", () => {
    expect(isAccountDeletionPending({ deletionRequestedAt: null })).toBe(false);
    expect(isAccountDeletionPending({ deletionRequestedAt: new Date() })).toBe(true);
    expect(isAccountDeletionPending({ deletionRequestedAt: "bad" })).toBe(true);
  });
});

describe("actual provider dispatch fence", () => {
  it("locks the live billing row before authorizing operator funding", async () => {
    const order: string[] = [];
    db.$executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      order.push(
        sql.includes("FOR SHARE")
          ? "billing-row"
          : sql.includes("pg_advisory")
            ? "credential"
            : "timeout",
      );
      return 0;
    });
    db.user.findUnique.mockImplementation(async () => {
      order.push("authority");
      return { role: "user, Admin", deletionRequestedAt: null, banned: false };
    });
    await dispatchForActiveOwner(
      "u1",
      async () => {
        order.push("request");
        return new Response();
      },
      "operator",
    );
    expect(order).toEqual([
      "timeout",
      "credential",
      "billing-row",
      "authority",
      "authority",
      "request",
    ]);
  });

  it.each([null, { role: null }, { role: "user" }, { role: "superadmin" }])(
    "refuses operator HTTP dispatch without current admin authority",
    async (user) => {
      db.user.findUnique.mockResolvedValue(user);
      const send = vi.fn(async () => new Response());
      await expect(dispatchForActiveOwner("u1", send, "operator")).rejects.toThrow(
        "Operator billing requires an admin owner",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    { role: "admin", deletionRequestedAt: new Date() },
    { role: "admin", banned: true, banExpires: null },
  ])("does not let operator authority bypass deletion or ban", async (user) => {
    db.user.findUnique.mockResolvedValue(user);
    const send = vi.fn(async () => new Response());
    await expect(dispatchForActiveOwner("u1", send, "operator")).rejects.toThrow(
      "no longer active",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps ordinary active-owner requests independent of admin role", async () => {
    db.user.findUnique.mockResolvedValue({
      role: "user",
      deletionRequestedAt: null,
      banned: false,
    });
    const send = vi.fn(async () => new Response());
    await dispatchForActiveOwner("u1", send);
    expect(send).toHaveBeenCalledOnce();
    expect(
      db.$executeRaw.mock.calls.some(([strings]) => strings.join("?").includes("FOR SHARE")),
    ).toBe(false);
  });

  it("locks before reading durable authority and starts the request inside the transaction", async () => {
    const order: string[] = [];
    db.$executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      order.push(strings.join("?").includes("pg_advisory_xact_lock") ? "lock" : "timeout");
      return 0;
    });
    db.user.findUnique.mockImplementation(async () => {
      order.push("authority");
      return { deletionRequestedAt: null };
    });
    db.$transaction.mockImplementation(async (run: (tx: typeof db) => Promise<unknown>) => {
      const result = await run(db);
      order.push("commit");
      return result;
    });
    const response = new Response("ok");
    const dispatch = vi.fn(async () => {
      order.push("request");
      return response;
    });
    expect(await dispatchForActiveOwner("u1", dispatch)).toBe(response);
    expect(order).toEqual(["timeout", "lock", "authority", "request", "commit"]);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "ReadCommitted",
      timeout: 30_000,
    });
  });

  it.each([null, { deletionRequestedAt: new Date() }])(
    "never invokes provider fetch for a missing or deletion-pending owner",
    async (user) => {
      db.user.findUnique.mockResolvedValue(user);
      const dispatch = vi.fn(async () => new Response("should not send"));
      await expect(dispatchForActiveOwner("u1", dispatch)).rejects.toThrow("no longer active");
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("cannot start a delayed request after its lock deadline", async () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValueOnce(0).mockReturnValue(25_001);
    const dispatch = vi.fn(async () => new Response());
    try {
      await expect(dispatchForActiveOwner("u1", dispatch)).rejects.toThrow("no longer active");
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("propagates storage refusal before fetch", async () => {
    db.user.findUnique.mockRejectedValue(new Error("storage unavailable"));
    const dispatch = vi.fn(async () => new Response());
    await expect(dispatchForActiveOwner("u1", dispatch)).rejects.toThrow("storage unavailable");
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("provider response-header deadline", () => {
  it("aborts a request whose headers are overdue and releases the admission", async () => {
    vi.useFakeTimers();
    try {
      let seen: AbortSignal | undefined;
      // A provider that accepts the request and never answers, honoring the signal.
      const dispatch = vi.fn(
        (signal: AbortSignal) =>
          new Promise<Response>((_, reject) => {
            seen = signal;
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
      );
      const outcome = dispatchForActiveOwner("u1", dispatch).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(PROVIDER_HEADER_TIMEOUT_MS - 1);
      expect(seen?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const error = await outcome;
      expect(error).toBeInstanceOf(ProviderHeaderTimeoutError);
      // A gateway timeout: transient, so the runtime retries it like other provider failures.
      expect(error).toMatchObject({ status: 504, code: "provider_header_timeout" });
      expect(seen?.aborted).toBe(true);
      expect(seen?.reason).toBe(error);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting at the deadline even if dispatch ignores the signal", async () => {
    vi.useFakeTimers();
    try {
      const outcome = dispatchForActiveOwner("u1", () => new Promise<Response>(() => {})).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(PROVIDER_HEADER_TIMEOUT_MS);
      expect(await outcome).toBeInstanceOf(ProviderHeaderTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never aborts the body once headers arrived in time", async () => {
    vi.useFakeTimers();
    try {
      let seen: AbortSignal | undefined;
      const response = new Response("streaming body");
      const result = await dispatchForActiveOwner("u1", async (signal) => {
        seen = signal;
        return response;
      });
      expect(result).toBe(response);
      await vi.advanceTimersByTimeAsync(PROVIDER_HEADER_TIMEOUT_MS * 2);
      expect(seen?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a late admission only what is left of the transaction, never a fresh deadline", async () => {
    vi.useFakeTimers();
    try {
      // The credential lock took 20 s: headers must arrive before 28 s, not 35 s.
      const start = performance.now();
      db.$executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
        if (strings.join("?").includes("pg_advisory_xact_lock"))
          await new Promise((done) => setTimeout(done, 20_000));
        return 0;
      });
      let abortedAt: number | undefined;
      const outcome = dispatchForActiveOwner(
        "u1",
        (signal) =>
          new Promise<Response>((_, reject) => {
            signal.addEventListener("abort", () => {
              abortedAt = performance.now() - start;
              reject(signal.reason);
            });
          }),
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await outcome).toBeInstanceOf(ProviderHeaderTimeoutError);
      expect(abortedAt).toBeGreaterThanOrEqual(27_900);
      expect(abortedAt).toBeLessThanOrEqual(28_100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the deadline well under the admission transaction budget", () => {
    expect(PROVIDER_HEADER_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
  });
});
