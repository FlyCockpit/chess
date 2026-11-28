import type { Context, Next } from "hono";

import {
  requireImpersonatorIsVerifiedAdmin,
  requireVerifiedAdminSession,
} from "./admin-session-gate";

const IMPERSONATE_USER_PATH = "/api/auth/admin/impersonate-user";
const STOP_IMPERSONATING_PATH = "/api/auth/admin/stop-impersonating";

// Better-Auth's admin plugin exposes a parallel management API under
// `/api/auth/admin/*`. Its built-in route checks validate the role, but they
// do not know this app also requires verified email and any globally forced
// second factor. Gate the whole plugin surface before `auth.handler`.
//
// One exact exception: `POST /api/auth/admin/stop-impersonating`. During an
// impersonation the cookie session is the target user's, so the strict gate
// would refuse the request that ends it. That one route is checked against the
// impersonating admin instead (`requireImpersonatorIsVerifiedAdmin`). Every
// other method and path — including near-misses like a trailing slash — is
// refused before session lookup.
export async function betterAuthAdminGate(c: Context, next: Next) {
  // URL keeps encoded spellings intact; Hono's req.path percent-decodes.
  // Compare one pathname without trimming, lowercasing or secondary decoding.
  const path = new URL(c.req.url).pathname;
  const isPost = c.req.method === "POST";
  // Only the established impersonation pair reaches the plugin. All user
  // management belongs to oRPC, including profile writes: update-user accepts
  // arbitrary adapter fields, so a field denylist cannot protect future columns.
  if (!isPost || (path !== IMPERSONATE_USER_PATH && path !== STOP_IMPERSONATING_PATH)) {
    return c.json(
      {
        error: "USE_ORPC_USER_MANAGEMENT",
        error_description: "Use the oRPC users procedures for user management.",
      },
      403,
    );
  }
  const isStopImpersonating = isPost && path === STOP_IMPERSONATING_PATH;
  const result = isStopImpersonating
    ? await requireImpersonatorIsVerifiedAdmin(c.req.raw.headers)
    : await requireVerifiedAdminSession(c.req.raw.headers);
  if (!result.ok) {
    return c.json(
      { error: result.error, error_description: result.errorDescription },
      result.status,
    );
  }
  await next();
}
