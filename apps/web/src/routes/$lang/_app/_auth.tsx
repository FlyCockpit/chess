import { Button } from "@cockpit-chess/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@cockpit-chess/ui/components/card";
import { toast } from "@cockpit-chess/ui/components/sileo";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ONE_TIME_CODE_LENGTH, OneTimeCodeField } from "@/components/auth/plain-field";
import { TwoFactorPasswordConfirm } from "@/components/auth/two-factor-password-confirm";
import { InlineRetry } from "@/components/inline-retry";
import { RouteContentSkeleton } from "@/components/route-content-skeleton";
import { TwoFactorSetupDetails } from "@/components/two-factor-setup-details";
import { useRunnerClaimDisarm } from "@/hooks/use-runner-claim";
import { authClient } from "@/lib/auth-client";
import { resolveRouteSession } from "@/lib/route-session";
import { decideProtectedRouteAccess } from "@/lib/route-session-access";
import {
  rememberRunnerClaim,
  runnerClaimLoginTarget,
  watchRunnerClaimIdentity,
} from "@/lib/runner-claim-link";
import { setSessionHint } from "@/lib/session-hint";
import { authRequestFailure, friendly, isCodeRejection } from "@/utils/friendly-error";
import { orpc } from "@/utils/orpc";
import { twoFactorEnrollmentState } from "@/utils/two-factor-policy";

export const Route = createFileRoute("/$lang/_app/_auth")({
  beforeLoad: async ({ context, location, params, preload }) => {
    watchRunnerClaimIdentity(location.pathname, params.lang);
    const decision = decideProtectedRouteAccess(await resolveRouteSession());
    if (decision.kind === "error") throw new Error("Route session unavailable");
    if (decision.kind === "redirect-to-login") {
      // Keep the public pages' cookie hint in step with what this gate just
      // learned (lib/session-hint.ts), both ways.
      setSessionHint(context.queryClient, false);
      const continuation = runnerClaimLoginTarget(location, params.lang);
      throw redirect({
        to: "/$lang/login",
        params: { lang: params.lang },
        search: { redirectTo: continuation.redirectTo },
        hash: continuation.hash,
      });
    }
    if (!preload) rememberRunnerClaim(location, params.lang, decision.session.user.id);
    setSessionHint(context.queryClient, true);
    return { session: decision.session };
  },
  component: AuthLayout,
});

function AuthLayout() {
  const { session } = Route.useRouteContext();
  useRunnerClaimDisarm(session.user.id);
  const {
    data: appSettings,
    isPending,
    isError,
    refetch,
  } = useQuery(orpc.settings.getAll.queryOptions());
  const { t } = useTranslation(["common"]);

  if (isPending) {
    // Inside the app shell already: only the content area waits, in the
    // shape of the page being opened.
    return <RouteContentSkeleton />;
  }

  if (isError) {
    return (
      <div className="container mx-auto max-w-4xl px-4">
        <InlineRetry
          className="py-12"
          message={t("common:appSettingsLoadFailed")}
          onRetry={() => refetch()}
        />
      </div>
    );
  }

  // Forced 2FA is on by default for admins, so an unenrolled admin gets an
  // enrollment grace window (`@cockpit-chess/auth/two-factor-policy`) before this
  // guard blocks them — otherwise the first admin to sign up would be walled
  // off from the app before ever reaching the enrollment screen. Only the
  // post-grace `blocked` state takes over the layout, and the takeover IS the
  // enrollment flow, so nobody is stranded behind it.
  if (twoFactorEnrollmentState(appSettings, session.user).status === "blocked") {
    return <TwoFactorSetupRequired />;
  }

  return <Outlet />;
}

type SetupStep = "intro" | "setup" | "verify";

function TwoFactorSetupRequired() {
  const [step, setStep] = useState<SetupStep>("intro");
  const [totpURI, setTotpURI] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [verifyCode, setVerifyCode] = useState("");
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const { t } = useTranslation(["auth", "common"]);
  // Only for the SSO-only passwordless hint; while it loads the hint stays hidden.
  const { data: appConfig } = useQuery(orpc.appConfig.queryOptions());

  /** Cancel on the password and code steps: back to the start, nothing kept. */
  const backToIntro = () => {
    setStep("intro");
    setPassword("");
    setPasswordError(null);
    setVerifyCode("");
    setCodeError(null);
    // The secret shown on the code step was never confirmed; starting again
    // asks for a new one, so it must not linger on screen.
    setTotpURI("");
    setBackupCodes([]);
  };

  const handleEnable = async () => {
    // Enter and the button both call this; a second call mid-flight would
    // start a second enrollment and replace the secret being shown.
    if (isLoading) return;
    setIsLoading(true);
    setPasswordError(null);
    try {
      const result = await authClient.twoFactor.enable({
        password,
        method: "totp",
      });
      if (result.error) {
        console.error("[_auth.twoFactor.enable]", result.error);
        if (result.error.code === "INVALID_PASSWORD") {
          setPasswordError(t("auth:errors.invalidPassword"));
          passwordInput.current?.focus();
          passwordInput.current?.select();
          return;
        }
        toast.error(friendly(result.error, t("auth:twoFactor.couldNotStartSetup")));
        return;
      }
      if (result.data?.method !== "totp") {
        toast.error(t("auth:twoFactor.couldNotStartSetup"));
        return;
      }
      setTotpURI(result.data.totpURI || "");
      setBackupCodes(result.data.backupCodes || []);
      setStep("verify");
    } catch (err) {
      console.error("[_auth.twoFactor.enable]", err);
      // Offline / unreachable say so; anything else keeps the setup copy.
      toast.error(friendly(err, t("auth:twoFactor.couldNotStartSetup")));
    } finally {
      setIsLoading(false);
    }
  };

  const rejectCode = () => {
    setCodeError(t("auth:errors.invalidTotp"));
    codeInput.current?.focus();
    codeInput.current?.select();
  };

  const handleVerify = async () => {
    if (isLoading) return;
    setIsLoading(true);
    setCodeError(null);
    try {
      const result = await authClient.twoFactor.verifyTotp({
        code: verifyCode,
      });
      if (result.error) {
        console.error("[_auth.twoFactor.verifyTotp]", result.error);
        // Only a wrong code goes under the field; a rate limit or a server
        // failure is not the code's fault, and the same code can be resent.
        if (isCodeRejection(result.error)) rejectCode();
        else toast.error(authRequestFailure(result.error));
        return;
      }
      toast.success(t("auth:twoFactor.enabledSuccess"));
      window.location.reload();
    } catch (err) {
      // The request itself failed (offline, server unreachable).
      console.error("[_auth.twoFactor.verifyTotp]", err);
      toast.error(authRequestFailure(err));
    } finally {
      setIsLoading(false);
    }
  };

  const cancelButton = (
    <Button
      variant="ghost"
      className="min-h-[44px] w-full"
      disabled={isLoading}
      onClick={backToIntro}
    >
      {t("common:actions.cancel")}
    </Button>
  );

  return (
    <div className="flex min-h-[80vh] items-center justify-center px-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          {/* It replaces the page, so its title is the page's one h1. */}
          <CardTitle className="text-2xl">
            <h1>{t("auth:twoFactor.requiredTitle")}</h1>
          </CardTitle>
          <CardDescription>{t("auth:twoFactor.requiredDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {step === "intro" && (
            <>
              <p className="text-sm text-muted-foreground">{t("auth:twoFactor.introText")}</p>
              <Button className="min-h-[44px] w-full" onClick={() => setStep("setup")}>
                {t("auth:twoFactor.setUp")}
              </Button>
            </>
          )}

          {step === "setup" && (
            <>
              <TwoFactorPasswordConfirm
                id="2fa-password"
                prompt={t("auth:twoFactor.passwordPrompt")}
                ssoEnabled={appConfig?.ssoEnabled === true}
                password={password}
                error={passwordError}
                inputRef={passwordInput}
                onPasswordChange={(value) => {
                  setPassword(value);
                  setPasswordError(null);
                }}
                onSubmit={handleEnable}
              />
              <Button className="min-h-[44px] w-full" onClick={handleEnable} disabled={isLoading}>
                {isLoading ? t("auth:twoFactor.settingUp") : t("auth:twoFactor.continue")}
              </Button>
              {cancelButton}
            </>
          )}

          {step === "verify" && (
            <>
              <TwoFactorSetupDetails
                backupCodes={backupCodes}
                backupCodesLabel={t("auth:twoFactor.backupCodesLabel")}
                manualPrompt={t("auth:twoFactor.addKeyToApp")}
                qrPrompt={t("auth:twoFactor.scanQrPrompt")}
                totpURI={totpURI}
              />

              <OneTimeCodeField
                id="verify-code"
                label={t("auth:fields.verificationCode")}
                value={verifyCode}
                error={codeError}
                inputRef={codeInput}
                onValueChange={(value) => {
                  setVerifyCode(value);
                  setCodeError(null);
                }}
                onComplete={handleVerify}
              />
              <Button
                className="min-h-[44px] w-full"
                onClick={handleVerify}
                disabled={verifyCode.length !== ONE_TIME_CODE_LENGTH || isLoading}
              >
                {isLoading ? t("auth:twoFactor.verifying") : t("auth:twoFactor.verifyAndEnable")}
              </Button>
              {cancelButton}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
