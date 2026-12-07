import { createEnv } from "@t3-oss/env-core";
import { DEFAULT_APP_NAME } from "./app-name.js";
import { env as sharedEnv } from "./shared.js";
import { serverVars } from "./vars/server.js";
import { webVars } from "./vars/web.js";

// ---------------------------------------------------------------------------
// Full server environment.
//
// `extends: [sharedEnv]` merges in everything ./shared.ts already validated
// (database, redis, backups, translation) so server-side code keeps seeing a
// single `env` with every field. This module adds only the server-only
// variables and the startup guards that depend on them. The worker never
// imports this file, so a worker-only deployment is not required to set
// BETTER_AUTH_URL, BETTER_AUTH_SECRET, the rate-limit knobs, etc.
//
// The variable declarations themselves live in ./vars/server.ts — a
// side-effect-free module, so `pnpm env:check` can read the key set without
// running the startup guards below. Declare new variables there, never inline
// in the `createEnv` call.
//
// Disjointness contract: no key declared in ./vars/server.ts may also appear in
// ./vars/shared.ts — `extends` merges, it does not allow overriding.
// ---------------------------------------------------------------------------

export const env = createEnv({
  extends: [sharedEnv],
  server: serverVars,
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
});

// ---------------------------------------------------------------------------
// Admin emails — parsed once at startup into a Set for O(1) lookups.
// ---------------------------------------------------------------------------
export const ADMIN_EMAILS: Set<string> = new Set(
  (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

export const SSO_ENABLED: boolean = env.SSO_ENABLED;
export const FORCE_SSO: boolean = env.FORCE_SSO;
export const SIGNUP_ENABLED: boolean = env.SIGNUP_ENABLED;

// Server-side display name. VITE_APP_NAME is declared exactly once — in
// ./vars/web.ts (the one-surface rule in scripts/lib/env-schema.ts forbids
// re-declaring it here) — but the server needs it too (seo.ts renders it into
// /llms.txt, and the Docker image carries it as a runtime ENV). This helper
// validates the raw runtime value against that same canonical schema instead
// of reading process.env inline, so an overlong/mistyped value fails fast at
// boot like every other env var instead of shipping into public SEO files.
// Empty string counts as unset: the Dockerfile defaults the build arg to ""
// and always exports the ENV, so "" is the common "not configured" shape.
export function resolveAppName(raw: string | undefined = process.env.VITE_APP_NAME): string {
  return webVars.VITE_APP_NAME.parse(raw) ?? DEFAULT_APP_NAME;
}

// ---------------------------------------------------------------------------
// BETTER_AUTH_SECRET entropy check — catch weak/placeholder secrets early.
// ---------------------------------------------------------------------------
const WEAK_PLACEHOLDERS = [
  "changeme",
  "secret",
  "password",
  "your-secret-here",
  "replace-me",
  "placeholder",
];

function isWeakSecret(secret: string): string | null {
  // All-same-character strings (e.g. "aaaaaaaaaa…")
  if (new Set(secret).size === 1) {
    return "all characters are identical";
  }
  // Repeating hex-like patterns (e.g. "xxxxxxxx…", "00000000…")
  if (/^(.)\1+$/.test(secret) || /^(..)\1+$/.test(secret)) {
    return "repeating pattern detected";
  }
  // Known placeholder words (case-insensitive)
  const lower = secret.toLowerCase();
  for (const placeholder of WEAK_PLACEHOLDERS) {
    if (lower === placeholder || lower.includes(placeholder)) {
      return `contains placeholder word "${placeholder}"`;
    }
  }
  // Fewer than 10 distinct characters → low entropy
  if (new Set(secret).size < 10) {
    return `only ${new Set(secret).size} distinct characters (need at least 10)`;
  }
  return null;
}

const weakReason = isWeakSecret(env.BETTER_AUTH_SECRET);
if (weakReason) {
  const msg =
    `[env] BETTER_AUTH_SECRET is weak: ${weakReason}. ` +
    "Generate a strong secret with: pnpm generate:secret";
  if (env.NODE_ENV === "production") {
    throw new Error(msg);
  }
  console.warn(msg);
}

// The previous pepper key is configured only during a secret rotation.
if (env.BETTER_AUTH_SECRET_PREVIOUS) {
  if (env.BETTER_AUTH_SECRET_PREVIOUS === env.BETTER_AUTH_SECRET) {
    throw new Error(
      "[env] BETTER_AUTH_SECRET_PREVIOUS must differ from BETTER_AUTH_SECRET; unset it or set the old secret",
    );
  }
  const previousWeakReason = isWeakSecret(env.BETTER_AUTH_SECRET_PREVIOUS);
  if (previousWeakReason) {
    const msg =
      `[env] BETTER_AUTH_SECRET_PREVIOUS is weak: ${previousWeakReason}. ` +
      "Use the old BETTER_AUTH_SECRET only while rotating; see docs/auth-and-routing.md § Password pepper.";
    if (env.NODE_ENV === "production") throw new Error(msg);
    console.warn(msg);
  }
}

// Same entropy bar as BETTER_AUTH_SECRET, but only when SSO credentials are
// configured: SSO_CLIENT_SECRET is optional (unset = SSO inert), so an unset
// value must not warn. A weak-but-configured secret is live the moment
// SSO_ENABLED flips on — catch the placeholder before it becomes the IdP
// client secret in production.
if (env.SSO_CLIENT_SECRET) {
  const ssoWeakReason = isWeakSecret(env.SSO_CLIENT_SECRET);
  if (ssoWeakReason) {
    const msg =
      `[env] SSO_CLIENT_SECRET is weak: ${ssoWeakReason}. ` +
      "Generate a strong secret with: openssl rand -hex 32";
    if (env.NODE_ENV === "production") {
      throw new Error(msg);
    }
    console.warn(msg);
  }
}

// Admin lockout guard. The only in-app path to a NEW admin account is the
// email/password bootstrap signup for addresses in ADMIN_EMAILS (the auth
// database hook never promotes SSO/JIT-created users, regardless of SSO
// config), and SIGNUP_ENABLED=false blocks every user creation — email
// signup 403s and SSO just-in-time provisioning throws. Signup-disabled +
// empty ADMIN_EMAILS is therefore a lockout risk on a FRESH deploy, but a
// healthy shape for a provisioned one whose admins already persist in the
// database (clearing the bootstrap allowlist after provisioning is
// expected). This module cannot see the database at import time, so it must
// not refuse the boot here — that would brick every provisioned install
// that drops the allowlist. Warn in every environment so a fresh deploy
// still notices; the deploy stays up so existing admins can sign in.
// Fresh install with no admin yet: set SETUP_KEY and run `pnpm
// deploy:generate-admin` (no email needed), set ADMIN_EMAILS to a
// comma-separated list of operator emails, or set SIGNUP_ENABLED=true
// (requires SMTP). A set SETUP_KEY is a bootstrap path, so it silences this.
if (ADMIN_EMAILS.size === 0 && !SIGNUP_ENABLED && !env.SETUP_KEY) {
  console.warn(
    "[env] SIGNUP_ENABLED=false and ADMIN_EMAILS is empty — email/password " +
      "signup cannot bootstrap a new admin (SSO users are never auto-promoted). " +
      "If this is a fresh install with no admin yet, use the one-time [bootstrap] " +
      "token printed at server startup on /en-US/setup (when FORCE_SSO is off), " +
      "set SETUP_KEY and run `pnpm deploy:generate-admin` for scripted deploys, " +
      "or set ADMIN_EMAILS with SMTP. If admins already exist in the database, " +
      "this warning is expected and safe to ignore.",
  );
} else if (ADMIN_EMAILS.size === 0 && !env.SETUP_KEY && env.NODE_ENV === "production") {
  console.warn(
    "[env] ADMIN_EMAILS is empty — no users will have admin privileges via signup. " +
      "On a fresh install with no admin yet, use the one-time [bootstrap] token on " +
      "/en-US/setup (when FORCE_SSO is off) or set ADMIN_EMAILS.",
  );
}

if (FORCE_SSO && env.NODE_ENV === "production") {
  const missing: string[] = [];
  if (!SSO_ENABLED) missing.push("SSO_ENABLED=true");
  if (!env.SSO_CLIENT_ID) missing.push("SSO_CLIENT_ID");
  if (!env.SSO_CLIENT_SECRET) missing.push("SSO_CLIENT_SECRET");
  if (!env.SSO_ISSUER) missing.push("SSO_ISSUER");
  if (missing.length > 0) {
    throw new Error(
      `[env] FATAL: FORCE_SSO=true in production requires ${missing.join(", ")}. ` +
        "Fix the SSO deployment secrets or unset FORCE_SSO before redeploying.",
    );
  }
}
// SETUP_KEY opens POST /api/setup/admin, the email-free first-admin bootstrap
// (apps/server/src/setup-routes.ts). It is a credential: the same entropy bar
// as the other secrets, and a standing reminder to remove it — the route
// refuses once an admin exists, but an unused key is still one more secret
// lying around. Under FORCE_SSO the bootstrapped admin could never sign in
// with the password it sets, so the route refuses and this says why.
if (env.SETUP_KEY) {
  const setupKeyWeakReason = isWeakSecret(env.SETUP_KEY);
  if (setupKeyWeakReason) {
    const msg =
      `[env] SETUP_KEY is weak: ${setupKeyWeakReason}. ` +
      "Generate a strong key with: pnpm generate:secret";
    if (env.NODE_ENV === "production") {
      throw new Error(msg);
    }
    console.warn(msg);
  }
  if (FORCE_SSO) {
    console.warn(
      "[env] SETUP_KEY is set but FORCE_SSO=true turns password sign-in off, so a " +
        "bootstrapped admin could never sign in. The setup route refuses; unset SETUP_KEY.",
    );
  }
  console.warn(
    "[env] SETUP_KEY is set: the first-admin setup route is open until an admin exists. " +
      "Remove SETUP_KEY once the first admin has signed in.",
  );
}
if (env.SMTP_HOST && !env.SMTP_FROM) {
  const msg =
    "[env] SMTP_HOST is set but SMTP_FROM is not. Outgoing email needs an explicit " +
    'From: address — set SMTP_FROM (e.g. "App Name <no-reply@yourdomain.com>").';
  if (env.NODE_ENV === "production") {
    throw new Error(msg);
  }
  console.warn(msg);
}

if (env.NODE_ENV === "production") {
  if (env.BETTER_AUTH_URL.startsWith("http:")) {
    throw new Error(
      "[env] BETTER_AUTH_URL must use https in production (it drives secure cookies and the canonical SEO origin).",
    );
  }
  if (env.CORS_ORIGIN?.startsWith("http:")) {
    throw new Error("[env] CORS_ORIGIN must use https in production.");
  }
  if (env.PUBLIC_APP_URL?.startsWith("http:")) {
    throw new Error("[env] PUBLIC_APP_URL must use https in production.");
  }
}

if (SIGNUP_ENABLED && !env.SMTP_HOST) {
  const msg =
    "[env] SIGNUP_ENABLED=true but SMTP_HOST is not configured. " +
    "Better-Auth enforces email verification on signup, so the first user to " +
    "register will hit a runtime error when the verification email tries to send. " +
    "Set SMTP_HOST/SMTP_PORT/SMTP_FROM (and SMTP_USER/SMTP_PASS if your provider " +
    "requires auth), or set SIGNUP_ENABLED=false until SMTP is wired up.";
  if (env.NODE_ENV === "production") {
    throw new Error(msg);
  }
  console.warn(msg);
}

if (ADMIN_EMAILS.size > 0 && !(env.SMTP_HOST && env.SMTP_FROM) && !FORCE_SSO) {
  console.warn(
    "[env] ADMIN_EMAILS is set but SMTP is not configured (SMTP_HOST and SMTP_FROM). " +
      "The /signup admin bootstrap sends a verification email, so a listed operator " +
      "cannot verify via /signup until SMTP is wired up. On a fresh install with no " +
      "admin yet, use the one-time [bootstrap] token printed at startup on /en-US/setup " +
      "(or set SETUP_KEY and run `pnpm deploy:generate-admin`), or configure " +
      "SMTP_HOST/SMTP_PORT/SMTP_FROM.",
  );
}
