import { isAdminRole } from "@cockpit-chess/auth/roles";
import { Button } from "@cockpit-chess/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@cockpit-chess/ui/components/card";
import { Input } from "@cockpit-chess/ui/components/input";
import { Label } from "@cockpit-chess/ui/components/label";
import { toast } from "@cockpit-chess/ui/components/sileo";
import { Skeleton } from "@cockpit-chess/ui/components/skeleton";
import { TextField } from "@cockpit-chess/ui/components/text-field";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { KeyRound, ShieldCheck, ShieldOff } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import z from "zod";

import { ONE_TIME_CODE_LENGTH, OneTimeCodeField } from "@/components/auth/plain-field";
import { TwoFactorPasswordConfirm } from "@/components/auth/two-factor-password-confirm";
import { ConfirmDeleteDialog } from "@/components/confirm-delete-dialog";
import { TwoFactorSetupDetails } from "@/components/two-factor-setup-details";
import { useAuthSession } from "@/hooks/use-auth-session";
import { authClient } from "@/lib/auth-client";
import {
  announceSessionChange,
  isDocumentReplaced,
  leaveDocument,
  markExplicitSignOut,
  subscribeDocumentIdentity,
} from "@/lib/document-identity";
import { signOutAndLeave } from "@/lib/explicit-sign-out";
import { setServerFieldError } from "@/lib/form-server-error";
import { newPasswordSchema, PASSWORD_MIN_LENGTH } from "@/lib/password-policy";
import {
  type AccountDeletionIssue,
  accountDeletionIssue,
  hasRecentDeletionProof,
} from "@/utils/account-deletion";
import { authRequestFailure, friendly, isCodeRejection } from "@/utils/friendly-error";
import { orpc } from "@/utils/orpc";
import { resolvePasswordChangeErrorMessage } from "@/utils/password-change-error";

export const Route = createFileRoute("/$lang/_app/_auth/settings/security")({
  staticData: { pendingShape: "form" },
  component: SecuritySettings,
});

function SecuritySettings() {
  const { session } = Route.useRouteContext();
  const has2FA = session.user.twoFactorEnabled === true;
  const { t } = useTranslation("settings");

  return (
    <div className="space-y-6">
      <PasswordSection />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {has2FA ? (
              <ShieldCheck className="size-5 text-green-500" />
            ) : (
              <ShieldOff className="size-5 text-muted-foreground" />
            )}
            {t("security.twoFactorTitle")}
          </CardTitle>
          <CardDescription>
            {has2FA ? t("security.enabledDescription") : t("security.disabledDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent>{has2FA ? <Disable2FASection /> : <Enable2FASection />}</CardContent>
      </Card>
      <DeleteAccountSection />
    </div>
  );
}

function DeleteAccountSection() {
  const { session: routeSession } = Route.useRouteContext();
  const { lang } = Route.useParams();
  const { t } = useTranslation(["settings", "common"]);
  const authSession = useAuthSession();
  const [open, setOpen] = useState(false);
  const [issue, setIssue] = useState<AccountDeletionIssue | null>(null);
  const [reauthenticating, setReauthenticating] = useState(false);
  const current =
    authSession.state.status === "authenticated" &&
    authSession.state.session.user.id === routeSession.user.id &&
    !authSession.meta.isDegraded
      ? authSession.state.session
      : null;
  const admin = isAdminRole(current?.user.role ?? routeSession.user.role) || issue === "admin";
  const recent = hasRecentDeletionProof(current?.session.authenticatedAt) && issue !== "reauth";
  const deletion = useMutation(
    orpc.settings.deleteAccount.mutationOptions({
      // Acceptance revokes this session. Its explicit identity-boundary load
      // owns navigation, just as the shared sign-out flow does.
      onMutate: () => {
        const undo = markExplicitSignOut();
        let redirected = false;
        const unsubscribe = subscribeDocumentIdentity(() => {
          // A session check can observe revocation before the response arrives.
          // The transport then quarantines its callback. Leave that document
          // with an honest uncertain acknowledgement instead of stranding it.
          if (!redirected && isDocumentReplaced()) {
            redirected = true;
            unsubscribe();
            leaveDocument(`/${lang}/login?accountDeletion=unconfirmed`);
          }
        });
        return { undo, unsubscribe };
      },
      onSuccess: (_result, _input, context) => {
        context?.unsubscribe();
        announceSessionChange();
        leaveDocument(`/${lang}/login?accountDeletion=pending`);
      },
      onError: (error, _input, context) => {
        context?.unsubscribe();
        const nextIssue = accountDeletionIssue(error);
        if (nextIssue === "unavailable") {
          // This refusal follows the durable fence: sessions are already
          // revoked, and background cleanup must retry its external register.
          announceSessionChange();
          leaveDocument(`/${lang}/login?accountDeletion=pending`);
          return;
        }
        context?.undo();
        setIssue(nextIssue);
      },
    }),
  );

  async function reauthenticate() {
    if (deletion.isPending || reauthenticating) return;
    setReauthenticating(true);
    const result = await signOutAndLeave(
      `/${lang}/login?redirectTo=${encodeURIComponent(`/${lang}/settings/security`)}`,
    );
    if (!result.ok) {
      setIssue("unknown");
      setReauthenticating(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("settings:security.deleteAccountTitle")}</CardTitle>
        <CardDescription>{t("settings:security.deleteAccountDescription")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">{t("settings:security.deleteAccountPlan")}</p>
        <p className="text-sm text-muted-foreground">
          {t("settings:security.deleteAccountProviderKey")}
        </p>
        <p className="text-sm text-muted-foreground">
          {t("settings:security.deleteAccountBackups")}
        </p>
        {admin ? (
          <p className="text-sm" role="status">
            {t("settings:security.deleteAccountAdmin")}
          </p>
        ) : !current ? (
          authSession.state.status === "pending" ? (
            <Skeleton className="h-11 w-48" />
          ) : (
            <div className="space-y-2">
              <p className="text-sm">{t("settings:security.deleteAccountSessionCheck")}</p>
              <Button
                type="button"
                variant="outline"
                className="min-h-[44px]"
                onClick={() => void authSession.actions.retry()}
              >
                {t("common:actions.tryAgain")}
              </Button>
            </div>
          )
        ) : !recent ? (
          <>
            <p className="text-sm">{t("settings:security.deleteAccountReauth")}</p>
            <Button
              type="button"
              variant="outline"
              className="min-h-[44px]"
              disabled={reauthenticating}
              onClick={() => void reauthenticate()}
            >
              {reauthenticating
                ? t("settings:security.deleteAccountSigningOut")
                : t("settings:security.deleteAccountSignInAgain")}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="destructive"
            className="min-h-[44px]"
            disabled={deletion.isPending}
            onClick={() => {
              if (!hasRecentDeletionProof(current.session.authenticatedAt)) {
                setIssue("reauth");
                return;
              }
              setIssue(null);
              setOpen(true);
            }}
          >
            {deletion.isPending
              ? t("settings:security.deleteAccountRequesting")
              : t("settings:security.deleteAccountAction")}
          </Button>
        )}
        {issue && issue !== "admin" && issue !== "reauth" ? (
          <p className="text-sm text-destructive" role="alert">
            {t(`settings:security.deleteAccountErrors.${issue}`)}
          </p>
        ) : null}
        <ConfirmDeleteDialog
          open={open}
          onOpenChange={setOpen}
          title={t("settings:security.deleteAccountTitle")}
          description={t("settings:security.deleteAccountConfirmation")}
          confirmToken="DELETE"
          typePrompt={t("settings:security.deleteAccountType")}
          copyAriaLabel={t("settings:security.deleteAccountCopy")}
          inputMode="text"
          confirmLabel={t("settings:security.deleteAccountAction")}
          pendingLabel={t("settings:security.deleteAccountRequesting")}
          isPending={deletion.isPending}
          disabled={!current || !recent || admin}
          onConfirm={(confirmation) => {
            if (confirmation !== "DELETE") return;
            if (!hasRecentDeletionProof(current?.session.authenticatedAt)) {
              setIssue("reauth");
              return;
            }
            setIssue(null);
            deletion.mutate({ confirmation });
          }}
        />
      </CardContent>
    </Card>
  );
}

function PasswordSection() {
  const { t } = useTranslation(["settings", "common"]);
  const {
    data: capabilities,
    isPending,
    isError,
    refetch,
  } = useQuery(orpc.auth.passwordCapabilities.queryOptions());

  if (isPending) {
    return <PasswordCardSkeleton />;
  }

  if (isError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{t("settings:security.passwordTitle")}</CardTitle>
          <CardDescription>{t("settings:security.passwordLoadError")}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" className="min-h-[44px]" onClick={() => refetch()}>
            {t("common:actions.tryAgain")}
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!capabilities.canChangePassword) {
    return null;
  }

  return <ChangePasswordCard />;
}

function PasswordCardSkeleton() {
  return (
    <Card>
      <CardHeader>
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-4 w-full max-w-md" />
      </CardHeader>
      <CardContent className="max-w-lg space-y-4">
        {["current", "new", "confirm"].map((field) => (
          <div key={field} className="space-y-2">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-8 max-md:min-h-11 w-full" />
          </div>
        ))}
        <Skeleton className="h-8 max-md:min-h-11 w-36" />
      </CardContent>
    </Card>
  );
}

function ChangePasswordCard() {
  const { t } = useTranslation(["settings", "validation", "auth"]);

  const form = useForm({
    defaultValues: {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
    validators: {
      onSubmit: z
        .object({
          currentPassword: z.string().min(1),
          newPassword: newPasswordSchema(),
          confirmPassword: z.string().min(1),
        })
        .refine((values) => values.newPassword === values.confirmPassword, {
          message: t("validation:passwordsMustMatch"),
          path: ["confirmPassword"],
        }),
    },
    onSubmit: async ({ value }) => {
      try {
        const result = await authClient.changePassword({
          currentPassword: value.currentPassword,
          newPassword: value.newPassword,
          revokeOtherSessions: true,
        });

        if (result.error) {
          if (result.error.code === "INVALID_PASSWORD") {
            setServerFieldError(
              form,
              "currentPassword",
              t("settings:security.currentPasswordMismatch"),
            );
            return;
          }
          toast.error(resolvePasswordChangeErrorMessage(result.error, t));
          return;
        }

        toast.success(t("settings:security.passwordChangedSuccess"));
        form.reset();
      } catch (error) {
        toast.error(resolvePasswordChangeErrorMessage(error, t));
      }
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound aria-hidden="true" className="size-5 text-muted-foreground" />
          {t("settings:security.passwordTitle")}
        </CardTitle>
        <CardDescription>{t("settings:security.passwordDescription")}</CardDescription>
      </CardHeader>
      <CardContent className="max-w-lg">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            form.handleSubmit();
          }}
        >
          <form.Field name="currentPassword">
            {(field) => (
              <TextField
                field={field}
                label={t("settings:security.currentPasswordLabel")}
                type="password"
                autoComplete="current-password"
                inputClassName="autofill:shadow-[inset_0_0_0px_1000px_var(--color-background)]"
              />
            )}
          </form.Field>

          <form.Field name="newPassword">
            {(field) => (
              <TextField
                field={field}
                label={t("settings:security.newPasswordLabel")}
                description={t("auth:fields.passwordRule", { min: PASSWORD_MIN_LENGTH })}
                type="password"
                autoComplete="new-password"
                inputClassName="autofill:shadow-[inset_0_0_0px_1000px_var(--color-background)]"
              />
            )}
          </form.Field>

          <form.Field name="confirmPassword">
            {(field) => (
              <TextField
                field={field}
                label={t("settings:security.confirmPasswordLabel")}
                type="password"
                autoComplete="new-password"
                inputClassName="autofill:shadow-[inset_0_0_0px_1000px_var(--color-background)]"
              />
            )}
          </form.Field>

          <p className="text-sm text-muted-foreground">
            {t("settings:security.passwordSessionRevocation")}
          </p>

          <form.Subscribe
            selector={(state) => ({
              canSubmit: state.canSubmit,
              isSubmitting: state.isSubmitting,
            })}
          >
            {({ canSubmit, isSubmitting }) => (
              <Button type="submit" className="min-h-[44px]" disabled={!canSubmit || isSubmitting}>
                {isSubmitting
                  ? t("settings:security.changingPassword")
                  : t("settings:security.changePassword")}
              </Button>
            )}
          </form.Subscribe>
        </form>
      </CardContent>
    </Card>
  );
}

function Enable2FASection() {
  const [step, setStep] = useState<"idle" | "password" | "setup" | "verify">("idle");
  const [password, setPassword] = useState("");
  const [totpURI, setTotpURI] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [verifyCode, setVerifyCode] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const { t } = useTranslation(["settings", "auth", "common"]);
  // Only for the SSO-only passwordless hint; while it loads the hint stays hidden.
  const { data: appConfig } = useQuery(orpc.appConfig.queryOptions());

  /** Cancel at any step: back to the Enable button, nothing kept. */
  const cancel = () => {
    setStep("idle");
    setPassword("");
    setPasswordError(null);
    setVerifyCode("");
    setCodeError(null);
    // The secret was never confirmed; enabling again asks for a new one.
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
        console.error("[settings.security.twoFactor.enable]", result.error);
        if (result.error.code === "INVALID_PASSWORD") {
          setPasswordError(t("auth:errors.invalidPassword"));
          passwordInput.current?.focus();
          passwordInput.current?.select();
          return;
        }
        toast.error(friendly(result.error, t("settings:security.couldNotStartSetup")));
        return;
      }
      if (result.data?.method !== "totp") {
        toast.error(t("settings:security.couldNotStartSetup"));
        return;
      }
      setTotpURI(result.data.totpURI || "");
      setBackupCodes(result.data.backupCodes || []);
      setStep("setup");
    } catch (err) {
      console.error("[settings.security.twoFactor.enable]", err);
      // Offline / unreachable say so; anything else keeps the setup copy.
      toast.error(friendly(err, t("settings:security.couldNotStartSetup")));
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
        console.error("[settings.security.twoFactor.verifyTotp]", result.error);
        // Only a wrong code goes under the field; a rate limit or a server
        // failure is not the code's fault, and the same code can be resent.
        if (isCodeRejection(result.error)) rejectCode();
        else toast.error(authRequestFailure(result.error));
        return;
      }
      toast.success(t("settings:security.enabledSuccess"));
      window.location.reload();
    } catch (err) {
      // The request itself failed (offline, server unreachable): the code was
      // never checked.
      console.error("[settings.security.twoFactor.verifyTotp]", err);
      toast.error(authRequestFailure(err));
    } finally {
      setIsLoading(false);
    }
  };

  const cancelButton = (
    <Button className="min-h-[44px]" variant="ghost" disabled={isLoading} onClick={cancel}>
      {t("common:actions.cancel")}
    </Button>
  );

  if (step === "idle") {
    return (
      <Button className="min-h-[44px]" onClick={() => setStep("password")}>
        {t("settings:security.enable2FA")}
      </Button>
    );
  }

  if (step === "password") {
    return (
      <div className="space-y-4 max-w-sm">
        <TwoFactorPasswordConfirm
          id="confirm-password"
          prompt={t("settings:security.confirmPasswordPrompt")}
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
        <div className="flex gap-2">
          <Button className="min-h-[44px]" onClick={handleEnable} disabled={isLoading}>
            {isLoading ? t("auth:twoFactor.settingUp") : t("auth:twoFactor.continue")}
          </Button>
          {cancelButton}
        </div>
      </div>
    );
  }

  if (step === "setup") {
    return (
      <div className="space-y-4 max-w-sm">
        <TwoFactorSetupDetails
          backupCodes={backupCodes}
          backupCodesLabel={t("settings:security.saveBackupCodes")}
          manualPrompt={t("settings:security.addKeyToApp")}
          qrPrompt={t("settings:security.scanQrPrompt")}
          totpURI={totpURI}
        />

        <div className="flex gap-2">
          <Button className="min-h-[44px]" onClick={() => setStep("verify")}>
            {t("settings:security.savedBackupCodes")}
          </Button>
          {cancelButton}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 max-w-sm">
      <p className="text-sm text-muted-foreground">{t("settings:security.verifyPrompt")}</p>
      <OneTimeCodeField
        id="setup-verify-code"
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
      <div className="flex gap-2">
        <Button
          className="min-h-[44px]"
          onClick={handleVerify}
          disabled={verifyCode.length !== ONE_TIME_CODE_LENGTH || isLoading}
        >
          {isLoading ? t("auth:twoFactor.verifying") : t("settings:security.verifyAndEnable")}
        </Button>
        {cancelButton}
      </div>
    </div>
  );
}

function Disable2FASection() {
  const [showConfirm, setShowConfirm] = useState(false);
  const [password, setPassword] = useState("");
  // Better-Auth refused the password: said under the field, as in the Enable
  // flow (`Enable2FASection` / `TwoFactorPasswordConfirm`), not only toasted.
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);
  const { t } = useTranslation(["settings", "auth", "common"]);
  const { data: appConfig } = useQuery(orpc.appConfig.queryOptions());
  const ssoEnabled = appConfig?.ssoEnabled === true;

  const handleDisable = async () => {
    // Enter reaches this without the button's `disabled` check; allow empty
    // passwords when SSO is enabled so passwordless SSO accounts can disable 2FA.
    if (isLoading || (!password && !ssoEnabled)) return;
    setIsLoading(true);
    try {
      const result = await authClient.twoFactor.disable({
        password,
      });
      if (result.error) {
        console.error("[settings.security.twoFactor.disable]", result.error);
        // A wrong password is the field's fault: put the mismatch copy right
        // under it and hand focus back with the text selected, ready to fix.
        // Everything else (rate limit, server failure, offline) is not the
        // field's fault and keeps the friendly toast.
        if (result.error.code === "INVALID_PASSWORD") {
          setPasswordError(t("settings:security.currentPasswordMismatch"));
          queueMicrotask(() => {
            passwordInput.current?.focus();
            passwordInput.current?.select();
          });
          return;
        }
        toast.error(friendly(result.error, t("settings:security.couldNotDisable")));
        return;
      }
      toast.success(t("settings:security.disabledSuccess"));
      window.location.reload();
    } catch (err) {
      console.error("[settings.security.twoFactor.disable]", err);
      toast.error(friendly(err, t("settings:security.couldNotDisable")));
    } finally {
      setIsLoading(false);
    }
  };

  if (!showConfirm) {
    return (
      <Button className="min-h-[44px]" variant="outline" onClick={() => setShowConfirm(true)}>
        {t("settings:security.disable2FA")}
      </Button>
    );
  }

  return (
    <div className="space-y-4 max-w-sm">
      <p className="text-sm text-muted-foreground">{t("settings:security.disablePrompt")}</p>
      <div className="space-y-2">
        <Label htmlFor="disable-password">{t("auth:fields.password")}</Label>
        <Input
          id="disable-password"
          ref={passwordInput}
          type="password"
          autoComplete="current-password"
          value={password}
          aria-invalid={passwordError ? true : undefined}
          aria-describedby={passwordError ? "disable-password-error" : undefined}
          onChange={(e) => {
            setPassword(e.target.value);
            setPasswordError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleDisable();
          }}
        />
        {passwordError && (
          <p id="disable-password-error" role="alert" className="text-sm text-destructive">
            {passwordError}
          </p>
        )}
      </div>
      <div className="flex gap-2">
        <Button
          className="min-h-[44px]"
          variant="destructive"
          onClick={handleDisable}
          disabled={(!password && !ssoEnabled) || isLoading}
        >
          {isLoading ? t("settings:security.disabling") : t("settings:security.disable")}
        </Button>
        <Button
          className="min-h-[44px]"
          variant="ghost"
          disabled={isLoading}
          onClick={() => {
            setPassword("");
            setPasswordError(null);
            setShowConfirm(false);
          }}
        >
          {t("common:actions.cancel")}
        </Button>
      </div>
    </div>
  );
}
