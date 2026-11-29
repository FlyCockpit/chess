import { CliCredentialLockBusyError } from "@cockpit-chess/auth/device-redemption-lock";
import { ORPCError } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@cockpit-chess/db", () => ({ default: {} }));
vi.mock("@cockpit-chess/env/shared", () => ({ env: { DATABASE_POOL_MAX: 3 } }));
const { BUSY_RETRY_AFTER_SECONDS, OWNER_ACTION_LOCK_WAIT_MS, retryableBusyInterceptor } =
  await import("./owner-busy");

const run = async (error: unknown, context: object = { resHeaders: new Headers() }) => {
  try {
    await retryableBusyInterceptor({ next: () => Promise.reject(error), context });
  } catch (thrown) {
    return { thrown, context };
  }
  throw new Error("expected a rejection");
};

describe("retryable busy answers", () => {
  it("turns a bounded lock wait that ran out into 503 busy with Retry-After, never 500", async () => {
    const { thrown, context } = await run(new CliCredentialLockBusyError());
    expect(thrown).toBeInstanceOf(ORPCError);
    expect(thrown).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      status: 503,
      data: { reason: "busy", retryAfterSeconds: BUSY_RETRY_AFTER_SECONDS },
    });
    expect((context as { resHeaders: Headers }).resHeaders.get("Retry-After")).toBe(
      String(BUSY_RETRY_AFTER_SECONDS),
    );
  });

  it("passes other errors through untouched and without a Retry-After", async () => {
    const forbidden = new ORPCError("FORBIDDEN");
    const internal = new Error("driver detail");
    // A transaction timeout's effects are unknown (it may follow a separate commit):
    // never claimed as "nothing changed".
    const expired = Object.assign(new Error("expired transaction"), { code: "P2028" });
    for (const error of [forbidden, internal, expired]) {
      const { thrown, context } = await run(error);
      expect(thrown).toBe(error);
      expect((context as { resHeaders: Headers }).resHeaders.has("Retry-After")).toBe(false);
    }
  });

  it("works without response headers (in-process router clients)", async () => {
    const { thrown } = await run(new CliCredentialLockBusyError(), {});
    expect(thrown).toMatchObject({ code: "SERVICE_UNAVAILABLE", data: { reason: "busy" } });
  });

  it("returns a success unchanged", async () => {
    await expect(retryableBusyInterceptor({ next: async () => "ok", context: {} })).resolves.toBe(
      "ok",
    );
  });

  it("waits for the owner lock well inside Prisma's 5 s default transaction budget", () => {
    expect(OWNER_ACTION_LOCK_WAIT_MS).toBeLessThan(5_000);
  });
});
