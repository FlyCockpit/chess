/**
 * How a visitor gets an account on this server, read from the public
 * `appConfig` (packages/api/src/routers/index.ts). The landing page, sign-in
 * and `/signup` all branch on this one value so they always tell the same
 * story.
 *
 * - `open`: anyone can create an account (`SIGNUP_ENABLED=true`).
 * - `bootstrap`: sign-up is closed except for the addresses in `ADMIN_EMAILS`,
 *   which become administrators via email-verified `/signup` (SMTP enabled),
 *   and no administrator exists yet.
 * - `setup`: no administrator exists yet and the server is ready for the
 *   browser `/$lang/setup` flow using the one-time `[bootstrap]` log token
 *   (no SMTP or CLI required).
 * - `closed`: invite-only; an administrator creates accounts.
 * - `sso`: `FORCE_SSO`; the identity provider is the only way in, and the SSO
 *   sign-in page keeps its own copy.
 */
export type BootstrapSetupState = "available" | "expired" | null;
export type SignupMode = "open" | "bootstrap" | "setup" | "closed" | "sso";

type SignupConfig = {
  forceSso?: boolean;
  signupEnabled?: boolean;
  adminBootstrapSignupEnabled?: boolean;
  bootstrapSetupState?: BootstrapSetupState;
  emailEnabled?: boolean;
};

export function signupMode(config: SignupConfig): SignupMode {
  if (config.forceSso === true) return "sso";
  const hasBootSetup =
    config.bootstrapSetupState === "available" || config.bootstrapSetupState === "expired";
  if (
    hasBootSetup &&
    !(config.adminBootstrapSignupEnabled === true && config.emailEnabled === true)
  ) {
    return "setup";
  }
  if (config.signupEnabled === true) return "open";
  if (config.adminBootstrapSignupEnabled === true) return "bootstrap";
  return "closed";
}
