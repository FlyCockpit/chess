import type { Context, MiddlewareHandler } from "hono";

/**
 * Health/readiness probes and built client static assets whose successful
 * GET/HEAD responses are omitted from the production access log so startup
 * notices (such as the one-time `[bootstrap]` token) stay visible in short
 * container log views. Errors (status >= 400) and non-GET/HEAD requests are
 * always logged.
 */
const QUIET_PROBE_PATHS = new Set(["/health", "/ready"]);
const QUIET_STATIC_ROOT_PATHS = new Set([
  "/favicon.ico",
  "/manifest.webmanifest",
  "/offline.html",
  "/registerSW.js",
  "/sw.js",
]);
const QUIET_STATIC_ROOT_PATTERNS = [
  /^\/(?:apple-touch-icon|maskable-icon|pwa)-[a-z0-9-]+\.png$/,
  /^\/workbox-[a-z0-9_-]+\.js$/,
];

function isQuietAccessLogPath(pathname: string): boolean {
  if (QUIET_PROBE_PATHS.has(pathname)) return true;
  if (pathname.startsWith("/assets/")) {
    // Never quiet unnormalized path-traversal attempts.
    const lower = pathname.toLowerCase();
    if (
      pathname.includes("/../") ||
      pathname.endsWith("/..") ||
      lower.includes("%2e") ||
      lower.includes("%2f") ||
      lower.includes("%5c") ||
      pathname.includes("\\")
    ) {
      return false;
    }
    return true;
  }
  if (QUIET_STATIC_ROOT_PATHS.has(pathname)) return true;
  return QUIET_STATIC_ROOT_PATTERNS.some((pattern) => pattern.test(pathname));
}

interface RequestLogOptions {
  /**
   * When true (production), omit access-log lines for successful (status < 400)
   * GET/HEAD health/readiness probes and static asset requests. Errors and all
   * other requests are still logged.
   */
  quietProbesAndAssets?: boolean;
}

/** Route labels must never contain query credentials or auth path tokens. */
export function sanitizedRequestPath(url: string): string {
  return new URL(url).pathname.replace(/^(\/api\/auth\/reset-password\/)[^/]+/i, "$1[redacted]");
}

/**
 * Access-log middleware that records request ID, method, sanitized path,
 * status, and duration without leaking query strings or auth path tokens.
 *
 * When `options.quietProbesAndAssets` is true (production), successful
 * (status < 400) GET/HEAD `/health`, `/ready`, and static asset requests are
 * omitted so startup notices stay visible in short log views. Errors and all
 * other requests are still logged.
 */
export function createRequestLog(
  log: (line: string) => void = (line) => console.log(line),
  options?: RequestLogOptions,
): MiddlewareHandler {
  const quietProbesAndAssets = options?.quietProbesAndAssets === true;
  return async (c: Context, next) => {
    const started = performance.now();
    const { method } = c.req;
    const rawPath = c.req.path;
    const path = sanitizedRequestPath(c.req.url);
    const quiet =
      quietProbesAndAssets &&
      (method === "GET" || method === "HEAD") &&
      isQuietAccessLogPath(rawPath);
    let threw = false;
    try {
      await next();
    } catch (err) {
      threw = true;
      throw err;
    } finally {
      const status = threw ? 500 : c.res.status;
      if (!quiet || status >= 400) {
        const duration = Math.round(performance.now() - started);
        const requestId = (c.get("requestId" as never) as string | undefined) ?? "-";
        log(`[${requestId}] ${method} ${path} ${status} ${duration}ms`);
      }
    }
  };
}

export const requestLog: MiddlewareHandler = createRequestLog();
