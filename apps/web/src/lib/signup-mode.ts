/**
 * How a visitor gets an account on this server, read from the public
 * `appConfig` (packages/api/src/routers/index.ts). The landing page, sign-in
 * and `/signup` all branch on this one value so they always tell the same
 * story.
 *
 * - `open`: anyone can create an account (`SIGNUP_ENABLED=true`).
 * - `bootstrap`: sign-up is closed except for the addresses in `ADMIN_EMAILS`,
 *   which become administrators, and no administrator exists yet (`appConfig`
 *   turns the flag off once one does). The visitor is almost certainly the
 *   operator, so the landing page leads with "Set up this server".
 * - `closed`: invite-only; an administrator creates accounts.
 * - `sso`: `FORCE_SSO`; the identity provider is the only way in, and the SSO
 *   sign-in page keeps its own copy.
 */
export type SignupMode = "open" | "bootstrap" | "closed" | "sso";

type SignupConfig = {
  forceSso?: boolean;
  signupEnabled?: boolean;
  adminBootstrapSignupEnabled?: boolean;
};

export function signupMode(config: SignupConfig): SignupMode {
  if (config.forceSso === true) return "sso";
  if (config.signupEnabled === true) return "open";
  if (config.adminBootstrapSignupEnabled === true) return "bootstrap";
  return "closed";
}
