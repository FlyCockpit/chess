import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  mode: "embedded",
  postgres: vi.fn(),
  redis: vi.fn(),
  disconnectDb: vi.fn(),
  disconnectRedis: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  instanceStart: vi.fn(),
  instanceReady: vi.fn(),
  instanceStop: vi.fn(),
  events: [] as string[],
}));
vi.mock("@cockpit-chess/db", () => ({
  default: { $queryRaw: state.postgres, $disconnect: state.disconnectDb },
}));
vi.mock("@cockpit-chess/db/instance-heartbeat", () => ({
  startInstanceHeartbeat: state.instanceStart,
}));
vi.mock("@cockpit-chess/env/server", () => ({
  env: {
    get WORKER_MODE() {
      return state.mode;
    },
  },
}));
vi.mock("@cockpit-chess/queue", () => ({
  redisConnection: { ping: state.redis, disconnect: state.disconnectRedis },
}));
vi.mock("worker/runtime", () => ({
  startWorkerRuntime: state.start,
  WorkerDrainError: class WorkerDrainError extends Error {},
}));
const listeners = new Map<string, (...args: unknown[]) => void>();
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  vi.resetModules();
  vi.resetAllMocks();
  listeners.clear();
  state.mode = "embedded";
  state.events.length = 0;
  vi.spyOn(process, "on").mockImplementation((event, listener) => {
    listeners.set(String(event), listener);
    return process;
  });
  vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  state.instanceStart.mockImplementation(() => ({
    markReady: state.instanceReady,
    stop: state.instanceStop,
  }));
  state.instanceStop.mockImplementation(async () => {
    state.events.push("instance-drained");
  });
  state.postgres.mockResolvedValue(1);
  state.redis.mockResolvedValue("PONG");
  state.stop.mockImplementation(async () => {
    state.events.push("jobs-drained");
  });
  state.disconnectDb.mockImplementation(async () => {
    state.events.push("db-disconnect");
  });
  state.start.mockImplementation(async (options) => {
    expect(listeners.has("SIGTERM")).toBe(true);
    expect(listeners.has("SIGINT")).toBe(true);
    expect(listeners.has("unhandledRejection")).toBe(true);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    return { isReady: () => true, stop: state.stop };
  });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("createServerLifecycle", () => {
  it("owns signals before jobs, starts the default embedded runtime, and rejects re-entry", async () => {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
    expect(lifecycle.isWorkerReady()).toBe(false);
    await lifecycle.start(listen);
    expect(state.start).toHaveBeenCalledWith(expect.objectContaining({ embedded: true }));
    expect(lifecycle.isWorkerReady()).toBe(true);
    expect(listen).toHaveBeenCalledOnce();
    await expect(lifecycle.start(listen)).rejects.toThrow("already started");
  });

  it("external placement never starts an embedded fallback", async () => {
    state.mode = "external";
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    await lifecycle.start(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
    expect(state.start).not.toHaveBeenCalled();
  });

  it.each(["SIGTERM", "SIGINT", "unhandledRejection", "consumer failure"])(
    "%s during initial heartbeat stops admission and waits for cleanup before shared teardown",
    async (event) => {
      let finish: (() => void) | undefined;
      let fatal: ((error: Error) => void) | undefined;
      state.start.mockImplementation((options) => {
        fatal = options.onFatal;
        state.events.push("job-running");
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            state.events.push("admission-stopped");
            finish = () => {
              state.events.push("jobs-drained");
              reject(new Error("cancelled"));
            };
          });
        });
      });
      const { createServerLifecycle } = await import("./lifecycle");
      const lifecycle = createServerLifecycle();
      const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
      const starting = lifecycle.start(listen);
      await vi.waitFor(() => expect(state.events).toContain("job-running"));
      if (event === "consumer failure") fatal?.(new Error("fatal"));
      else listeners.get(event)?.(new Error("fatal"));
      expect(lifecycle.isShuttingDown()).toBe(true);
      expect(state.events).toContain("admission-stopped");
      expect(state.disconnectDb).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
      finish?.();
      await starting;
      expect(state.events.indexOf("jobs-drained")).toBeLessThan(
        state.events.indexOf("db-disconnect"),
      );
      expect(process.exit).toHaveBeenCalledWith(event.startsWith("SIG") ? 0 : 1);
      await expect(lifecycle.start(listen)).rejects.toThrow("already started");
    },
  );

  it("exits on an unclean startup drain without closing shared dependencies", async () => {
    const { WorkerDrainError } = await import("worker/runtime");
    state.start.mockRejectedValue(new WorkerDrainError("unfinished job"));
    const { createServerLifecycle } = await import("./lifecycle");
    await createServerLifecycle().start(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
    expect(state.disconnectDb).not.toHaveBeenCalled();
    expect(state.disconnectRedis).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("joins upgraded connection storage and notification cleanup before shared disconnect", async () => {
    state.mode = "external";
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    let finish: (() => void) | undefined;
    lifecycle.addTransportDrain(
      () =>
        new Promise<void>((resolve) => {
          state.events.push("transport-closing");
          finish = () => {
            state.events.push("transport-drained");
            resolve();
          };
        }),
    );
    const starting = lifecycle.start(() => {
      throw new Error("listen failed");
    });
    await vi.waitFor(() => expect(state.events).toContain("transport-closing"));
    expect(state.disconnectDb).not.toHaveBeenCalled();
    expect(state.disconnectRedis).not.toHaveBeenCalled();
    finish?.();
    await starting;
    expect(state.events.indexOf("transport-drained")).toBeLessThan(
      state.events.indexOf("db-disconnect"),
    );
    expect(state.disconnectRedis).toHaveBeenCalledOnce();
    expect(() => lifecycle.addTransportDrain(async () => {})).toThrow("cancelled");
  });

  it("never disconnects dependencies after an unsuccessful upgraded connection drain", async () => {
    state.mode = "external";
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    lifecycle.addTransportDrain(async () => {
      throw new Error("unfinished transport");
    });
    await lifecycle.start(() => {
      throw new Error("listen failed");
    });
    expect(state.disconnectDb).not.toHaveBeenCalled();
    expect(state.disconnectRedis).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("bounds hung startup cancellation and refuses later listener admission", async () => {
    vi.useFakeTimers();
    state.start.mockImplementation(() => new Promise(() => {}));
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
    void lifecycle.start(listen);
    await vi.waitFor(() => expect(state.start).toHaveBeenCalled());
    listeners.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(state.disconnectDb).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it("drains HTTP and jobs, preserves a fatal exit arriving during a signal drain", async () => {
    vi.useFakeTimers();
    let finish: (() => void) | undefined;
    state.stop.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const close = vi.fn((done: () => void) => {
      state.events.push("http-drained");
      done();
    });
    const closeIdleConnections = vi.fn(() => {
      state.events.push("idle-connections-closed");
    });
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    await lifecycle.start(() => ({ close, closeIdleConnections }));
    listeners.get("SIGTERM")?.();
    listeners.get("unhandledRejection")?.(new Error("fatal while draining"));
    expect(lifecycle.isWorkerReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(closeIdleConnections).toHaveBeenCalledOnce();
    expect(state.events.indexOf("idle-connections-closed")).toBeLessThan(
      state.events.indexOf("http-drained"),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(state.disconnectDb).not.toHaveBeenCalled();
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.stop).toHaveBeenCalledOnce();
    expect(state.disconnectDb).toHaveBeenCalledOnce();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("cancels pending dependency startup without creating workers or listener", async () => {
    let finish: (() => void) | undefined;
    state.postgres.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
    const starting = lifecycle.start(listen);
    listeners.get("SIGINT")?.();
    finish?.();
    await starting;
    expect(state.start).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it("runs beforeListen hooks after dependency readiness and the worker, before the listener", async () => {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    const order: string[] = [];
    let workerReady = false;
    state.start.mockImplementation(async () => {
      order.push("worker-started");
      workerReady = true;
      return { isReady: () => workerReady, stop: state.stop };
    });
    lifecycle.beforeListen(() => {
      expect(state.postgres).toHaveBeenCalled();
      expect(state.redis).toHaveBeenCalled();
      expect(workerReady).toBe(true);
      order.push("hook-1");
    });
    lifecycle.beforeListen(async () => {
      order.push("hook-2");
    });
    const listen = vi.fn(() => {
      order.push("listen");
      return { close: vi.fn(), closeIdleConnections: vi.fn() };
    });
    await lifecycle.start(listen);
    expect(order).toEqual(["worker-started", "hook-1", "hook-2", "listen"]);
    expect(listen).toHaveBeenCalledOnce();
  });

  it("refuses a beforeListen registration after shutdown has begun, and shuts down when a hook throws", async () => {
    const { createServerLifecycle } = await import("./lifecycle");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      state.mode = "external";
      const lifecycle = createServerLifecycle();
      lifecycle.beforeListen(() => {
        throw new Error("hook boom");
      });
      // start() reports the failure and shuts down (exit 1) instead of
      // listening; it never rejects.
      await lifecycle.start(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
      expect(errorLog).toHaveBeenCalledWith("[server] Startup failed:", expect.any(Error));
      expect(process.exit).toHaveBeenCalledWith(1);
      // Post-shutdown registration is refused like onShutdown.
      expect(() => lifecycle.beforeListen(() => {})).toThrow("cancelled");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("runs onShutdown hooks once at shutdown start and isolates hook errors", async () => {
    state.mode = "external";
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { createServerLifecycle } = await import("./lifecycle");
      const lifecycle = createServerLifecycle();
      const firstHook = vi.fn(() => {
        state.events.push("shutdown-hook-1");
        throw new Error("hook boom");
      });
      const secondHook = vi.fn(() => {
        state.events.push("shutdown-hook-2");
      });
      lifecycle.onShutdown(firstHook);
      lifecycle.onShutdown(secondHook);

      const close = vi.fn((cb: () => void) => cb());
      await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
      listeners.get("SIGTERM")?.();
      // Duplicate signal must not re-run hooks.
      listeners.get("SIGINT")?.();
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(state.disconnectDb).toHaveBeenCalledOnce());

      expect(firstHook).toHaveBeenCalledOnce();
      expect(secondHook).toHaveBeenCalledOnce();
      expect(errorLog).toHaveBeenCalledWith("[server] Shutdown hook failed:", expect.any(Error));
      expect(state.events.indexOf("shutdown-hook-1")).toBeLessThan(
        state.events.indexOf("db-disconnect"),
      );
      expect(state.events.indexOf("shutdown-hook-2")).toBeLessThan(
        state.events.indexOf("db-disconnect"),
      );
      expect(() => lifecycle.onShutdown(() => {})).toThrow("cancelled");
      expect(process.exit).toHaveBeenCalledWith(0);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("the real entrypoint wires lifecycle readiness and passes the server queue inventory", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(source).toContain("const lifecycle = createServerLifecycle()");
    expect(source).toContain("lifecycle.onShutdown(() => stopBootstrapNoticeReminder())");
    expect(source).toContain("await lifecycle.start((onListening) =>");
    expect(source).toContain("lifecycle.isShuttingDown()");
    expect(source).toContain("lifecycle.isWorkerReady()");
    expect(source).toContain("hasExternalConsumer(redisConnection, Object.values(QUEUE_NAMES))");
    expect(source).not.toContain("startWorkerRuntime(");
  });
});

it("registers one server after dependencies and marks it only after HTTP listening", async () => {
  const { createServerLifecycle } = await import("./lifecycle");
  let onListening: (() => void) | undefined;
  await createServerLifecycle().start((callback) => {
    onListening = callback;
    return { close: vi.fn() };
  });
  expect(state.instanceStart).toHaveBeenCalledExactlyOnceWith({ role: "server" });
  expect(state.postgres).toHaveBeenCalled();
  expect(state.redis).toHaveBeenCalled();
  expect(state.instanceReady).not.toHaveBeenCalled();
  onListening?.();
  expect(state.instanceReady).toHaveBeenCalledOnce();
  listeners.get("SIGTERM")?.();
  onListening?.();
  expect(state.instanceReady).toHaveBeenCalledOnce();
});

it("stops registry writes before shared teardown even while the last query is in flight", async () => {
  state.mode = "external";
  let finish: (() => void) | undefined;
  state.instanceStop.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const { createServerLifecycle } = await import("./lifecycle");
  const starting = createServerLifecycle().start(() => {
    throw new Error("listen failed");
  });
  await vi.waitFor(() => expect(state.instanceStop).toHaveBeenCalledOnce());
  expect(state.instanceReady).not.toHaveBeenCalled();
  expect(state.disconnectDb).not.toHaveBeenCalled();
  finish?.();
  await starting;
  expect(state.disconnectDb).toHaveBeenCalledOnce();
});

it("all explicit ready replies include the baked commit and listener callback", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const ready = source.slice(
    source.indexOf('app.use("/ready"'),
    source.indexOf("registerSeoRoutes(app)"),
  );
  const replies = ready.match(/c\.json\(\{[^\n]+/g) ?? [];
  expect(replies).toHaveLength(4);
  expect(replies.every((reply) => reply.includes("commit"))).toBe(true);
  expect(source).toContain("const commit = readBuildCommit()");
  expect(source).toContain("onListening();");
});

it("runs post-HTTP drains after a delayed HTTP request finishes scheduling work and before disconnecting Postgres", async () => {
  state.mode = "external";
  const { createServerLifecycle } = await import("./lifecycle");
  const lifecycle = createServerLifecycle();
  let finishHttpClose: (() => void) | undefined;
  let scheduledDuringHttp = false;
  let receivedBudget: number | undefined;
  lifecycle.addPostHttpDrain(async (budgetMs) => {
    receivedBudget = budgetMs;
    expect(scheduledDuringHttp).toBe(true);
    state.events.push("post-http-drain");
  });
  const close = vi.fn((cb: () => void) => {
    finishHttpClose = () => {
      scheduledDuringHttp = true;
      state.events.push("late-request-scheduled");
      state.events.push("http-closed");
      cb();
    };
  });
  await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
  listeners.get("SIGTERM")?.();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(close).toHaveBeenCalledOnce();
  // Post-HTTP drain must not start while the active HTTP request is still running.
  expect(state.events).not.toContain("post-http-drain");
  expect(state.disconnectDb).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(2_000);
  finishHttpClose?.();
  await vi.waitFor(() => expect(state.disconnectDb).toHaveBeenCalledOnce());
  expect(receivedBudget).toBe(5_000);
  const lateIdx = state.events.indexOf("late-request-scheduled");
  const httpIdx = state.events.indexOf("http-closed");
  const drainIdx = state.events.indexOf("post-http-drain");
  const dbIdx = state.events.indexOf("db-disconnect");
  expect(lateIdx).toBeGreaterThan(-1);
  expect(httpIdx).toBeGreaterThan(lateIdx);
  expect(drainIdx).toBeGreaterThan(httpIdx);
  expect(dbIdx).toBeGreaterThan(drainIdx);
  expect(process.exit).toHaveBeenCalledWith(0);
});

it("refuses shared teardown and exits 1 when HTTP close times out with active requests", async () => {
  state.mode = "external";
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    lifecycle.addPostHttpDrain(async () => {
      state.events.push("post-http-drain");
    });
    // close() never invokes its callback (wedged HTTP request).
    const close = vi.fn();
    await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
    listeners.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(5_000 + 10_000);
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
    expect(state.events).not.toContain("post-http-drain");
    expect(state.disconnectDb).not.toHaveBeenCalled();
    expect(state.disconnectRedis).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("HTTP server close timed out"));
  } finally {
    errorLog.mockRestore();
  }
});

it("waits for tracked async handlers after client disconnect closes sockets before running post-HTTP drains", async () => {
  state.mode = "external";
  const { createServerLifecycle } = await import("./lifecycle");
  const lifecycle = createServerLifecycle();
  let finishHandler!: () => void;
  let scheduledByHandler = false;
  lifecycle.addPostHttpDrain(async () => {
    expect(scheduledByHandler).toBe(true);
    state.events.push("post-http-drain");
  });
  // Client disconnected early: server.close() resolves immediately while handler is still running.
  const close = vi.fn((cb: () => void) => {
    state.events.push("sockets-closed");
    cb();
  });
  await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
  const inFlight = lifecycle.trackRequest(
    () =>
      new Promise<void>((resolve) => {
        finishHandler = () => {
          scheduledByHandler = true;
          state.events.push("handler-scheduled");
          resolve();
        };
      }),
  );
  listeners.get("SIGTERM")?.();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(state.events).toContain("sockets-closed");
  expect(state.events).not.toContain("post-http-drain");
  expect(state.disconnectDb).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(2_000);
  finishHandler();
  await inFlight;
  await vi.waitFor(() => expect(state.disconnectDb).toHaveBeenCalledOnce());
  const closedIdx = state.events.indexOf("sockets-closed");
  const handlerIdx = state.events.indexOf("handler-scheduled");
  const drainIdx = state.events.indexOf("post-http-drain");
  const dbIdx = state.events.indexOf("db-disconnect");
  expect(handlerIdx).toBeGreaterThan(closedIdx);
  expect(drainIdx).toBeGreaterThan(handlerIdx);
  expect(dbIdx).toBeGreaterThan(drainIdx);
  expect(process.exit).toHaveBeenCalledWith(0);
});

it("exits 1 without disconnecting Postgres if a tracked handler outlives the HTTP drain budget", async () => {
  state.mode = "external";
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    lifecycle.addPostHttpDrain(async () => {
      state.events.push("post-http-drain");
    });
    const close = vi.fn((cb: () => void) => cb());
    await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
    // Handler never settles even after server.close() completes.
    void lifecycle.trackRequest(() => new Promise<void>(() => {}));
    listeners.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(5_000 + 10_000);
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
    expect(state.events).not.toContain("post-http-drain");
    expect(state.disconnectDb).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining("Active HTTP handlers did not settle"),
    );
  } finally {
    errorLog.mockRestore();
  }
});

it("allocates post-HTTP drain from the remaining shared shutdown budget before the 25s watchdog", async () => {
  state.mode = "external";
  const { createServerLifecycle } = await import("./lifecycle");
  const lifecycle = createServerLifecycle();
  let finishTransport: (() => void) | undefined;
  let finishHttp: (() => void) | undefined;
  let receivedBudget: number | undefined;
  lifecycle.addTransportDrain(
    () =>
      new Promise<void>((resolve) => {
        finishTransport = resolve;
      }),
  );
  lifecycle.addPostHttpDrain(async (budgetMs) => {
    receivedBudget = budgetMs;
  });
  const close = vi.fn((cb: () => void) => {
    finishHttp = cb;
  });
  await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
  listeners.get("SIGTERM")?.();
  // Transport takes 9s, proxy takes 5s, HTTP close takes 7s -> 21s elapsed, 2s left of 23s drain budget.
  await vi.advanceTimersByTimeAsync(9_000);
  finishTransport?.();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(7_000);
  finishHttp?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(process.exit).toHaveBeenCalledWith(0);
  expect(receivedBudget).toBe(2_000);
  expect(state.disconnectDb).toHaveBeenCalledOnce();
});
