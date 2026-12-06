import { describe, expect, it, vi } from "vitest";
import { createVerificationEmailDispatcher } from "./verification-email-delivery";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createVerificationEmailDispatcher", () => {
  it("returns synchronously without awaiting delivery and runs delivery on a microtask", async () => {
    const gate = deferred();
    const events: string[] = [];
    const deliver = vi.fn(async () => {
      events.push("deliver-start");
      await gate.promise;
      events.push("deliver-end");
    });
    const dispatcher = createVerificationEmailDispatcher(deliver);

    const accepted = dispatcher.schedule({
      userId: "u1",
      email: "ada@example.test",
      url: "https://app.example.test/api/auth/verify-email?token=secret-jwt",
    });
    events.push("after-schedule");

    expect(accepted).toBe(true);
    expect(dispatcher.inFlightCount()).toBe(1);
    expect(events).toEqual(["after-schedule"]);

    await Promise.resolve();
    expect(events).toEqual(["after-schedule", "deliver-start"]);

    gate.resolve();
    await expect(dispatcher.drain(1_000)).resolves.toBe(true);
    expect(events).toEqual(["after-schedule", "deliver-start", "deliver-end"]);
    expect(dispatcher.inFlightCount()).toBe(0);
  });

  it("catches sync throws and async rejections with sanitized logs (no email, URL, or raw message)", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const secretEmail = "ada-secret@example.test";
      const secretToken = "eyJ-secret-token";
      const dispatcher = createVerificationEmailDispatcher((payload) => {
        if (payload.userId === "sync") {
          throw new TypeError(`failed for ${secretEmail} ${secretToken}`);
        }
        return Promise.reject(new RangeError(`smtp refused ${secretEmail} ${secretToken}`));
      });

      expect(
        dispatcher.schedule({
          userId: "sync",
          email: secretEmail,
          url: `https://app.example.test/verify?token=${secretToken}`,
        }),
      ).toBe(true);
      expect(
        dispatcher.schedule({
          userId: "async",
          email: secretEmail,
          url: `https://app.example.test/verify?token=${secretToken}`,
        }),
      ).toBe(true);

      await expect(dispatcher.drain(1_000)).resolves.toBe(true);
      expect(dispatcher.inFlightCount()).toBe(0);
      expect(errorLog).toHaveBeenCalledTimes(2);
      const logged = errorLog.mock.calls.flat().join(" ");
      expect(logged).toContain("TypeError");
      expect(logged).toContain("RangeError");
      expect(logged).not.toContain(secretEmail);
      expect(logged).not.toContain(secretToken);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("caps in-flight deliveries and accepts new work once slots free", async () => {
    const first = deferred();
    const second = deferred();
    const onDrop = vi.fn();
    const deliver = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockResolvedValue(undefined);
    const dispatcher = createVerificationEmailDispatcher(deliver, { maxInFlight: 2, onDrop });

    const payload = { userId: "u1", email: "a@example.test", url: "https://app.example.test/v" };
    expect(dispatcher.schedule(payload)).toBe(true);
    expect(dispatcher.schedule(payload)).toBe(true);
    expect(dispatcher.schedule(payload)).toBe(false);
    expect(dispatcher.schedule(payload)).toBe(false);
    // Saturation warning must not run synchronously or in the response microtask turn.
    expect(onDrop).not.toHaveBeenCalled();
    await Promise.resolve();
    await Promise.resolve();
    expect(onDrop).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onDrop).toHaveBeenCalledExactlyOnceWith(2));
    expect(dispatcher.inFlightCount()).toBe(2);

    first.resolve();
    await vi.waitFor(() => expect(dispatcher.inFlightCount()).toBe(1));
    expect(dispatcher.schedule(payload)).toBe(true);

    second.resolve();
    await expect(dispatcher.drain(1_000)).resolves.toBe(true);
    expect(dispatcher.inFlightCount()).toBe(0);
  });

  it("returns false from drain when the timeout elapses before a stalled send settles", async () => {
    const stalled = deferred();
    const dispatcher = createVerificationEmailDispatcher(() => stalled.promise);
    dispatcher.schedule({
      userId: "u1",
      email: "a@example.test",
      url: "https://app.example.test/v",
    });

    await expect(dispatcher.drain(25)).resolves.toBe(false);
    expect(dispatcher.inFlightCount()).toBe(1);

    stalled.resolve();
    await expect(dispatcher.drain(1_000)).resolves.toBe(true);
    expect(dispatcher.inFlightCount()).toBe(0);
  });
});
