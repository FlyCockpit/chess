import { Button, buttonVariants } from "@cockpit-chess/ui/components/button";
import { toast } from "@cockpit-chess/ui/components/sileo";
import { TextField } from "@cockpit-chess/ui/components/text-field";
import { cn } from "@cockpit-chess/ui/lib/utils";
import { useForm } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  redirect,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import z from "zod";

import { AuthConfigGate } from "@/components/auth/auth-config-gate";
import { AuthCard } from "@/components/auth/auth-screen";
import {
  cancelTwoFactorChallenge,
  initialTwoFactorState,
  startTwoFactorChallenge,
  TwoFactorChallenge,
} from "@/components/auth/two-factor-challenge";
import { useAuthSession } from "@/hooks/use-auth-session";
import { useIsMountedRef } from "@/hooks/use-is-mounted-ref";
import { usePeerSessionChange } from "@/hooks/use-peer-session-change";
import { APP_HOME, appHomeHref } from "@/lib/app-home";
import { authClient } from "@/lib/auth-client";
import { markAnonymousOnlyRoute } from "@/lib/document-identity";
import { clearServerFieldError, setServerFieldError } from "@/lib/form-server-error";
import { resolveRouteSession } from "@/lib/route-session";
import { decideAnonymousOnlyRouteAccess } from "@/lib/route-session-access";
import {
  runnerClaimAfterSignIn,
  runnerClaimToken,
  watchRunnerClaimIdentity,
} from "@/lib/runner-claim-link";
import { setSessionHint } from "@/lib/session-hint";
import { type BootstrapSetupState, type SignupMode, signupMode } from "@/lib/signup-mode";
import { verificationCallback } from "@/lib/verify-email-search";
import { accountDeletionAcknowledgement } from "@/utils/account-deletion";
import { authRequestFailure, isCredentialRejection } from "@/utils/friendly-error";
import { orpc } from "@/utils/orpc";
import { safeRedirectTo } from "@/utils/safe-redirect";

export const Route = createFileRoute("/$lang/_app/login")({
  staticData: { pendingShape: "form", pendingWidth: "narrow" },
  validateSearch: (
    search: Record<string, unknown>,
  ): { redirectTo: string | undefined; accountDeletion?: "pending" | "unconfirmed" } => ({
    redirectTo: typeof search.redirectTo === "string" ? search.redirectTo : undefined,
    accountDeletion: accountDeletionAcknowledgement(search.accountDeletion),
  }),
  beforeLoad: async ({ params, search, location }) => {
    watchRunnerClaimIdentity(location.pathname, params.lang);
    const decision = decideAnonymousOnlyRouteAccess(await resolveRouteSession());
    if (decision.kind === "error") throw new Error("Route session unavailable");
    if (decision.kind === "redirect-authenticated") {
      throw redirect({
        href: runnerClaimAfterSignIn(search.redirectTo, params.lang, location.hash),
      });
    }
  },
  component: LoginPage,
});

/** Which sign-in affordances the public app config enables (defaults while it loads). */
function loginOptions(
  config:
    | {
        ssoEnabled?: boolean;
        forceSso?: boolean;
        ssoProviderName?: string | null;
        signupEnabled?: boolean;
        adminBootstrapSignupEnabled?: boolean;
        bootstrapSetupState?: BootstrapSetupState;
        emailEnabled?: boolean;
      }
    | undefined,
) {
  return {
    ssoEnabled: config?.ssoEnabled ?? false,
    forceSso: config?.forceSso === true,
    ssoProviderName: config?.ssoProviderName ?? "SSO",
    accountMode: signupMode(config ?? {}),
    emailEnabled: config?.emailEnabled ?? false,
  };
}

function LoginPage() {
  markAnonymousOnlyRoute();
  const { lang } = Route.useParams();
  const { redirectTo, accountDeletion } = Route.useSearch();
  const hash = useLocation({ select: (location) => location.hash });
  const [twoFactor, setTwoFactor] = useState(initialTwoFactorState);
  const pageMounted = useIsMountedRef();
  const challengeAttempt = useRef(0);
  const authSession = useAuthSession();
  // Another tab signed in: re-run this page's guard, which sends a signed-in
  // visitor on (`redirect-authenticated`) instead of leaving the form up
  // beside the new account's menu.
  const router = useRouter();
  usePeerSessionChange(useCallback(() => void router.invalidate(), [router]));
  const {
    data: configData,
    isPending: configPending,
    // Only a first load that failed: a failed background refetch (refocus,
    // reconnect) keeps the loaded config and the form with what was typed.
    isLoadingError: configError,
    refetch: refetchConfig,
  } = useQuery(orpc.appConfig.queryOptions());
  const { t } = useTranslation(["auth", "common", "settings"]);

  const { ssoEnabled, forceSso, ssoProviderName, accountMode, emailEnabled } =
    loginOptions(configData);
  const postAuthRedirect = safeRedirectTo(redirectTo, lang);
  const identityRedirect = runnerClaimAfterSignIn(redirectTo, lang, hash);
  const claimToken = runnerClaimToken(hash);
  const sessionPending = authSession.state.status === "pending";
  const sessionError = authSession.state.status === "error";

  return (
    <AuthConfigGate
      isPending={sessionPending || configPending}
      isError={sessionError || configError}
      onRetry={() => {
        if (sessionError) void authSession.actions.retry();
        void refetchConfig();
      }}
    >
      {twoFactor.active ? (
        <TwoFactorChallenge
          twoFactor={twoFactor}
          setTwoFactor={setTwoFactor}
          emailEnabled={emailEnabled}
          postAuthRedirect={identityRedirect}
          isAttemptActive={(attempt) => pageMounted.current && challengeAttempt.current === attempt}
          onCancel={() => {
            challengeAttempt.current += 1;
            setTwoFactor(cancelTwoFactorChallenge());
          }}
        />
      ) : (
        <AuthCard
          title={t("auth:login.signinTitle")}
          description={
            forceSso
              ? t("auth:login.ssoOnlyDescription", { provider: ssoProviderName })
              : t("auth:login.signinDescription")
          }
        >
          {accountDeletion ? (
            <p role="status" className="rounded-md border p-3 text-sm">
              {accountDeletion === "pending"
                ? t("settings:security.deleteAccountAccepted")
                : t("settings:security.deleteAccountUnconfirmed")}
            </p>
          ) : null}
          {ssoEnabled && (
            <SsoSignIn
              lang={lang}
              providerName={ssoProviderName}
              postAuthRedirect={postAuthRedirect}
              keepClaimTab={claimToken !== null}
              showDivider={!forceSso}
            />
          )}
          {!forceSso && (
            <SignInForm
              lang={lang}
              redirectTo={postAuthRedirect}
              identityRedirect={identityRedirect}
              keepClaimTab={claimToken !== null}
              showForgotPassword={emailEnabled}
              onNeeds2FA={() => {
                if (!pageMounted.current) return;
                challengeAttempt.current += 1;
                setTwoFactor(startTwoFactorChallenge(challengeAttempt.current));
              }}
            />
          )}
          {forceSso && !ssoEnabled && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
              {t("auth:login.ssoUnavailable")}
            </div>
          )}
          <SignupEntry
            mode={accountMode}
            lang={lang}
            redirectTo={redirectTo}
            keepClaimTab={claimToken !== null}
          />
        </AuthCard>
      )}
    </AuthConfigGate>
  );
}

/**
 * The line under the sign-in form that says how to get an account: a link to
 * `/signup` while sign-up is open, a "set up this server" link while only the
 * `ADMIN_EMAILS` bootstrap is open, and the invite-only note when it is
 * closed, so a visitor without an account is never left guessing.
 */
function SignupEntry({
  mode,
  lang,
  redirectTo,
  keepClaimTab,
}: {
  mode: SignupMode;
  lang: string;
  redirectTo: string | undefined;
  keepClaimTab: boolean;
}) {
  const { t } = useTranslation(["auth"]);
  if (mode === "sso") return null;
  if (mode === "closed") {
    return (
      <p className="text-center text-sm text-muted-foreground">{t("auth:signupMode.inviteOnly")}</p>
    );
  }
  return (
    // `max-sm:-mt-2`: on phones the link's 44px box may use half of the
    // gap above it (its text sits 12px inside the box), which helps
    // keep it above a first visit's cookie banner (docs/design-system.md).
    <div className="text-center max-sm:-mt-2">
      <Link
        to={mode === "setup" ? "/$lang/setup" : "/$lang/signup"}
        params={{ lang }}
        search={{ redirectTo }}
        target={keepClaimTab ? "_blank" : undefined}
        rel={keepClaimTab ? "noopener noreferrer" : undefined}
        className={cn(buttonVariants({ variant: "link" }), "min-h-[44px] whitespace-normal")}
      >
        {mode === "bootstrap" || mode === "setup"
          ? t("auth:signupMode.setupHint")
          : t("auth:login.signupHint")}
      </Link>
    </div>
  );
}

function SsoSignIn({
  lang,
  providerName,
  postAuthRedirect,
  keepClaimTab,
  showDivider,
}: {
  lang: string;
  providerName: string;
  postAuthRedirect: string;
  keepClaimTab: boolean;
  /** The "or" rule above the password form; omitted when SSO is the only way in. */
  showDivider: boolean;
}) {
  const { t } = useTranslation(["auth", "common"]);
  const [pending, setPending] = useState(false);

  const handleSsoLogin = async () => {
    if (pending) return;
    setPending(true);
    try {
      const result = await authClient.signIn.social({
        provider: "sso",
        // Back through this page's guard, which confirms (and announces to the
        // other tabs) the new identity before forwarding: the destination
        // itself may run no session check at all.
        callbackURL: `/${lang}/login?redirectTo=${encodeURIComponent(postAuthRedirect)}`,
      });
      if (result.error) {
        console.error("[login.sso]", result.error);
        toast.error(t("auth:login.ssoFailed"));
      }
    } catch (err) {
      console.error("[login.sso]", err);
      toast.error(t("auth:login.ssoFailed"));
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      {keepClaimTab ? (
        <>
          <Link
            to="/$lang/login"
            params={{ lang }}
            search={{ redirectTo: postAuthRedirect }}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: "outline" }), "min-h-[44px] w-full")}
          >
            {t("auth:runnerClaim.ssoContinue", { provider: providerName })}
          </Link>
          <p className="text-sm text-muted-foreground">{t("auth:runnerClaim.newTab")}</p>
        </>
      ) : (
        <Button
          variant="outline"
          className="min-h-[44px] w-full"
          onClick={handleSsoLogin}
          disabled={pending}
        >
          {t("auth:login.ssoContinue", { provider: providerName })}
        </Button>
      )}
      {showDivider && (
        <div className="relative">
          <div className="absolute inset-0 flex items-center">
            <span className="w-full border-t" />
          </div>
          <div className="relative flex justify-center text-xs uppercase">
            <span className="bg-card px-2 text-muted-foreground">{t("auth:login.or")}</span>
          </div>
        </div>
      )}
    </>
  );
}

function SignInForm({
  lang,
  redirectTo,
  identityRedirect,
  keepClaimTab,
  showForgotPassword,
  onNeeds2FA,
}: {
  lang: string;
  redirectTo: string;
  identityRedirect: string;
  keepClaimTab: boolean;
  showForgotPassword: boolean;
  onNeeds2FA: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { t } = useTranslation(["auth"]);
  const passwordInput = useRef<HTMLInputElement>(null);
  // "Not verified yet" is a notice under the email field, not a field error:
  // a field error would keep the form unsubmittable until the email is edited,
  // but the fix happens elsewhere (the link in the inbox) and the same
  // credentials must work right after it.
  const [unverified, setUnverified] = useState(false);

  const form = useForm({
    defaultValues: { email: "", password: "" },
    onSubmit: async ({ value }) => {
      setUnverified(false);
      let result: Awaited<ReturnType<typeof authClient.signIn.email>>;
      try {
        result = await authClient.signIn.email({
          email: value.email,
          password: value.password,
          callbackURL: verificationCallback(lang, redirectTo),
          fetchOptions: {
            // Better Auth uses callbackURL for verification mail AND successful
            // sign-in. Keep our existing identity-boundary navigation below;
            // this hook runs before its automatic redirect plugin.
            onSuccess: ({ data }) => {
              data.redirect = false;
            },
          },
        });
      } catch (err) {
        // The request itself failed (offline, server unreachable): say so,
        // and the same credentials can be sent again.
        console.error("[login.signIn]", err);
        toast.error(authRequestFailure(err));
        return;
      }
      if (result.error) {
        // `requireEmailVerification` rejects correct credentials on an
        // unverified account. Better-Auth distinguishes this itself, so say so
        // — the generic "email or password doesn't match" sends the user to
        // password reset for a problem a link in their inbox already solves.
        // This leaks nothing: the caller supplied the matching password.
        //
        // `emailVerification.sendOnSignIn` is on, so Better-Auth has already
        // mailed a fresh link by the time we get here — but the original may
        // have expired days ago, so the message under the email field comes
        // with a link to the resend page rather than leaving a dead end if
        // that mail doesn't arrive.
        if (result.error.code === "EMAIL_NOT_VERIFIED") {
          setUnverified(true);
          return;
        }
        // "Doesn't match" only for a true credential rejection; a rate limit,
        // a 5xx or a 401 FAILED_TO_CREATE_SESSION (the credentials were
        // right) gets the shared failure copy instead.
        if (!isCredentialRejection(result.error)) {
          toast.error(authRequestFailure(result.error));
          return;
        }
        // Under the password field (it is the one the user retypes), never
        // saying which of the two was wrong.
        setServerFieldError(form, "password", t("auth:errors.invalidCredentials"));
        passwordInput.current?.focus();
        passwordInput.current?.select();
        return;
      }
      if ((result.data as Record<string, unknown>)?.twoFactorRedirect) {
        onNeeds2FA();
        return;
      }
      toast.success(t("auth:signedInSuccess"));
      if (redirectTo === appHomeHref(lang)) {
        // The home is the public arena: its header reads the session-cookie
        // hint (lib/session-hint.ts), which may still hold this tab's
        // signed-out answer. It is signed in now.
        setSessionHint(queryClient, true);
        navigate({ to: APP_HOME, params: { lang } });
      } else {
        window.location.assign(identityRedirect);
      }
    },
    validators: {
      // Validation messages come from the locale-aware Zod error map installed
      // in `@/i18n/zod`. Don't pass inline strings here — that would override
      // the global map and leak hardcoded English copy into es-MX UIs.
      onSubmit: z.object({
        email: z.email(),
        password: z.string().min(8),
      }),
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        form.handleSubmit();
      }}
      className="space-y-4"
    >
      <form.Field
        name="email"
        // A wrong email or password is shown under the password field; fixing
        // just the email must make the form submittable again.
        listeners={{ onChange: () => clearServerFieldError(form, "password") }}
      >
        {(field) => (
          <div className="space-y-1">
            <TextField
              field={field}
              label={t("auth:fields.email")}
              type="email"
              autoComplete="email"
            />
            {unverified && (
              <p role="alert" className="text-sm text-destructive">
                {t("auth:verifyEmail.notVerified")}
              </p>
            )}
            {unverified && (
              <Link
                to="/$lang/verify-email"
                params={{ lang }}
                // No `ok`: this is a self-navigation, not a verification hop,
                // so the page must show its neutral resend state.
                search={{ error: undefined, ok: undefined, redirectTo }}
                target={keepClaimTab ? "_blank" : undefined}
                rel={keepClaimTab ? "noopener noreferrer" : undefined}
                className={cn(buttonVariants({ variant: "link" }), "min-h-[44px] px-0")}
              >
                {t("auth:verifyEmail.resend")}
              </Link>
            )}
          </div>
        )}
      </form.Field>

      {/* Phones: "Forgot password?" sits in the Password label's row, so
          turning email on does not push the sign-up link 44px further down,
          toward a first visit's cookie banner. Its 44px box fills the space from
          the email input's bottom edge to the password input's top edge (the
          6px `pt` makes that space 44px) and never overlaps either input; the
          label is aligned to the box's bottom. From `sm` up it keeps its own
          row under the field. DOM order is the same at every width: password,
          then the link, then submit. */}
      <div className={cn("relative space-y-4", showForgotPassword && "max-sm:pt-1.5")}>
        <form.Field name="password">
          {(field) => (
            <TextField
              field={field}
              ref={passwordInput}
              label={t("auth:fields.password")}
              type="password"
              autoComplete="current-password"
            />
          )}
        </form.Field>

        {showForgotPassword && (
          <div className="text-right max-sm:absolute max-sm:-top-4 max-sm:right-0 max-sm:mt-0">
            <Link
              to="/$lang/forgot-password"
              params={{ lang }}
              search={{ redirectTo }}
              target={keepClaimTab ? "_blank" : undefined}
              rel={keepClaimTab ? "noopener noreferrer" : undefined}
              className={cn(
                buttonVariants({ variant: "link" }),
                "min-h-[44px] px-0 text-sm text-muted-foreground max-sm:h-11 max-sm:items-end max-sm:pb-[5px]",
              )}
            >
              {t("auth:login.forgotPassword")}
            </Link>
          </div>
        )}
      </div>

      <form.Subscribe
        selector={(state) => ({ canSubmit: state.canSubmit, isSubmitting: state.isSubmitting })}
      >
        {({ canSubmit, isSubmitting }) => (
          <Button
            type="submit"
            className="min-h-[44px] w-full"
            disabled={!canSubmit || isSubmitting}
          >
            {isSubmitting ? t("auth:login.signingIn") : t("auth:login.signIn")}
          </Button>
        )}
      </form.Subscribe>
    </form>
  );
}
