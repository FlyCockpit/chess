import prisma from "@cockpit-chess/db";
import {
  type InstanceHeartbeat,
  startInstanceHeartbeat,
} from "@cockpit-chess/db/instance-heartbeat";
import { env } from "@cockpit-chess/env/server";
import { redisConnection } from "@cockpit-chess/queue";
import { startWorkerRuntime, WorkerDrainError, type WorkerRuntime } from "worker/runtime";

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const SHUTDOWN_WATCHDOG_MS = 25_000;
const SHUTDOWN_TEARDOWN_RESERVE_MS = 2_000;
const SHUTDOWN_DRAIN_BUDGET_MS = SHUTDOWN_WATCHDOG_MS - SHUTDOWN_TEARDOWN_RESERVE_MS;
const TRANSPORT_DRAIN_MAX_MS = 10_000;
const PROXY_DRAIN_DELAY_MS = 5_000;
const HTTP_CLOSE_MAX_MS = 10_000;
const POST_HTTP_DRAIN_MAX_MS = 5_000;

/** The HTTP host owns signals before dependency startup or the first job. */
export function createServerLifecycle() {
  const startup = new AbortController();
  let runtime: WorkerRuntime | undefined;
  let starting: Promise<WorkerRuntime> | undefined;
  let instance: InstanceHeartbeat | undefined;
  // closeIdleConnections exists on plain HTTP servers (Node >= 18.2); hono's
  // serve() return union also admits Http2 servers, which lack it — hence optional.
  let server:
    | { close(callback: (error?: Error) => void): unknown; closeIdleConnections?(): void }
    | undefined;
  let closing: Promise<void> | undefined;
  let claimed = false;
  let exitCode = 0;
  const shutdownHooks: Array<() => void> = [];
  const beforeListenHooks: Array<() => Promise<void> | void> = [];
  const transportDrains: Array<() => Promise<void>> = [];
  const postHttpDrains: Array<(budgetMs: number) => Promise<void>> = [];
  const activeRequests = new Set<Promise<void>>();

  function requireRunning() {
    if (startup.signal.aborted) throw new Error("Server startup cancelled.");
  }
  async function waitForDependency(name: string, ping: () => Promise<unknown>) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      requireRunning();
      try {
        await withTimeout(ping(), 5000, `${name} startup ping`);
        requireRunning();
        console.log(`[server] ${name} is reachable.`);
        return;
      } catch (error) {
        requireRunning();
        if (attempt === 5) throw error;
        const delay = 500 * 2 ** (attempt - 1);
        console.warn(`[server] ${name} not ready (attempt ${attempt}/5), retrying in ${delay}ms.`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  function shutdown(reason: string, code = 0): Promise<void> {
    if (code) exitCode = code;
    if (closing) return closing;
    for (const hook of shutdownHooks) {
      try {
        hook();
      } catch (error) {
        console.error("[server] Shutdown hook failed:", error);
      }
    }
    // Set the process watchdog before cancellation invokes runtime callbacks.
    const watchdog = setTimeout(() => process.exit(exitCode || 1), SHUTDOWN_WATCHDOG_MS);
    const drainDeadline = performance.now() + SHUTDOWN_DRAIN_BUDGET_MS;
    startup.abort();
    const instanceDrain = instance?.stop();
    console.log(`[server] Received ${reason} — starting graceful shutdown…`);
    closing = (async () => {
      // Upgraded connections are not closed by HTTP close(). Stop their
      // authority and join their storage work before disconnecting clients.
      await withTimeout(
        Promise.all(transportDrains.map((drain) => drain())),
        TRANSPORT_DRAIN_MAX_MS,
        "Transport drain",
      );
      const jobDrain = (async () => {
        let active = runtime;
        if (!active && starting) {
          try {
            active = await starting;
          } catch (error) {
            // Ordinary startup rejection follows a completed cleanup. A failed
            // cleanup must never authorize disconnecting shared clients.
            if (error instanceof WorkerDrainError) throw error;
          }
        }
        await active?.stop();
      })();
      // Handle rejection now while the independent HTTP drain is in progress.
      const jobResult = jobDrain.then(
        () => true,
        (error: unknown) => {
          console.error("[server] Embedded job drain failed:", error);
          return false;
        },
      );
      let httpClosed = true;
      if (server) {
        // /ready has already flipped to 503, allowing the proxy to stop routing.
        await new Promise((resolve) => setTimeout(resolve, PROXY_DRAIN_DELAY_MS));
        // close() also waits on idle keep-alive sockets; release them now so only
        // in-flight requests hold the drain.
        server.closeIdleConnections?.();
        const httpBudgetMs = Math.round(
          Math.min(HTTP_CLOSE_MAX_MS, Math.max(0, drainDeadline - performance.now())),
        );
        const httpDeadline = performance.now() + httpBudgetMs;
        const socketClosed = await new Promise<boolean>((resolve) => {
          let settled = false;
          const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve(false);
          }, httpBudgetMs);
          server?.close((error) => {
            clearTimeout(timeout);
            if (error) console.error("[server] Error closing HTTP server:", error.message);
            if (settled) return;
            settled = true;
            resolve(true);
          });
        });
        if (!socketClosed) {
          console.error(
            `[server] HTTP server close timed out after ${httpBudgetMs}ms; active requests remain`,
          );
        }
        // A client can disconnect mid-request so server.close() resolves while
        // the async handler (e.g. signup) is still awaiting DB work and has not
        // yet scheduled post-HTTP tasks. Wait for every tracked handler promise
        // within the same HTTP close budget before running post-HTTP drains.
        let handlersSettled = true;
        while (activeRequests.size > 0) {
          const remaining = Math.max(0, httpDeadline - performance.now());
          if (remaining <= 0) {
            handlersSettled = false;
            break;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const done = await Promise.race([
            Promise.allSettled([...activeRequests]).then(() => true),
            new Promise<false>((resolve) => {
              timer = setTimeout(() => resolve(false), remaining);
            }),
          ]).finally(() => clearTimeout(timer));
          if (!done) {
            handlersSettled = false;
            break;
          }
        }
        if (!handlersSettled) {
          console.error(
            `[server] Active HTTP handlers did not settle within ${httpBudgetMs}ms (${activeRequests.size} remaining)`,
          );
        }
        httpClosed = socketClosed && handlersSettled;
      }
      if (!httpClosed) {
        clearTimeout(watchdog);
        process.exit(1);
        return;
      }
      // Background tasks scheduled by HTTP handlers (e.g. verification email
      // delivery) drain after the last HTTP request finishes and before
      // disconnecting shared clients, bounded by the remaining shutdown budget.
      if (postHttpDrains.length > 0) {
        const postHttpBudgetMs = Math.round(
          Math.min(POST_HTTP_DRAIN_MAX_MS, Math.max(0, drainDeadline - performance.now())),
        );
        if (postHttpBudgetMs === 0) {
          console.warn("[server] Post-HTTP drain skipped: shutdown budget exhausted");
        } else {
          await withTimeout(
            Promise.all(
              postHttpDrains.map((drain) =>
                drain(postHttpBudgetMs).catch((error: unknown) => {
                  console.error("[server] Post-HTTP drain failed:", error);
                }),
              ),
            ),
            postHttpBudgetMs,
            "Post-HTTP drain",
          ).catch((error: unknown) => {
            console.error("[server] Post-HTTP drain timed out:", error);
          });
        }
      }
      if (!(await jobResult)) {
        clearTimeout(watchdog);
        process.exit(1);
        return;
      }
      await instanceDrain;
      await prisma.$disconnect();
      redisConnection.disconnect();
      clearTimeout(watchdog);
      process.exit(exitCode);
    })().catch((error: unknown) => {
      console.error("[server] Shutdown failed:", error);
      process.exit(1);
    });
    return closing;
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (error) => {
    console.error("[server] unhandledRejection", error);
    void shutdown("unhandledRejection", 1);
  });
  process.on("uncaughtException", (error) => {
    // An unwound stack may leave shared state inconsistent; don't run a drain.
    console.error("[server] uncaughtException", error);
    process.exit(1);
  });
  return {
    onShutdown(hook: () => void) {
      if (startup.signal.aborted) throw new Error("Server startup cancelled.");
      shutdownHooks.push(hook);
    },
    addTransportDrain(drain: () => Promise<void>) {
      if (startup.signal.aborted) throw new Error("Server startup cancelled.");
      transportDrains.push(drain);
    },
    addPostHttpDrain(drain: (budgetMs: number) => Promise<void>) {
      if (startup.signal.aborted) throw new Error("Server startup cancelled.");
      postHttpDrains.push(drain);
    },
    trackRequest<T>(run: () => T | Promise<T>): T | Promise<T> {
      const result = run();
      if (!(result instanceof Promise)) return result;
      const settled = result.then(
        () => undefined,
        () => undefined,
      );
      activeRequests.add(settled);
      void settled.finally(() => {
        activeRequests.delete(settled);
      });
      return result;
    },
    isShuttingDown: () => startup.signal.aborted,
    isWorkerReady: () => !startup.signal.aborted && (runtime?.isReady() ?? false),
    // DB-touching startup work that must wait for Postgres/Redis readiness but
    // finish before the port accepts traffic. Runs after the readiness waits
    // and the embedded worker start, before listen(); refuses registration
    // after shutdown began, like onShutdown.
    beforeListen(hook: () => Promise<void> | void) {
      if (startup.signal.aborted) throw new Error("Server startup cancelled.");
      beforeListenHooks.push(hook);
    },
    async start(listen: (onListening: () => void) => NonNullable<typeof server>) {
      if (claimed) throw new Error("Server already started; restart the process to re-enter.");
      claimed = true;
      try {
        await waitForDependency("Postgres", () => prisma.$queryRaw`SELECT 1`);
        await waitForDependency("Redis", () => redisConnection.ping());
        requireRunning();
        instance = startInstanceHeartbeat({ role: "server" });
        if (env.WORKER_MODE === "embedded") {
          starting = startWorkerRuntime({
            embedded: true,
            signal: startup.signal,
            onFatal: (error) => {
              console.error("[server] Embedded consumer failed:", error);
              void shutdown("embedded consumer failure", 1);
            },
          });
          runtime = await starting;
        }
        requireRunning();
        for (const hook of beforeListenHooks) {
          requireRunning();
          await hook();
        }
        requireRunning();
        server = listen(() => {
          if (!startup.signal.aborted) instance?.markReady();
        });
      } catch (error) {
        console.error("[server] Startup failed:", error);
        await shutdown("startup failure", startup.signal.aborted ? 0 : 1);
      }
    },
  };
}
