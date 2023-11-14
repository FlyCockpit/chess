// Load repo-root `.env` before any `@cockpit-chess/env/*` validation (and before
// packages that import it: auth, db, api). Must stay the first import.
import "@cockpit-chess/env/load-dotenv";

import { createHash } from "node:crypto";
import {
  type Context as ApiContext,
  type CredentialKind,
  createContext,
} from "@cockpit-chess/api/context";
import {
  issueBootstrapTokenIfNeeded,
  stopBootstrapNoticeReminder,
} from "@cockpit-chess/api/lib/admin-bootstrap";
import { retryableBusyInterceptor } from "@cockpit-chess/api/lib/owner-busy";
import { appRouter } from "@cockpit-chess/api/routers/index";
import {
  auth,
  drainResetEmailDeliveries,
  drainVerificationEmailDeliveries,
  passwordPepper,
  pendingResetEmailDeliveries,
  pendingVerificationEmailDeliveries,
  type Session,
} from "@cockpit-chess/auth";
import { isOwnerActive } from "@cockpit-chess/auth/account-deletion";
import { withDeviceRedemptionLock } from "@cockpit-chess/auth/device-redemption-lock";
import { syncPasswordPepper } from "@cockpit-chess/auth/password-pepper-store";
import { withPasswordSignInFence } from "@cockpit-chess/auth/password-sign-in-fence";
import {
  PASSWORD_WRITE_PATHS,
  withPasswordWriteLock,
} from "@cockpit-chess/auth/password-write-lock";
import { ORPC_BATCH_MAX_SIZE } from "@cockpit-chess/config/orpc-batch";
import { THEME_INIT_SCRIPT } from "@cockpit-chess/config/theme-init";
import prisma from "@cockpit-chess/db";
import { ADMIN_EMAILS, env, FORCE_SSO } from "@cockpit-chess/env/server";
import { QUEUE_NAMES, redisConnection } from "@cockpit-chess/queue";
import { hasExternalConsumer } from "@cockpit-chess/queue/consumer-health";
import { serve } from "@hono/node-server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { OpenAPIReferencePlugin } from "@orpc/openapi/plugins";
import { ORPCError, onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import {
  BatchHandlerPlugin,
  ResponseHeadersPlugin,
  SimpleCsrfProtectionHandlerPlugin,
} from "@orpc/server/plugins";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { every } from "hono/combine";
import { cors } from "hono/cors";
import { ACCOUNT_EXPORT_PATH, mountAccountExportRoutes } from "./account-export-routes.js";
import { apiReferenceAdminGate } from "./api-reference-admin-gate.js";
import { betterAuthAdminGate } from "./better-auth-admin-gate.js";
import { readBuildCommit } from "./build-commit.js";
import { mountCacheControl } from "./cache-control.js";
import { mountCliRoutes } from "./cli-routes.js";
import { resolveClientIp } from "./client-ip.js";
import { CORS_ALLOW_HEADERS, CORS_EXPOSE_HEADERS } from "./cors-headers.js";
import {
  EMAIL_RECIPIENT_PATHS,
  emailRecipientLimit,
  FORM_OR_JSON_MEDIA_TYPES,
  SIGNIN_RECIPIENT_PATH,
  SIGNUP_RECIPIENT_PATH,
  signinSentMail,
} from "./email-recipient-limit.js";
import { expectedIdentity } from "./expected-identity.js";
import { createServerLifecycle, withTimeout } from "./lifecycle.js";
import {
  LOCALE_MODULEPRELOAD_HEADER,
  loadLocaleModulePreloads,
  resolveLocaleModulePreload,
} from "./locale-modulepreload.js";
import { mountOpenRouterRoutes } from "./openrouter-routes.js";
import {
  accountExportIpLimiter,
  accountExportLimiter,
  authLimiter,
  createRateLimiterMiddleware,
  credentialBurstLimiter,
  credentialLimiter,
  devicePollLimiter,
  openrouterLimiter,
  readyLimiter,
  rpcLimiter,
  runnerClaimBeginLimiter,
  runnerClaimExchangeLimiter,
  runnerClaimPendingIpLimiter,
  runnerClaimPollLimiter,
  runnerWsConnectIpLimiter,
  runnerWsConnectMachineLimiter,
  signinRecipientLimiter,
  signupLimiter,
  signupRecipientLimiter,
  ssrLimiter,
} from "./rate-limit.js";
import { createRequestLog, sanitizedRequestPath } from "./request-log.js";
import { mountRunnerClaimRoutes } from "./runner-claim.js";
import { mountRunnerWsRoutes } from "./runner-ws-routes.js";
import { createRunnerWebSocketRuntime } from "./runner-ws-runtime.js";
import { mountSecurityHeaders } from "./security-headers.js";
import { registerSeoRoutes } from "./seo.js";
import { sessionMiddleware } from "./session-middleware.js";
import { mountSetupRoutes } from "./setup-routes.js";
import { SIGNIN_FAILURE_PATH, signinFailureLimit } from "./signin-failure-limit.js";
import { adminBootstrapMarker } from "./signup-gate.js";
import { handleSsrRequest } from "./ssr-cache.js";
import { TWO_FACTOR_OTP_PATH, twoFactorOtpLimit } from "./two-factor-otp-limit.js";

// ---------------------------------------------------------------------------
// Startup guards
// ---------------------------------------------------------------------------

// Reject wildcard CORS origin — it disables credential support and effectively
// opens the API to any website. Fail hard at startup so the misconfiguration
// is caught immediately in staging/CI, not silently in production.
if (env.CORS_ORIGIN === "*") {
  console.error(
    "[server] FATAL: CORS_ORIGIN must not be '*'. Set it to the exact origin of your frontend (e.g. https://app.example.com).",
  );
  process.exit(1);
}

// Non-production banner. NODE_ENV defaults to "development" (see
// packages/env/src/vars/shared.ts), which silently weakens several guards for
// anyone running the server by hand outside Docker — where NODE_ENV is often
// simply unset. Say so loudly at boot, naming what is weaker.
if (process.env.NODE_ENV !== "production") {
  console.warn(
    "[server] ══════════════════════════════════════════════════════════════\n" +
      `[server] NON-PRODUCTION MODE (NODE_ENV=${process.env.NODE_ENV ?? "unset → development"}) — guards weakened:\n` +
      "[server] cookies not Secure · /api-reference public · weak secrets warn-only · http:// URLs allowed\n" +
      "[server] Never expose this process publicly or use production data.\n" +
      "[server] ══════════════════════════════════════════════════════════════",
  );
}

// ---------------------------------------------------------------------------
// App + global middleware
// ---------------------------------------------------------------------------

type AppVariables = {
  requestId: string;
  session: Session | null;
  /** Set only on the CLI surface (/api/cli/*) — see cli-session.ts. */
  credential?: CredentialKind;
};

const app = new Hono<{ Variables: AppVariables }>();
mountCacheControl(app);

// Security headers apply to every response. Browser connections use the app
// origin and, when configured, the explicit frontend origin.
const cspConnectSrc = ["'self'", ...(env.CORS_ORIGIN ? [env.CORS_ORIGIN] : [])];

// CSP hash authorizing the inlined anti-FOUC theme bootstrap (THEME_INIT_SCRIPT,
// injected into <head> by apps/web/src/routes/__root.tsx). Computed from the
// shared string at startup, so it can never drift from the inlined content. An
// inline script needs a nonce or hash to run under `script-src 'self' 'nonce-…'`;
// this static bootstrap can't carry a per-request nonce, so it uses a hash.
const themeInitCspHash = `'sha256-${createHash("sha256").update(THEME_INIT_SCRIPT).digest("base64")}'`;
mountSecurityHeaders(app, { cspConnectSrc, themeInitCspHash });

// Request-ID — attach a short random ID to every request for log correlation.
// The ID is stored in `c.var.requestId` and included in the logger output.
app.use("/*", async (c, next) => {
  const id = crypto.randomUUID().slice(0, 8);
  c.set("requestId", id);
  await next();
});

// Log route and timing without copying auth credentials into access logs.
// In production, omit successful health/readiness probes and static assets so
// startup notices (such as `[bootstrap]`) stay visible in short container log
// views. See request-log.ts.
const quietAccessLogs = env.NODE_ENV === "production";
app.use("/*", createRequestLog(undefined, { quietProbesAndAssets: quietAccessLogs }));

// Catch any uncaught error from a route/middleware so admins get a stack
// trace + request context in the logs instead of an opaque 500 in the client.
app.onError((err, c) => {
  const reqId = c.get("requestId") ?? "-";
  console.error(
    `[server] [${reqId}] Unhandled error on ${c.req.method} ${sanitizedRequestPath(c.req.url)}:`,
    err instanceof Error ? (err.stack ?? err.message) : err,
  );
  return c.json({ error: "Something didn't work on our end. Try again in a moment." }, 500);
});

// SETUP_KEY first-admin bootstrap (`pnpm deploy:generate-admin`). 404 unless
// SETUP_KEY is set; refuses once an admin exists; the key is the only
// credential it reads. Mounted here — after request id + logging, before the
// global body limit and CORS — so neither can answer for it: an unset key
// 404s every method (preflights included), and every request is limited and
// audited by the route itself. See setup-routes.ts.
mountSetupRoutes(app, { setupKey: env.SETUP_KEY, passwordSignInEnabled: !FORCE_SSO });

// Dedicated proof endpoints enforce their smaller stream and deadline bounds first.
mountRunnerClaimRoutes(app, {
  budgets: {
    begin: every(
      createRateLimiterMiddleware(runnerClaimBeginLimiter, {
        failClosed: true,
        resolveKey: resolveClientIp,
      }),
      createRateLimiterMiddleware(runnerClaimPendingIpLimiter, {
        failClosed: true,
        resolveKey: resolveClientIp,
      }),
    ),
    poll: createRateLimiterMiddleware(runnerClaimPollLimiter, {
      failClosed: true,
      resolveKey: resolveClientIp,
    }),
    exchange: createRateLimiterMiddleware(runnerClaimExchangeLimiter, {
      failClosed: true,
      resolveKey: resolveClientIp,
    }),
  },
});

// Body-limit — reject oversized payloads early (before JSON parsing) to
// prevent memory exhaustion. 10 MB covers archive imports and large form
// payloads; individual routes can override with a tighter limit if needed.
app.use(
  "/*",
  bodyLimit({
    maxSize: 10 * 1024 * 1024, // 10 MB
    onError: (c) => c.json({ error: "Request is too large. Try sending a smaller payload." }, 413),
  }),
);

// Shared oRPC error logger. Skips expected client errors (4xx ORPCErrors like
// UNAUTHORIZED / NOT_FOUND / METHOD_NOT_SUPPORTED) so logs only contain real
// problems. Transient 5xx codes (502/503/504 — usually upstream infra blipping)
// log at warn so they don't pollute error dashboards alongside genuine bugs.
function logOrpcError(error: unknown) {
  if (error instanceof ORPCError && error.status < 500) {
    return;
  }
  const isTransient5xx = error instanceof ORPCError && error.status > 500;
  const log = isTransient5xx ? console.warn : console.error;
  if (error instanceof Error) {
    log(`[orpc] ${error.name}: ${error.message}`, error.stack);
  } else {
    log("[orpc] Unknown error:", error);
  }
}
// Unsupported admin methods must not be acknowledged as usable by CORS.
// The gate refuses OPTIONS before session lookup, so preflight adds no DB work.
app.options("/api/auth/admin/*", betterAuthAdminGate);

if (env.CORS_ORIGIN) {
  app.use(
    "/*",
    cors({
      origin: env.CORS_ORIGIN,
      allowMethods: ["GET", "POST", "OPTIONS"],
      // Adding a header the client sets? It must go in CORS_ALLOW_HEADERS or
      // the preflight fails and the request never leaves the browser — a
      // failure mode invisible in local dev. See cors-headers.ts.
      allowHeaders: [...CORS_ALLOW_HEADERS],
      // Lets the web app say when a rate-limited action may be retried.
      exposeHeaders: [...CORS_EXPOSE_HEADERS],
      credentials: true,
    }),
  );
}

// Liveness probe — answers whether this Node process can serve HTTP. Keep this
// independent of external services so orchestrators do not restart healthy app
// containers during a transient Postgres/Redis failover.
app.get("/health", (c) => c.json({ ok: true }));

// Readiness probe — checks dependencies for deploy gates and manual diagnosis.
// Rate-limited (unlike /health) because it touches Postgres and Redis on every
// call, so an unthrottled public probe is a cheap way to load the datastores.
// Fail-open: an orchestrator must still be able to read readiness during a
// Redis blip, which is exactly when it matters most.
//
// Its OWN bucket, not a remount of `rpcLimiter`: readiness and app traffic are
// exactly the two things that must stay independent during an incident.
const lifecycle = createServerLifecycle();
lifecycle.onShutdown(() => stopBootstrapNoticeReminder());
const commit = readBuildCommit();

// The drain answer comes BEFORE the limiter, and must stay there. During a
// rolling deploy the load balancer polls readiness about once a second and the
// only correct reply is 503 "draining" — but a limiter placed first will start
// answering 429 partway through the drain window, which an orchestrator reads
// as "probe failed for an unknown reason", not as "stop sending me traffic".
// The check is a boolean read of process state: it touches neither Postgres nor
// Redis, so it costs nothing to serve unthrottled and there is nothing here for
// a limiter to protect. Everything past this point does hit the datastores, and
// that is what `readyLimiter` still guards.
app.use("/ready", async (c, next) => {
  if (lifecycle.isShuttingDown()) {
    return c.json({ ok: false, commit, checks: { shuttingDown: true } }, 503);
  }
  await next();
});
app.use("/ready", createRateLimiterMiddleware(readyLimiter));
app.get("/ready", async (c) => {
  const checks = {
    postgres: false,
    redis: false,
    workers: false,
  };
  try {
    await withTimeout(prisma.$queryRaw`SELECT 1`, 3000, "postgres readiness check");
    checks.postgres = true;

    await withTimeout(redisConnection.ping(), 3000, "redis readiness check");
    checks.redis = true;
    checks.workers =
      env.WORKER_MODE === "embedded"
        ? lifecycle.isWorkerReady()
        : await withTimeout(
            hasExternalConsumer(redisConnection, Object.values(QUEUE_NAMES)),
            3000,
            "consumer readiness check",
          );
    if (!checks.workers) return c.json({ ok: false, commit, checks }, 503);

    return c.json({ ok: true, commit, checks });
  } catch {
    return c.json({ ok: false, commit, checks }, 503);
  }
});

// SEO / discoverability: /robots.txt, /sitemap.xml, /llms.txt. Registered here
// — before the static-asset middleware and the SSR catch-all below — so the
// `/$lang/...` router never swallows them and returns the SPA HTML shell.
registerSeoRoutes(app);

// ADMIN_EMAILS bootstrap marker (see signup-gate.ts). Pass-through by design:
// it marks member requests for admin promotion but NEVER rejects, so member
// and non-member addresses are indistinguishable at this layer.
//
// SIGNUP_ENABLED=false is enforced SOLELY by the auth database hook
// (packages/auth/src/index.ts), which throws for every user creation outside
// an allowed mode. An earlier revision additionally rejected non-members here
// with an immediate 403 while members proceeded into Better-Auth — the
// immediate-403 vs Better-Auth-processing split (shape + timing) revealed
// which emails are admins, so it was removed. SSO/JIT creation is likewise
// blocked in that hook; existing SSO users can still sign in because no user
// is created for them. Do NOT re-add an email-based early reject here.
// Only active when SMTP is configured: without SMTP an email/password signup
// cannot complete email verification, and leaving the marker on would let an
// unauthenticated caller who knows an ADMIN_EMAILS address pre-create an
// unverified admin row and purge the boot-log `[bootstrap]` token.
app.use(
  "/api/auth/sign-up/email",
  adminBootstrapMarker(ADMIN_EMAILS, { enabled: Boolean(env.SMTP_HOST && env.SMTP_FROM) }),
);

// Signup-specific rate limiter — stricter than the general auth limiter.
// Must be mounted BEFORE the general authLimiter so signup traffic is throttled
// at the tighter limit first.
app.use("/api/auth/sign-up/*", createRateLimiterMiddleware(signupLimiter, { failClosed: true }));

// `get-session` is a benign, cookie-authenticated read that the SPA polls on
// navigation/focus — many calls per minute under normal use. It must NOT be
// subject to the strict credential-stuffing limiter below: at 10/60s with a
// 15-minute block, normal polling locks legitimate users out, and because
// sign-in/sign-up share the /api/auth/* bucket, it blocks those too (a fresh
// user hits "Too many attempts" on their very first signup). Give it the
// general RPC ceiling instead. Mounted BEFORE the strict limiter.
app.use("/api/auth/get-session", createRateLimiterMiddleware(rpcLimiter));

// `cockpit-chess login` polls the device-token endpoint every few seconds; it gets
// its own bucket and is excluded from the strict limiter below, exactly like
// get-session. Fail-closed like the limiter it replaces: this endpoint issues
// sessions. See `devicePollLimiter`.
const DEVICE_POLL_PATH = "/api/auth/device/token";
app.use(DEVICE_POLL_PATH, createRateLimiterMiddleware(devicePollLimiter, { failClosed: true }));

// Credential endpoints — the tight bucket. Sign-in and 2FA verification are
// the only routes where an attacker's guess is worth something, so they get a
// much smaller budget than the rest of the auth surface. Mounted BEFORE the
// general limiter, which still applies as a second layer.
//
// Keeping this separate is what lets the general limiter below be generous:
// these limiters key on client IP, and an office or mobile carrier shares one,
// so a single tight limit across all of /api/auth/* would lock a shared
// network out of password reset and email verification — exactly what a user
// who just failed to sign in needs next.
// TWO windows on the same routes. The 60-second bucket bounds sustained
// guessing; the 10-second one bounds a burst, which is the shape credential
// stuffing actually has — 10/60s on its own happily permits ten guesses inside
// one second. Better-Auth's built-in limiter carried a 3-per-10s rule and we
// disable it (its key degenerates to one shared bucket behind a two-hop proxy;
// see packages/auth/src/index.ts), so this is what replaces that rule rather
// than dropping it.
for (const path of ["/api/auth/sign-in/*", "/api/auth/two-factor/*"]) {
  app.use(path, createRateLimiterMiddleware(credentialBurstLimiter, { failClosed: true }));
  app.use(path, createRateLimiterMiddleware(credentialLimiter, { failClosed: true }));
}

// Two-factor OTP resends, capped per CHALLENGE. Mounted here so it runs after
// the fail-closed IP-keyed pair above — its own key is a cookie, i.e.
// caller-supplied, and must sit behind something coarser. See
// `twoFactorOtpLimiter` for why Better-Auth leaves this endpoint uncapped and
// why the key is the challenge rather than the recipient.
app.use(TWO_FACTOR_OTP_PATH, twoFactorOtpLimit());

// Rate limit the remaining auth endpoints, EXCEPT get-session (handled above).
// Must be mounted BEFORE the auth handler so every auth request is throttled.
app.use("/api/auth/*", async (c, next) => {
  if (c.req.path.endsWith("/get-session") || c.req.path === DEVICE_POLL_PATH) return next();
  return createRateLimiterMiddleware(authLimiter, { failClosed: true })(c, next);
});

// Per-RECIPIENT cap on the anonymous endpoints that mail a caller-supplied
// address. Mounted AFTER the IP limiter above (which is the fail-closed
// security control) because this is the anti-abuse layer on top: the IP
// limiter bounds one caller, this bounds one mailbox, and rotating IPs defeat
// only the former. See email-recipient-limit.ts.
for (const path of EMAIL_RECIPIENT_PATHS) {
  app.use(path, emailRecipientLimit());
}
// Signup mails a caller-supplied address too, and `signupLimiter` above is
// IP-keyed — the exact control rotating IPs defeat. Its own bucket and budget:
// see signupRecipientLimiter. Mounted here, so it runs AFTER the ADMIN_EMAILS
// bootstrap marker and signupLimiter: a request rejected by those never
// reaches this limiter and so never spends a point from the recipient's
// budget. (SIGNUP_ENABLED=false rejections happen downstream in the auth
// database hook, so blocked signups DO reach this limiter — same as any other
// request Better-Auth itself rejects.)
// `/sign-up/email` is the one route that widens Better-Auth's global
// JSON-only `allowedMediaTypes` to also accept form-urlencoded, so the limiter
// has to accept exactly that pair here — see FORM_OR_JSON_MEDIA_TYPES.
app.use(
  SIGNUP_RECIPIENT_PATH,
  emailRecipientLimit(signupRecipientLimiter, FORM_OR_JSON_MEDIA_TYPES),
);
// Sign-in mails too, but only against an unverified account and only because
// `requireEmailVerification` + `sendOnSignIn` are both on — see
// SIGNIN_RECIPIENT_PATH. Mounted after the fail-closed credentialBurstLimiter /
// credentialLimiter pair above, which stays the primary control here: the
// password is checked before any mail is sent, so this bucket is a backstop
// against a leaked-credential mail loop, not an anti-spam gate.
//
// DEFERRED metering (`signinSentMail`) — this must not charge a point for every
// sign-in attempt. The bucket keys on the caller-supplied address, so a
// per-attempt charge would let anyone who knows your email 429 you out of your
// own login. See the `ConsumeWhen` doc comment.
//
// Form-urlencoded as well as JSON: `/sign-in/email` widens the global media
// types exactly as `/sign-up/email` does (`sign-in.mjs:155`), and declaring
// JSON-only here would 415 legitimate form posts before Better-Auth sees them.
app.use(
  SIGNIN_RECIPIENT_PATH,
  emailRecipientLimit(signinRecipientLimiter, FORM_OR_JSON_MEDIA_TYPES, signinSentMail),
);

// Per-EMAIL cap on FAILED password sign-ins — the layer the IP-keyed pair
// above cannot provide: a rotating-IP stuffing campaign against ONE account
// gets a fresh 10/60s budget from every address it holds, and only this
// counter bounds it per account. Charged ONLY on 401 responses (see
// `signinFailedCredentials`), reserve-then-refund so successes never
// accumulate, 10 failures / 15 min → 10-minute block, keyed on a SHA-256 of
// the normalized email so no address ever sits in a Redis key, and fail-OPEN
// with in-memory insurance — the fail-closed IP pair stays the security floor
// on this route. Sign-in ONLY: signup/forgot-password stay IP-keyed, where a
// per-email counter would be a pure lockout lever. Full rationale:
// `signinFailureLimiter` in rate-limit.ts and signin-failure-limit.ts.
app.use(SIGNIN_FAILURE_PATH, signinFailureLimit());

// Better Auth compares document identity in its before hook, sharing the
// handler's session resolution after all auth rate limits.

// Admin gate for Better-Auth's admin plugin endpoints. The plugin role-checks
// by default, but these routes can set roles, reset passwords, impersonate
// users, and remove users, so they must also honor this app's verified-admin
// and forced-2FA policy before the Better-Auth handler sees the request.
app.use("/api/auth/admin/*", betterAuthAdminGate);

// The API-key plugin's own HTTP routes (create/list/update/delete/verify) are
// not part of this app's surface: keys are managed through the `cliAccess`
// oRPC router (protectedProcedure, so forced 2FA applies) and verified only by
// the CLI surface. 404 rather than 403 — nothing here should look reachable.
app.all("/api/auth/api-key/*", (c) => c.json({ error: "Not found" }, 404));

const AUTH_BASE_PATH = "/api/auth";
const PASSWORD_SIGN_IN_PATH = `${AUTH_BASE_PATH}/sign-in/email`;

// Better-Auth's own surface is cookie-authenticated, like /rpc. Strip
// `Authorization` so no plugin — today's or a future upgrade's — can turn a CLI
// session token or an API key into a credential for /api/auth/* (password
// change, 2FA settings, device approval…). Bearer credentials are honoured
// only on /api/cli/* — see cli-session.ts. The device flow's token endpoint
// takes its secret in the body, so it is unaffected.
app.on(["POST", "GET"], "/api/auth/*", (c) => {
  let request = c.req.raw;
  if (request.headers.has("authorization")) {
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    request = new Request(request, { headers });
  }
  // Device-token redemption holds the code owner's CLI-credential lock, so a
  // concurrent password-reset revocation can't be overtaken by a session
  // minted a moment later (packages/auth/src/device-redemption-lock.ts).
  if (c.req.method === "POST" && c.req.path === DEVICE_POLL_PATH) {
    return withDeviceRedemptionLock(request, () => auth.handler(request));
  }
  // A password sign-in runs inside a credential fence, so one still verifying
  // the old password when a reset or change lands gets no session
  // (packages/auth/src/password-sign-in-fence.ts).
  if (c.req.method === "POST" && c.req.path === PASSWORD_SIGN_IN_PATH) {
    return withPasswordSignInFence(request, () => auth.handler(request));
  }
  // Every password write (change, reset, admin set) holds the user's
  // password-write lock, so a change still verifying the old password can't
  // overwrite a reset that completed meanwhile
  // (packages/auth/src/password-write-lock.ts).
  const authPath = c.req.path.slice(AUTH_BASE_PATH.length);
  if (c.req.method === "POST" && PASSWORD_WRITE_PATHS.has(authPath)) {
    return withPasswordWriteLock(authPath, request, () => auth.handler(request), {
      getSession: (headers) => auth.api.getSession({ headers }),
    });
  }
  return auth.handler(request);
});

// Resolve the Better-Auth session once per request on paths that need it.
// Mounted BEFORE the rate limiters so they can key on the user id without
// each making their own getSession() call. Not mounted on /api/auth/*
// (Better-Auth does its own lookup) or /health / SSR / dev-only routes.
app.use("/rpc/*", sessionMiddleware);

// Rate limit RPC endpoint — general API traffic.
// Uses Redis-backed limiter with in-memory insurance fallback (fail-open).
app.use("/rpc/*", createRateLimiterMiddleware(rpcLimiter));
app.use("/rpc/*", expectedIdentity);
app.use("/api-reference/*", createRateLimiterMiddleware(rpcLimiter));
app.use("/api-reference/*", expectedIdentity);

// In production the OpenAPI reference is admin-only: it documents every
// procedure and shouldn't be a public surface. Non-admins get a 404 (not
// 401/403) so the page isn't enumerable, matching the adminOr404 convention.
// Mounted after the rate limiter so brute-forcing the gate is throttled first.
// In development it stays open for local API exploration.
if (env.NODE_ENV === "production") {
  app.use("/api-reference/*", apiReferenceAdminGate);
}

// The companion-CLI surface: /api/cli/rpc (bearer-authenticated `cliRouter`)
// plus the install/download endpoints. Mounted before the catch-all oRPC/SSR
// handlers below. See cli-routes.ts and packages/api/src/routers/cli.ts.
// Every runner connect, action and heartbeat rechecks durable account authority.
const runnerWebSocket = createRunnerWebSocketRuntime({ isOwnerActive });
lifecycle.addTransportDrain(() => runnerWebSocket.stop());
// Both auth-email dispatchers drain in parallel against the ONE post-HTTP
// budget: awaiting them sequentially would let two stalled dispatchers hold
// shutdown for up to 2x budgetMs. drain() never rejects (it settles in-flight
// tasks via allSettled), so Promise.all cannot swallow the other drain's
// warning — each incomplete drain still warns independently below.
lifecycle.addPostHttpDrain(async (budgetMs) => {
  const [verificationDrained, resetDrained] = await Promise.all([
    drainVerificationEmailDeliveries(budgetMs),
    drainResetEmailDeliveries(budgetMs),
  ]);
  if (!verificationDrained) {
    console.warn(
      `[server] Verification email drain incomplete after ${budgetMs}ms (${pendingVerificationEmailDeliveries()} in flight)`,
    );
  }
  if (!resetDrained) {
    console.warn(
      `[server] Reset email drain incomplete after ${budgetMs}ms (${pendingResetEmailDeliveries()} in flight)`,
    );
  }
});
mountRunnerWsRoutes(app, {
  runtime: runnerWebSocket.runtime,
  ipBudget: createRateLimiterMiddleware(runnerWsConnectIpLimiter, {
    failClosed: true,
    resolveKey: resolveClientIp,
  }),
  machineBudget: async (machineId, context) => {
    const response = await createRateLimiterMiddleware(runnerWsConnectMachineLimiter, {
      failClosed: true,
      resolveKey: () => machineId,
    })(context, async () => {});
    if (response) return response;
    return undefined;
  },
});

mountCliRoutes(app, { onOrpcError: logOrpcError });

// "Connect OpenRouter" (OAuth PKCE): users' own keys for hosted matches. Cookie
// session, its own fail-closed bucket keyed on the user. See openrouter-routes.ts.
app.use("/api/openrouter/*", sessionMiddleware);
app.use("/api/openrouter/*", createRateLimiterMiddleware(openrouterLimiter, { failClosed: true }));
app.use("/api/openrouter/*", expectedIdentity);
mountOpenRouterRoutes(app, {
  store: redisConnection,
  publicOrigin: env.BETTER_AUTH_URL,
  webOrigin: env.CORS_ORIGIN ?? env.BETTER_AUTH_URL,
  openRouterOrigin: env.OPENROUTER_ORIGIN,
});

app.use(
  ACCOUNT_EXPORT_PATH,
  createRateLimiterMiddleware(accountExportIpLimiter, {
    failClosed: true,
    resolveKey: resolveClientIp,
  }),
);
app.use(ACCOUNT_EXPORT_PATH, sessionMiddleware);
app.use(ACCOUNT_EXPORT_PATH, expectedIdentity);
mountAccountExportRoutes(app, {
  budget: createRateLimiterMiddleware(accountExportLimiter, { failClosed: true }),
});

// Always validate the header sent by SimpleCsrfProtectionLinkPlugin. Without
// it, a same-site sibling origin can submit cookie-authenticated multipart
// mutations even when CORS_ORIGIN is unset. CLI bearer routes stay separate.
const csrfPlugins = [new SimpleCsrfProtectionHandlerPlugin()];
// An owner action whose bounded credential-lock wait ran out (before doing
// anything) answers 503 + Retry-After, never 500. Other errors, including an
// expired transaction, keep their own answer. See packages/api/src/lib/owner-busy.ts.
const busyPlugins = [new ResponseHeadersPlugin<ApiContext>()];

export const apiHandler = new OpenAPIHandler(appRouter, {
  plugins: [
    new OpenAPIReferencePlugin({
      schemaConverters: [new ZodToJsonSchemaConverter()],
    }),
    ...csrfPlugins,
    ...busyPlugins,
  ],
  interceptors: [onError(logOrpcError)],
  clientInterceptors: [retryableBusyInterceptor],
});

// `BatchHandlerPlugin` matches the client's `BatchLinkPlugin` (see
// `apps/web/src/utils/orpc.ts`). Without it, any time the SPA fires multiple
// concurrent queries with a shared router prefix the client wraps them into
// a single `/rpc/<prefix>/__batch__` POST that the server otherwise 404s.
//
// `maxSize` must stay in sync with the client — both read the shared
// `ORPC_BATCH_MAX_SIZE`, never a literal. If this drops below the client's
// value, the server rejects the entire batch with HTTP 413 ("Batch request
// size exceeds the maximum allowed size") and every query in it fails. That
// 413 is a *procedure count* limit, not `bodyLimit` and not a proxy payload
// limit. See `packages/config/src/orpc-batch.ts`.
export const rpcHandler = new RPCHandler(appRouter, {
  plugins: [
    new BatchHandlerPlugin({ maxSize: ORPC_BATCH_MAX_SIZE }),
    ...csrfPlugins,
    ...busyPlugins,
  ],
  interceptors: [onError(logOrpcError)],
  clientInterceptors: [retryableBusyInterceptor],
});

app.use("/*", async (c, next) => {
  const context = await createContext({ context: c, clientIp: resolveClientIp(c) });

  const rpcResult = await rpcHandler.handle(c.req.raw, {
    prefix: "/rpc",
    context: context,
  });

  if (rpcResult.matched) {
    return c.newResponse(rpcResult.response.body, rpcResult.response);
  }

  const apiResult = await apiHandler.handle(c.req.raw, {
    prefix: "/api-reference",
    context: context,
  });

  if (apiResult.matched) {
    return c.newResponse(apiResult.response.body, apiResult.response);
  }

  await next();
});

if (env.NODE_ENV === "production") {
  const { mountStaticClient } = await import("./static-client.js");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const { dirname, join } = await import("node:path");

  // The built web assets live at apps/web/dist — a sibling of apps/server.
  // Resolve them from THIS module's location, not the process CWD: the bundle
  // runs as /app/apps/server/dist/index.mjs with CWD=/app, so a CWD- or
  // module-relative "../web/dist" lands in the wrong place. `serveStatic`
  // (CWD-relative) and dynamic import (module-relative) disagree on the base,
  // so we hand both an absolute path computed from import.meta.url.
  const webDist = join(dirname(fileURLToPath(import.meta.url)), "../../web/dist");

  // Static client files: /assets (immutable; a missing one is a plain 404,
  // never the SSR locale redirect), the .vite manifest deny, then the rest.
  mountStaticClient(app, join(webDist, "client"));

  // Mount TanStack Start for SSR — handles all non-static requests. The bundle
  // is produced by `apps/web` at build time and doesn't exist when this file is
  // type-checked, so the specifier is computed at runtime (a non-literal import
  // is left external by rolldown automatically).
  const startHandlerUrl = pathToFileURL(join(webDist, "server/server.js")).href;
  const { default: startHandler } = await import(startHandlerUrl);

  // Content-hashed locale aggregate chunks for SSR modulepreload. Built from
  // the client Vite manifest (apps/web `build.manifest: true`). Missing in
  // incomplete builds is non-fatal — visitors still load the locale on demand.
  loadLocaleModulePreloads(join(webDist, "client"));

  // Throttle the SSR catch-all. Everything above this line is either a static
  // file or an already-limited API route; everything reaching here renders
  // React on the server. Public pages are cached for SSR_CACHE_TTL_SECONDS,
  // but that cache is in-memory, per-replica, and keyed by URL — so a loop
  // appending a junk query string misses it every time and renders on each
  // request. Generous and fail-open on purpose: this is CPU protection, not a
  // security control, and it must never be why a real visitor can't load the
  // site. Mounted only in production, matching the SSR handler itself.
  app.use("/*", createRateLimiterMiddleware(ssrLimiter));

  app.all("/*", async (c) => {
    // Forward the per-request CSP nonce (from secureHeaders) to the SSR
    // renderer via a request header. getRouter() reads it server-side and sets
    // router.options.ssr.nonce, so TanStack Start stamps the matching nonce on
    // every inline script it injects — otherwise script-src would block them.
    //
    // Also forward the active non-default locale's aggregate chunk URL so the
    // SSR root can emit `<link rel="modulepreload">`. Both headers are
    // server-controlled: strip any client-supplied values first.
    const nonce = c.get("secureHeadersNonce");
    const headers = new Headers(c.req.raw.headers);
    headers.delete("x-csp-nonce");
    headers.delete(LOCALE_MODULEPRELOAD_HEADER);
    if (typeof nonce === "string") {
      headers.set("x-csp-nonce", nonce);
    }
    const localePreload = resolveLocaleModulePreload(new URL(c.req.raw.url).pathname);
    if (localePreload) {
      headers.set(LOCALE_MODULEPRELOAD_HEADER, localePreload);
    }
    const request = new Request(c.req.raw, { headers });
    // Public, anonymous GETs are served from a bounded in-memory HTML cache
    // (TTL via SSR_CACHE_TTL_SECONDS); everything else falls straight through
    // to the renderer. The nonce is swapped per request inside the cache.
    return handleSsrRequest({
      request,
      nonce: typeof nonce === "string" ? nonce : undefined,
      render: (req) => startHandler.fetch(req),
    });
  });
} else {
  app.get("/", (c) => {
    return c.text("OK");
  });
}

// First-admin bootstrap DB work waits for dependency readiness inside
// lifecycle.beforeListen (below): a cold boot must not touch Postgres from
// module scope before waitForDependency has confirmed it is reachable.
lifecycle.beforeListen(async () => {
  await syncPasswordPepper(prisma, passwordPepper);
});

// First-admin bootstrap: when no administrator exists (and FORCE_SSO is off),
// issue a short-lived one-time token (stored as SHA-256 digest only), print it
// under `[bootstrap]` for the browser `/setup` flow, and re-print that same
// unclaimed notice every 5 minutes until an admin exists or the token expires.
lifecycle.beforeListen(async () => {
  if (lifecycle.isShuttingDown()) return;
  try {
    await issueBootstrapTokenIfNeeded({
      forceSso: FORCE_SSO,
      log: (message) => console.log(message),
      warn: (message) => console.warn(message),
    });
  } catch (err) {
    const errLabel = err instanceof Error ? err.name : typeof err;
    console.error(
      `[bootstrap] Could not initialize first-admin setup token (${errLabel}); restart once the database is reachable.`,
    );
  }
});

await lifecycle.start((onListening) =>
  serve(
    {
      fetch: (request, envInfo) => lifecycle.trackRequest(() => app.fetch(request, envInfo)),
      websocket: { server: runnerWebSocket.server },
      port: env.SERVER_PORT ?? env.PORT ?? 3000,
      // Node's default keepAliveTimeout (5s) is shorter than the idle-reuse window of
      // fronting proxies (nginx keepalive_timeout defaults to 60-75s; Traefik similar),
      // so the app would drop sockets the proxy still considers open → sporadic 502s/
      // ECONNRESETs. The app timeout must exceed the proxy's (65s here), and Node
      // requires headersTimeout > keepAliveTimeout (66s).
      serverOptions: {
        keepAliveTimeout: 65_000,
        headersTimeout: 66_000,
      },
    },
    (info) => {
      onListening();
      console.log(`Server is running on http://localhost:${info.port}`);
    },
  ),
);
