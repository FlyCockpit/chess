import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { type Context, Hono, type Next } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  fetch: undefined as ((request: Request) => Response | Promise<Response>) | undefined,
  getSession: vi.fn(),
  authHandler: vi.fn(),
  withDeviceRedemptionLock: vi.fn(),
  withPasswordSignInFence: vi.fn(),
  withPasswordWriteLock: vi.fn(),
  order: [] as string[],
  mutate: vi.fn(() => ({ ok: true })),
  passwordPepper: {},
  syncPasswordPepper: vi.fn().mockResolvedValue(undefined),
  issueBootstrapTokenIfNeeded: vi.fn().mockResolvedValue({ kind: "admin_exists" }),
  stopBootstrapNoticeReminder: vi.fn(),
  adminBootstrapMarkerArgs: [] as Array<unknown[]>,
  runnerServer: {},
  runnerCreate: vi.fn(),
  runnerStop: vi.fn(async () => {}),
  onShutdown: vi.fn<(hook: () => void) => void>(),
  beforeListen: vi.fn<(hook: () => Promise<void> | void) => void>(),
  addTransportDrain: vi.fn<(drain: () => Promise<void>) => void>(),
  addPostHttpDrain: vi.fn<(drain: (budgetMs: number) => Promise<void>) => void>(),
  drainVerificationEmailDeliveries: vi.fn<(timeoutMs?: number) => Promise<boolean>>(
    async () => true,
  ),
  pendingVerificationEmailDeliveries: vi.fn(() => 0),
  drainResetEmailDeliveries: vi.fn<(timeoutMs?: number) => Promise<boolean>>(async () => true),
  pendingResetEmailDeliveries: vi.fn(() => 0),
  websocket: undefined as { server: unknown } | undefined,
  runnerBegin: vi.fn(),
  shuttingDown: false,
}));

// Import the real app/handlers without loading dotenv, starting a listener,
// background consumers, or connecting to Postgres/Redis.
vi.mock("@cockpit-chess/env/load-dotenv", () => ({}));
vi.mock("@cockpit-chess/env/server", () => ({
  env: { NODE_ENV: "development", CORS_ORIGIN: "https://app.example.test" },
  ADMIN_EMAILS: new Set(),
  FORCE_SSO: false,
}));
vi.mock("@cockpit-chess/env/shared", () => ({ env: { DATABASE_POOL_MAX: 5 } }));
vi.mock("@cockpit-chess/auth/runner-claim", async (importOriginal) => {
  const original = await importOriginal<typeof import("@cockpit-chess/auth/runner-claim")>();
  return {
    ...original,
    runnerClaimService: { begin: state.runnerBegin, poll: vi.fn(), exchange: vi.fn() },
  };
});
vi.mock("@cockpit-chess/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});
vi.mock("@cockpit-chess/auth", () => ({
  auth: { api: { getSession: state.getSession }, handler: state.authHandler },
  drainResetEmailDeliveries: state.drainResetEmailDeliveries,
  drainVerificationEmailDeliveries: state.drainVerificationEmailDeliveries,
  passwordPepper: state.passwordPepper,
  pendingResetEmailDeliveries: state.pendingResetEmailDeliveries,
  pendingVerificationEmailDeliveries: state.pendingVerificationEmailDeliveries,
}));
vi.mock("@cockpit-chess/auth/account-deletion", () => ({ isOwnerActive: async () => true }));
vi.mock("@cockpit-chess/auth/password-pepper-store", () => ({
  syncPasswordPepper: state.syncPasswordPepper,
}));
vi.mock("@cockpit-chess/auth/device-redemption-lock", () => ({
  withDeviceRedemptionLock: state.withDeviceRedemptionLock,
  CliCredentialLockBusyError: class CliCredentialLockBusyError extends Error {},
}));
vi.mock("@cockpit-chess/auth/password-sign-in-fence", () => ({
  withPasswordSignInFence: state.withPasswordSignInFence,
}));
vi.mock("@cockpit-chess/auth/password-write-lock", () => ({
  PASSWORD_WRITE_PATHS: new Set([
    "/change-password",
    "/reset-password",
    "/admin/set-user-password",
  ]),
  withPasswordWriteLock: state.withPasswordWriteLock,
}));
vi.mock("@cockpit-chess/queue", () => ({ QUEUE_NAMES: {}, redisConnection: {} }));
vi.mock("@cockpit-chess/queue/consumer-health", () => ({ hasExternalConsumer: vi.fn() }));
vi.mock("@cockpit-chess/api/lib/admin-bootstrap", () => ({
  issueBootstrapTokenIfNeeded: state.issueBootstrapTokenIfNeeded,
  stopBootstrapNoticeReminder: state.stopBootstrapNoticeReminder,
}));
vi.mock("@cockpit-chess/api/routers/index", async () => {
  const { adminProcedure } = await import("@cockpit-chess/api");
  return {
    appRouter: {
      mutate: adminProcedure.route({ method: "POST", path: "/mutate" }).handler(state.mutate),
    },
  };
});
vi.mock("@hono/node-server", () => ({
  serve: ({
    fetch,
    websocket,
  }: {
    fetch: NonNullable<typeof state.fetch>;
    websocket?: { server: unknown };
  }) => {
    state.fetch = fetch;
    state.websocket = websocket;
  },
}));
vi.mock("./lifecycle.js", () => ({
  createServerLifecycle: () => ({
    // Mirrors the real ordering: run recorded beforeListen hooks in order
    // (after dependency readiness) before admitting the listener.
    start: async (listen: () => unknown) => {
      for (const hook of beforeListenHooks) await hook();
      listen();
    },
    onShutdown: state.onShutdown,
    beforeListen: state.beforeListen,
    addTransportDrain: state.addTransportDrain,
    addPostHttpDrain: state.addPostHttpDrain,
    trackRequest: <T>(run: () => T | Promise<T>) => run(),
    isShuttingDown: () => state.shuttingDown,
  }),
}));
vi.mock("./runner-ws-runtime.js", () => ({
  createRunnerWebSocketRuntime: (options: {
    isOwnerActive: (userId: string) => Promise<boolean>;
  }) => {
    state.runnerCreate(options);
    return { server: state.runnerServer, runtime: null, stop: state.runnerStop };
  },
}));
vi.mock("./build-commit.js", () => ({ readBuildCommit: () => null }));
vi.mock("./client-ip.js", () => ({ resolveClientIp: () => "127.0.0.1" }));
vi.mock("./cli-routes.js", () => ({ mountCliRoutes: vi.fn() }));
vi.mock("./openrouter-routes.js", () => ({ mountOpenRouterRoutes: vi.fn() }));
vi.mock("./seo.js", () => ({ registerSeoRoutes: vi.fn() }));
vi.mock("./ssr-cache.js", () => ({ handleSsrRequest: vi.fn() }));
vi.mock("./rate-limit.js", () => ({
  accountExportIpLimiter: {},
  accountExportLimiter: {},
  authLimiter: {},
  credentialBurstLimiter: {},
  credentialLimiter: {},
  devicePollLimiter: {},
  openrouterLimiter: {},
  readyLimiter: {},
  rpcLimiter: {},
  runnerClaimBeginLimiter: { name: "claim-begin" },
  runnerClaimPendingIpLimiter: { name: "claim-pending-ip" },
  runnerClaimPollLimiter: { name: "claim-poll" },
  runnerClaimExchangeLimiter: { name: "claim-exchange" },
  runnerWsConnectIpLimiter: {},
  runnerWsConnectMachineLimiter: {},
  signinRecipientLimiter: {},
  setupLimiter: {},
  signupLimiter: {},
  signupRecipientLimiter: {},
  ssrLimiter: {},
  createRateLimiterMiddleware: (limiter: { name?: string }) => async (_c: Context, next: Next) => {
    if (limiter.name) state.order.push(limiter.name);
    return next();
  },
}));
vi.mock("./email-recipient-limit.js", () => ({
  EMAIL_RECIPIENT_PATHS: [],
  FORM_OR_JSON_MEDIA_TYPES: [],
  SIGNIN_RECIPIENT_PATH: "/api/auth/sign-in/email",
  SIGNUP_RECIPIENT_PATH: "/api/auth/sign-up/email",
  signinSentMail: vi.fn(),
  emailRecipientLimit: () => async (_c: Context, next: Next) => next(),
}));
vi.mock("./signup-gate.js", () => ({
  adminBootstrapMarker: (...args: unknown[]) => {
    state.adminBootstrapMarkerArgs.push(args);
    return async (_c: Context, next: Next) => next();
  },
}));
vi.mock("./signin-failure-limit.js", () => ({
  SIGNIN_FAILURE_PATH: "/api/auth/sign-in/email",
  signinFailureLimit: () => async (_c: Context, next: Next) => next(),
}));
vi.mock("./two-factor-otp-limit.js", () => ({
  TWO_FACTOR_OTP_PATH: "/api/auth/two-factor/send-otp",
  twoFactorOtpLimit: () => async (_c: Context, next: Next) => next(),
}));

let releasePepperSync!: () => void;
let notifyPepperSync!: () => void;
const pepperSyncStarted = new Promise<void>((resolve) => {
  notifyPepperSync = resolve;
});
const pepperSyncPending = new Promise<void>((resolve) => {
  releasePepperSync = resolve;
});
// The entrypoint defers pepper sync and bootstrap-token issuance to
// lifecycle.beforeListen hooks; the mocked lifecycle records them and runs
// them inside start() before the listener is admitted (as the real lifecycle
// does after its readiness waits).
const beforeListenHooks: Array<() => Promise<void> | void> = [];
state.beforeListen.mockImplementation((hook: () => Promise<void> | void) => {
  beforeListenHooks.push(hook);
});
state.syncPasswordPepper.mockImplementationOnce(() => {
  notifyPepperSync();
  return pepperSyncPending;
});
const startup = import("./index");
await Promise.race([pepperSyncStarted, startup]);
const listenerBeforePepperSyncCompleted = state.fetch;
const pepperSyncCalls = [...state.syncPasswordPepper.mock.calls];
releasePepperSync();
await startup;
const beforeListenCalls = [...state.beforeListen.mock.calls];
const bootstrapTokenCalls = [...state.issueBootstrapTokenIfNeeded.mock.calls];
const runnerCreateCalls = [...state.runnerCreate.mock.calls];
const shutdownHooks = [...state.onShutdown.mock.calls];
const transportDrains = [...state.addTransportDrain.mock.calls];
const postHttpDrains = [...state.addPostHttpDrain.mock.calls];

function request(path: string, init?: RequestInit) {
  if (!state.fetch) throw new Error("App fetch was not captured");
  return state.fetch(new Request(`https://app.example.test${path}`, init));
}

beforeEach(() => {
  vi.clearAllMocks();
  state.getSession.mockResolvedValue({
    user: { id: "admin", role: "admin", emailVerified: true, twoFactorEnabled: true },
    session: { id: "cookie-session" },
  });
  state.authHandler.mockImplementation(() => new Response("auth ok"));
  state.order.length = 0;
  state.shuttingDown = false;
  state.runnerBegin.mockResolvedValue({ claimId: "run", claimToken: "b".repeat(64) });
  state.withDeviceRedemptionLock.mockImplementation(
    async (request: Request, run: () => Promise<Response>) => {
      const body = (await request.clone().json()) as { device_code?: string };
      state.order.push(`lock:${body.device_code}`);
      const response = await run();
      state.order.push("unlock");
      return response;
    },
  );
  state.withPasswordSignInFence.mockImplementation(
    async (_request: Request, run: () => Promise<Response>) => {
      state.order.push("fence");
      const response = await run();
      state.order.push("recheck");
      return response;
    },
  );
  state.withPasswordWriteLock.mockImplementation(
    async (
      path: string,
      _request: Request,
      run: () => Promise<Response>,
      { getSession }: { getSession: (headers: Headers) => Promise<unknown> },
    ) => {
      state.order.push(`write-lock:${path}`);
      await getSession(new Headers());
      const response = await run();
      state.order.push("write-unlock");
      return response;
    },
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("awaits password pepper synchronization before listening", async () => {
  const { default: prisma } = await import("@cockpit-chess/db");
  expect(pepperSyncCalls).toEqual([[prisma, state.passwordPepper]]);
  expect(listenerBeforePepperSyncCompleted).toBeUndefined();
  expect(state.fetch).toBeDefined();
});

it("registers both DB-touching startup hooks on lifecycle.beforeListen before start", () => {
  expect(beforeListenCalls).toHaveLength(2);
  // The hooks must be registered before start() is invoked so the lifecycle
  // runs them after its readiness waits and before the listener accepts.
  expect(typeof beforeListenCalls[0]?.[0]).toBe("function");
  expect(typeof beforeListenCalls[1]?.[0]).toBe("function");
  expect(bootstrapTokenCalls).toEqual([
    [{ forceSso: false, log: expect.any(Function), warn: expect.any(Function) }],
  ]);
});

it("initializes the boot-log first-admin token at startup, wires shutdown stop, and disables SMTP adminBootstrapMarker without SMTP", () => {
  const opts = bootstrapTokenCalls[0]?.[0] as {
    log: (message: string) => void;
    warn: (message: string) => void;
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  opts.log("[bootstrap] test");
  opts.warn("[bootstrap] warn");
  expect(console.log).toHaveBeenCalledWith("[bootstrap] test");
  expect(warn).toHaveBeenCalledWith("[bootstrap] warn");

  expect(shutdownHooks).toHaveLength(1);
  shutdownHooks[0]?.[0]();
  expect(state.stopBootstrapNoticeReminder).toHaveBeenCalledOnce();

  expect(state.adminBootstrapMarkerArgs).toEqual([[expect.any(Set), { enabled: false }]]);
});

describe("production access-log and bootstrap reminder wiring", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");

  it("quiets probes and static assets only in production", async () => {
    const logStart = source.indexOf("const quietAccessLogs =");
    const logEnd = source.indexOf("\n", source.indexOf("createRequestLog(", logStart)) + 1;
    if (logStart < 0 || logEnd <= logStart) {
      throw new Error("Request logger middleware missing");
    }
    const { createRequestLog } = await import("./request-log.js");
    for (const [nodeEnv, expectedLines] of [
      ["production", 0],
      ["development", 1],
    ] as const) {
      const logged: string[] = [];
      const testApp = new Hono();
      runInNewContext(source.slice(logStart, logEnd), {
        app: testApp,
        env: { NODE_ENV: nodeEnv },
        createRequestLog: (
          _log: ((line: string) => void) | undefined,
          options?: { quietProbesAndAssets?: boolean },
        ) => createRequestLog((line) => logged.push(line), options),
      });
      testApp.get("/health", (c) => c.json({ ok: true }));
      const res = await testApp.request("/health");
      expect(res.status).toBe(200);
      expect(logged).toHaveLength(expectedLines);
    }
  });

  it("skips bootstrap token issuance once shutdown has already begun", async () => {
    const bootStart = source.indexOf("lifecycle.beforeListen(async () => {");
    const bootEnd = source.indexOf("\n});", bootStart) + "\n});".length;
    if (bootStart < 0 || bootEnd <= bootStart) {
      throw new Error("Bootstrap token initialization missing");
    }
    const issueBootstrapTokenIfNeeded = vi.fn(async () => ({ kind: "admin_exists" as const }));
    await runInNewContext(`(async () => {\n${source.slice(bootStart, bootEnd)}\n})()`, {
      FORCE_SSO: false,
      lifecycle: { isShuttingDown: () => true, beforeListen: () => {} },
      issueBootstrapTokenIfNeeded,
      console: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    expect(issueBootstrapTokenIfNeeded).not.toHaveBeenCalled();
  });
});

it("enforces private/no-store on the real app's readiness failure and health responses", async () => {
  const { default: prisma } = await import("@cockpit-chess/db");
  vi.mocked(prisma.$queryRaw).mockRejectedValueOnce(new Error("disposable readiness outage"));
  const unavailable = await request("/ready");
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("cache-control")).toBe("private, no-store");
  state.shuttingDown = true;
  const draining = await request("/ready");
  expect(draining.status).toBe(503);
  expect(draining.headers.get("cache-control")).toBe("private, no-store");
  const healthy = await request("/health");
  expect(healthy.status).toBe(200);
  expect(healthy.headers.get("cache-control")).toBe("private, no-store");
});

it("protects the real app's early global body rejection and auth Set-Cookie", async () => {
  const oversized = await request("/api/auth/get-session", {
    method: "POST",
    headers: { "content-length": String(11 * 1024 * 1024) },
    body: "fixture",
  });
  expect(oversized.status).toBe(413);
  expect(oversized.headers.get("cache-control")).toBe("private, no-store");
  expect(state.authHandler).not.toHaveBeenCalled();
  state.authHandler.mockImplementation(
    () =>
      new Response("auth ok", {
        headers: { "Set-Cookie": "fixture=test; HttpOnly", "Cache-Control": "public, max-age=600" },
      }),
  );
  const session = await request("/api/auth/get-session");
  expect(session.status).toBe(200);
  expect(session.headers.get("cache-control")).toBe("private, no-store");
});

it("registers the runner upgrade adapter and drain with the authoritative deletion fence", async () => {
  const { isOwnerActive } = await import("@cockpit-chess/auth/account-deletion");
  expect(runnerCreateCalls).toEqual([[{ isOwnerActive }]]);
  expect(state.websocket).toEqual({ server: state.runnerServer });
  expect(transportDrains).toHaveLength(1);
  await transportDrains[0]?.[0]();
  expect(state.runnerStop).toHaveBeenCalledOnce();
  const response = await request("/api/cli/runner/ws", {
    headers: { Upgrade: "websocket", Authorization: "Bearer runner-fixture" },
  });
  expect(response.status).toBe(503);
});

it("mounts the dedicated claim budget and body bound before the general body middleware", async () => {
  const proof = "a".repeat(64);
  const accepted = await request("/api/cli/runner/begin", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof }),
  });
  expect(accepted.status).toBe(200);
  expect(state.runnerBegin).toHaveBeenCalledExactlyOnceWith({ proof });
  expect(state.order).toEqual(["claim-begin", "claim-pending-ip"]);
  const oversized = await request("/api/cli/runner/begin", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(11 * 1024 * 1024) },
    body: JSON.stringify({ proof }),
  });
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toEqual({ error: "BAD_REQUEST" });
  expect(state.runnerBegin).toHaveBeenCalledOnce();
});

describe.each(["/rpc", "/api-reference"])(
  "%s cookie CSRF protection without CORS_ORIGIN",
  (prefix) => {
    function mutation(format: string, csrf?: string): RequestInit {
      const headers = new Headers({
        cookie: "better-auth.session_token=test-session",
        origin: "https://hostile.example.test",
      });
      if (csrf) headers.set("x-csrf-token", csrf);
      const input = { published: true };
      if (format === "multipart") {
        const body = new FormData();
        body.set("data", JSON.stringify({ json: input }));
        return { method: "POST", headers, body };
      }
      headers.set("content-type", "application/json");
      return {
        method: "POST",
        headers,
        body: JSON.stringify(prefix === "/rpc" ? { json: input } : input),
      };
    }

    it.each(["multipart", "JSON"])(
      "rejects forged %s requests before any procedure runs",
      async (format) => {
        const res = await request(`${prefix}/mutate`, mutation(format));

        expect(res.status).toBe(403);
        expect(state.mutate).not.toHaveBeenCalled();
      },
    );

    it("rejects an incorrect header", async () => {
      const res = await request(`${prefix}/mutate`, mutation("JSON", "incorrect"));

      expect(res.status).toBe(403);
      expect(state.mutate).not.toHaveBeenCalled();
    });

    it.each(["multipart", "JSON"])("allows header-bearing %s requests", async (format) => {
      const res = await request(`${prefix}/mutate`, mutation(format, "orpc"));

      expect(res.status).toBe(200);
      expect(state.mutate).toHaveBeenCalledOnce();
    });
  },
);

describe("cookie RPC batches", () => {
  function batch(csrf?: string, innerCsrf?: string): RequestInit {
    return {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orpc-batch": "buffered",
        cookie: "better-auth.session_token=test-session",
        ...(csrf ? { "x-csrf-token": csrf } : {}),
      },
      body: JSON.stringify(
        [1, 2].map(() => ({
          url: "https://app.example.test/rpc/mutate",
          body: { json: { published: true } },
          headers: innerCsrf ? { "x-csrf-token": innerCsrf } : {},
        })),
      ),
    };
  }

  it("accepts the web client's CSRF header on a batch envelope", async () => {
    const res = await request("/rpc/__batch__", batch("orpc"));

    expect(res.status).toBe(207);
    expect(await res.json()).toEqual([
      expect.objectContaining({ status: 200 }),
      expect.objectContaining({ status: 200 }),
    ]);
    expect(state.mutate).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, "orpc"])(
    "rejects a batch without an envelope header (inner header %s)",
    async (innerCsrf) => {
      const res = await request("/rpc/__batch__", batch(undefined, innerCsrf));

      expect(res.status).toBe(207);
      expect(await res.json()).toEqual([
        expect.objectContaining({ status: 403 }),
        expect.objectContaining({ status: 403 }),
      ]);
      expect(state.mutate).not.toHaveBeenCalled();
    },
  );
});

describe("busy owner actions", () => {
  it.each(["/rpc", "/api-reference"])(
    "%s answers a bounded owner-lock wait that ran out with 503 busy and Retry-After, never 500",
    async (prefix) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { CliCredentialLockBusyError } = await import(
        "@cockpit-chess/auth/device-redemption-lock"
      );
      state.mutate.mockImplementationOnce(() => {
        throw Object.assign(new CliCredentialLockBusyError(), { message: "lock-detail-sentinel" });
      });
      const res = await request(`${prefix}/mutate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "better-auth.session_token=test-session",
          "x-csrf-token": "orpc",
        },
        body: JSON.stringify(prefix === "/rpc" ? { json: { published: true } } : {}),
      });
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("2");
      const body = await res.json();
      expect(JSON.stringify(body)).toContain('"reason":"busy"');
      expect(JSON.stringify(body)).not.toContain("lock-detail-sentinel");
    },
  );
});

describe("request logging", () => {
  it.each([
    [
      "/api/auth/reset-password/PATH_SENTINEL?callbackURL=QUERY_SENTINEL",
      "/api/auth/reset-password/[redacted]",
    ],
    ["/api/auth/verify-email?token=TOKEN_SENTINEL", "/api/auth/verify-email"],
    [
      "/api/auth/callback/provider?code=CODE_SENTINEL&state=STATE_SENTINEL",
      "/api/auth/callback/provider",
    ],
  ])("omits credentials on success and onError for %s", async (path, label) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await request(path)).status).toBe(200);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`GET ${label} 200 `));

    state.authHandler.mockImplementation(() => {
      throw new Error("Synthetic auth failure");
    });
    expect((await request(path)).status).toBe(500);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(`Unhandled error on GET ${label}:`),
      expect.stringContaining("Synthetic auth failure"),
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`GET ${label} 500 `));
    const output = JSON.stringify([vi.mocked(console.log).mock.calls, error.mock.calls]);
    expect(output).not.toContain("SENTINEL");
  });
});

describe("/api/auth device-token redemption", () => {
  it("runs the token POST inside the CLI-credential lock, body intact and Authorization stripped", async () => {
    state.authHandler.mockImplementation(async (request: Request) => {
      state.order.push("handler");
      return Response.json({
        body: await request.json(),
        authorization: request.headers.get("authorization"),
      });
    });
    const body = { device_code: "dc-1", client_id: "cockpit-chess-cli" };

    const res = await request("/api/auth/device/token", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer untrusted" },
      body: JSON.stringify(body),
    });

    expect(await res.json()).toEqual({ body, authorization: null });
    expect(state.order).toEqual(["lock:dc-1", "handler", "unlock"]);
    expect(state.withDeviceRedemptionLock).toHaveBeenCalledOnce();
  });

  it.each([
    ["GET", "/api/auth/device/token"],
    ["POST", "/api/auth/sign-in/email"],
    ["POST", "/api/auth/device/code"],
  ])("never takes the lock for %s %s", async (method, path) => {
    const res = await request(path, {
      method,
      ...(method === "POST"
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify({}) }
        : {}),
    });

    expect(await res.text()).toBe("auth ok");
    expect(state.authHandler).toHaveBeenCalledOnce();
    expect(state.withDeviceRedemptionLock).not.toHaveBeenCalled();
  });
});

describe("/api/auth password sign-in", () => {
  it("runs the sign-in POST inside the credential fence, body intact and Authorization stripped", async () => {
    state.authHandler.mockImplementation(async (request: Request) => {
      state.order.push("handler");
      return Response.json({
        body: await request.json(),
        authorization: request.headers.get("authorization"),
      });
    });
    const body = { email: "a@example.test", password: "correct horse battery" };

    const res = await request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer untrusted" },
      body: JSON.stringify(body),
    });

    expect(await res.json()).toEqual({ body, authorization: null });
    expect(state.order).toEqual(["fence", "handler", "recheck"]);
    const [fenced] = state.withPasswordSignInFence.mock.calls[0] as [Request];
    expect(fenced.headers.get("authorization")).toBeNull();
  });

  it.each([
    ["POST", "/api/auth/sign-up/email"],
    ["POST", "/api/auth/two-factor/verify-totp"],
    ["POST", "/api/auth/device/token"],
  ])("never fences %s %s", async (method, path) => {
    await request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: "dc-1" }),
    });

    expect(state.authHandler).toHaveBeenCalledOnce();
    expect(state.withPasswordSignInFence).not.toHaveBeenCalled();
  });
});

describe("/api/auth password writes", () => {
  it.each(["/change-password", "/reset-password"])(
    "runs POST /api/auth%s inside the password-write lock, body intact and Authorization stripped",
    async (path) => {
      state.authHandler.mockImplementation(async (request: Request) => {
        state.order.push("handler");
        return Response.json({
          body: await request.json(),
          authorization: request.headers.get("authorization"),
        });
      });
      const body = { newPassword: "a-new-password-123", token: "t", userId: "u1" };

      const res = await request(`/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer untrusted" },
        body: JSON.stringify(body),
      });

      expect(await res.json()).toEqual({ body, authorization: null });
      expect(state.order).toEqual([`write-lock:${path}`, "handler", "write-unlock"]);
      const [, locked] = state.withPasswordWriteLock.mock.calls[0] as [string, Request];
      expect(locked.headers.get("authorization")).toBeNull();
      // The session lookup it is given is Better-Auth's.
      expect(state.getSession).toHaveBeenCalled();
    },
  );

  it.each([
    ["POST", "/api/auth/sign-in/email"],
    ["POST", "/api/auth/two-factor/disable"],
    ["GET", "/api/auth/reset-password/tok"],
    ["POST", "/api/auth/request-password-reset"],
  ])("never takes the password-write lock for %s %s", async (method, path) => {
    await request(path, {
      method,
      ...(method === "POST"
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify({}) }
        : {}),
    });
    expect(state.authHandler).toHaveBeenCalledOnce();
    expect(state.withPasswordWriteLock).not.toHaveBeenCalled();
  });
});

it("refuses admin plugin OPTIONS before configured CORS can answer preflight", async () => {
  const response = await request("/api/auth/admin/impersonate-user", {
    method: "OPTIONS",
    headers: { origin: "https://app.example.test", "access-control-request-method": "POST" },
  });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
  expect(state.authHandler).not.toHaveBeenCalled();
});

it("keeps CORS preflight on supported non-admin surfaces", async () => {
  const response = await request("/api/auth/sign-in/email", {
    method: "OPTIONS",
    headers: { origin: "https://app.example.test", "access-control-request-method": "POST" },
  });
  expect(response.status).toBe(204);
  expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example.test");
});

it("blocks the HTTP admin password-reset surface before the handler or password lock", async () => {
  const response = await request("/api/auth/admin/set-user-password", { method: "POST" });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
  expect(state.authHandler).not.toHaveBeenCalled();
  expect(state.withPasswordWriteLock).not.toHaveBeenCalled();
});

it("registers verification email drain on post-HTTP shutdown and logs sanitized incomplete warnings", async () => {
  expect(postHttpDrains).toHaveLength(1);
  const drainHook = postHttpDrains[0]?.[0];
  expect(drainHook).toBeTypeOf("function");

  state.drainVerificationEmailDeliveries.mockResolvedValueOnce(false);
  state.pendingVerificationEmailDeliveries.mockReturnValueOnce(2);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await drainHook?.(1_500);
    expect(state.drainVerificationEmailDeliveries).toHaveBeenCalledWith(1_500);
    expect(state.drainResetEmailDeliveries).toHaveBeenCalledWith(1_500);
    expect(warn).toHaveBeenCalledOnce();
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain("1500ms");
    expect(message).toContain("2 in flight");
  } finally {
    warn.mockRestore();
  }
});

it("drains reset email deliveries on post-HTTP shutdown and warns with the in-flight count on timeout", async () => {
  const drainHook = postHttpDrains[0]?.[0];
  expect(drainHook).toBeTypeOf("function");

  state.drainResetEmailDeliveries.mockResolvedValueOnce(false);
  state.pendingResetEmailDeliveries.mockReturnValueOnce(3);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await drainHook?.(1_500);
    expect(state.drainResetEmailDeliveries).toHaveBeenCalledWith(1_500);
    expect(warn).toHaveBeenCalledOnce();
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain("Reset email drain incomplete");
    expect(message).toContain("1500ms");
    expect(message).toContain("3 in flight");
  } finally {
    warn.mockRestore();
  }
});

it("starts both auth email drains in parallel on the shared post-HTTP budget", async () => {
  const drainHook = postHttpDrains[0]?.[0];
  expect(drainHook).toBeTypeOf("function");

  // Block the verification drain on a deferred promise while the reset drain
  // settles immediately. Parallel start means the reset drain is invoked (and
  // may finish) while verification is still stalled, instead of only
  // beginning after verification has consumed the whole budget.
  let releaseVerification!: () => void;
  const verificationBlocked = new Promise<boolean>((resolve) => {
    releaseVerification = () => resolve(true);
  });
  let resetDrainInvoked = false;
  state.drainVerificationEmailDeliveries.mockImplementationOnce(() => verificationBlocked);
  state.drainResetEmailDeliveries.mockImplementationOnce(() => {
    resetDrainInvoked = true;
    return Promise.resolve(true);
  });

  let hookSettled = false;
  const drainHookPromise = drainHook?.(1_500);
  if (!drainHookPromise) throw new Error("post-HTTP drain hook was not captured");
  const hook = drainHookPromise.finally(() => {
    hookSettled = true;
  });

  expect(state.drainVerificationEmailDeliveries).toHaveBeenCalledWith(1_500);
  expect(state.drainResetEmailDeliveries).toHaveBeenCalledWith(1_500);
  expect(resetDrainInvoked).toBe(true);
  // The hook must stay pending until BOTH drains settle, so shutdown cannot
  // finish while a stalled dispatcher still holds in-flight mail.
  await Promise.resolve();
  expect(hookSettled).toBe(false);

  releaseVerification();
  await expect(hook).resolves.toBeUndefined();
  expect(hookSettled).toBe(true);
});

it("warns independently for each stalled drain without either short-circuiting the other", async () => {
  const drainHook = postHttpDrains[0]?.[0];
  expect(drainHook).toBeTypeOf("function");

  state.drainVerificationEmailDeliveries.mockResolvedValueOnce(false);
  state.pendingVerificationEmailDeliveries.mockReturnValueOnce(1);
  state.drainResetEmailDeliveries.mockResolvedValueOnce(false);
  state.pendingResetEmailDeliveries.mockReturnValueOnce(4);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await drainHook?.(1_500);
    expect(warn).toHaveBeenCalledTimes(2);
    const [verificationMessage, resetMessage] = warn.mock.calls.map((call) => String(call[0]));
    expect(verificationMessage).toContain("Verification email drain incomplete");
    expect(verificationMessage).toContain("1500ms");
    expect(verificationMessage).toContain("1 in flight");
    expect(resetMessage).toContain("Reset email drain incomplete");
    expect(resetMessage).toContain("1500ms");
    expect(resetMessage).toContain("4 in flight");
  } finally {
    warn.mockRestore();
  }
});
