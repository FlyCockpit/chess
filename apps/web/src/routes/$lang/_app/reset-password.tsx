import { Button, buttonVariants } from "@cockpit-chess/ui/components/button";
import { toast } from "@cockpit-chess/ui/components/sileo";
import { TextField } from "@cockpit-chess/ui/components/text-field";
import { cn } from "@cockpit-chess/ui/lib/utils";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import z from "zod";
import { AuthConfigGate } from "@/components/auth/auth-config-gate";
import { AuthCard } from "@/components/auth/auth-screen";
import { InlineRetry } from "@/components/inline-retry";
import { authClient } from "@/lib/auth-client";
import { markAnonymousOnlyRoute } from "@/lib/document-identity";
import { newPasswordSchema, PASSWORD_MIN_LENGTH } from "@/lib/password-policy";
import { ensureRouteQuery } from "@/lib/route-query";
import { resolveRouteSession } from "@/lib/route-session";
import { decideAnonymousOnlyRouteAccess } from "@/lib/route-session-access";
import { friendly, isErrorCode, isRateLimit } from "@/utils/friendly-error";
import { orpc } from "@/utils/orpc";

export const Route = createFileRoute("/$lang/_app/reset-password")({
  staticData: { pendingShape: "form", pendingWidth: "narrow" },
  validateSearch: (search: Record<string, unknown>) => ({
    token: typeof search.token === "string" ? search.token : undefined,
    error: typeof search.error === "string" ? search.error : undefined,
    // Set by the admin-invite link (packages/api/src/lib/set-password-link.ts):
    // the same reset token flow, with "set your password" copy. The search
    // parser may hand `1` back as a number.
    invite: search.invite === 1 || search.invite === "1" ? (1 as const) : undefined,
    // Set by the SETUP_KEY first-admin link (packages/api/src/lib/admin-bootstrap.ts):
    // its token is spent by `setup.claimFirstAdmin`, not by Better-Auth, and
    // the page shows "set your password" copy. The search parser may hand `1`
    // back as a number.
    setup: search.setup === 1 || search.setup === "1" ? (1 as const) : undefined,
  }),
  beforeLoad: async ({ context, params }) => {
    const decision = decideAnonymousOnlyRouteAccess(await resolveRouteSession());
    if (decision.kind === "error") throw new Error("Route session unavailable");
    if (decision.kind === "redirect-authenticated") {
      throw redirect({ to: "/$lang/settings/security", params: { lang: params.lang } });
    }
    // Same SSO deflection as signup: an SSO-only org has no password flow.
    const cfg = await ensureRouteQuery(context.queryClient, orpc.appConfig.queryKey(), () =>
      orpc.appConfig.call(),
    );
    if (cfg.forceSso) {
      throw redirect({
        to: "/$lang/login",
        params: { lang: params.lang },
        search: { redirectTo: undefined },
      });
    }
  },
  component: ResetPasswordPage,
});

function ResetPasswordPage() {
  markAnonymousOnlyRoute();
  const { lang } = Route.useParams();
  const { token, error, invite, setup } = Route.useSearch();
  const isSetup = setup === 1;
  const isInvite = invite === 1 && !isSetup;
  const {
    isPending: configPending,
    // Only a first load that failed: a failed background refetch (refocus,
    // reconnect) keeps the loaded config and the form with what was typed.
    isLoadingError: configError,
    refetch: refetchConfig,
  } = useQuery(orpc.appConfig.queryOptions());
  const { t } = useTranslation(["auth", "common"]);
  // Better-Auth redirects here with `?error=INVALID_TOKEN` for a bad token; a
  // token that validates on request but is rejected at reset time (or a setup
  // link whose fixed email is already taken) flips this to a terminal state.
  const [rejectionState, setRejectionState] = useState<"invalid" | "emailTaken" | null>(null);

  const isEmailTaken = Boolean(token) && !error && rejectionState === "emailTaken";

  return (
    <AuthConfigGate
      isPending={configPending}
      isError={configError}
      onRetry={() => refetchConfig()}
      fields={2}
    >
      {!token || error || rejectionState ? (
        isSetup ? (
          // A setup link is re-issued from the deploy, not by email.
          <AuthCard
            title={
              isEmailTaken
                ? t("auth:resetPassword.setup.emailTakenTitle")
                : t("auth:resetPassword.setup.invalidTitle")
            }
            description={
              isEmailTaken
                ? t("auth:resetPassword.setup.emailTakenDescription")
                : t("auth:resetPassword.setup.invalidDescription")
            }
          >
            <Link
              to="/$lang/login"
              params={{ lang }}
              search={{ redirectTo: undefined }}
              className={cn(buttonVariants({ variant: "outline" }), "min-h-[44px] w-full")}
            >
              {t("auth:forgotPassword.backToLogin")}
            </Link>
          </AuthCard>
        ) : (
          <AuthCard
            title={
              isInvite
                ? t("auth:resetPassword.invite.invalidTitle")
                : t("auth:resetPassword.invalidTitle")
            }
            description={
              isInvite
                ? t("auth:resetPassword.invite.invalidDescription")
                : t("auth:resetPassword.invalidDescription")
            }
          >
            <Link
              to="/$lang/forgot-password"
              params={{ lang }}
              search={{ redirectTo: undefined }}
              className={cn(buttonVariants(), "min-h-[44px] w-full")}
            >
              {t("auth:resetPassword.requestNewLink")}
            </Link>
          </AuthCard>
        )
      ) : (
        <AuthCard
          title={
            isSetup
              ? t("auth:resetPassword.setup.title")
              : isInvite
                ? t("auth:resetPassword.invite.title")
                : t("auth:resetPassword.title")
          }
          description={
            isSetup
              ? t("auth:resetPassword.setup.description")
              : isInvite
                ? t("auth:resetPassword.invite.description")
                : t("auth:resetPassword.description")
          }
        >
          <ResetPasswordForm
            lang={lang}
            token={token}
            isSetup={isSetup}
            isInvite={isInvite}
            onRejected={setRejectionState}
          />
        </AuthCard>
      )}
    </AuthConfigGate>
  );
}

/** `setup.claimFirstAdmin` refused the link itself (expired, replaced, used). */
function isSetupLinkInvalid(error: unknown): boolean {
  return isErrorCode(error, "SETUP_LINK_INVALID");
}

function ResetPasswordForm({
  lang,
  token,
  isSetup,
  isInvite,
  onRejected,
}: {
  lang: string;
  token: string;
  isSetup: boolean;
  isInvite: boolean;
  onRejected: (reason: "invalid" | "emailTaken") => void;
}) {
  const navigate = useNavigate();
  const { t } = useTranslation(["auth", "validation"]);
  const [retryable, setRetryable] = useState(false);
  // Errors are toasted below (a terminal setup error also swaps in a recovery
  // card), so the global mutation toast would only repeat them.
  const claimSetupLink = useMutation(
    orpc.setup.claimFirstAdmin.mutationOptions({ meta: { skipGlobalErrorToast: true } }),
  );

  /** The SETUP_KEY link: spent by our own procedure. True when the password is set. */
  async function claimFirstAdmin(newPassword: string): Promise<boolean> {
    try {
      await claimSetupLink.mutateAsync({ token, newPassword });
      return true;
    } catch (err) {
      console.error("[reset-password.setup]", err);
      if (isSetupLinkInvalid(err)) {
        // Setup links are re-issued from the deploy, never "requested": match the card.
        toast.error(t("auth:resetPassword.setup.invalidTitle"));
        onRejected("invalid");
        return false;
      }
      if (isErrorCode(err, "SETUP_EMAIL_TAKEN")) {
        // The claim answered 409 SETUP_EMAIL_TAKEN (routers/setup.ts): the
        // email is fixed in the bootstrap token and cannot be edited on this
        // password-only form, so retrying only wastes the claim budget. Swap
        // the form out for instructions to re-run `pnpm deploy:generate-admin`
        // with an unused email.
        toast.error(t("auth:resetPassword.setup.emailTakenTitle"));
        onRejected("emailTaken");
        return false;
      }
      toast.error(friendly(err));
      return false;
    }
  }

  const form = useForm({
    defaultValues: { newPassword: "", confirmPassword: "" },
    onSubmit: async ({ value }) => {
      setRetryable(false);
      if (isSetup) {
        if (!(await claimFirstAdmin(value.newPassword))) return;
        toast.success(t("auth:resetPassword.setup.success"));
        navigate({ to: "/$lang/login", params: { lang }, search: { redirectTo: undefined } });
        return;
      }
      const result = await authClient.resetPassword({
        newPassword: value.newPassword,
        token,
      });
      if (result.error) {
        if (result.error.status === 503) {
          setRetryable(true);
          return;
        }
        if (isRateLimit(result.error)) {
          toast.error(friendly(result.error));
          return;
        }
        console.error("[reset-password.reset]", result.error);
        // Only a rejected token (expired / already used) is terminal: surface
        // the invalid state with a path back to forgot-password. Any other
        // failure (network, password policy, server error) leaves the form up
        // so the user can retry with the same, still-valid link.
        if (result.error.code === "INVALID_TOKEN") {
          toast.error(t("auth:resetPassword.failed"));
          onRejected("invalid");
          return;
        }
        toast.error(friendly(result.error));
        return;
      }
      toast.success(
        isInvite ? t("auth:resetPassword.invite.success") : t("auth:resetPassword.success"),
      );
      navigate({ to: "/$lang/login", params: { lang }, search: { redirectTo: undefined } });
    },
    validators: {
      // Standard checks (min length, required) localize through the global Zod
      // error map; only the cross-field match needs an explicit message, which
      // lives in the `validation` namespace.
      onSubmit: z
        .object({
          // The same length rule Better-Auth enforces (lib/password-policy.ts).
          newPassword: newPasswordSchema(),
          // Only has to match; the rule is reported once, on the new password.
          confirmPassword: z.string().min(1),
        })
        .refine((v) => v.newPassword === v.confirmPassword, {
          message: t("validation:passwordsMustMatch"),
          path: ["confirmPassword"],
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
      {retryable && (
        <InlineRetry
          message={t("auth:resetPassword.retryable")}
          onRetry={() => void form.handleSubmit()}
          variant="destructive"
        />
      )}
      <form.Field name="newPassword">
        {(field) => (
          <TextField
            field={field}
            label={t("auth:resetPassword.newPasswordLabel")}
            description={t("auth:fields.passwordRule", { min: PASSWORD_MIN_LENGTH })}
            type="password"
            autoComplete="new-password"
          />
        )}
      </form.Field>

      <form.Field name="confirmPassword">
        {(field) => (
          <TextField
            field={field}
            label={t("auth:resetPassword.confirmPasswordLabel")}
            type="password"
            autoComplete="new-password"
          />
        )}
      </form.Field>

      <form.Subscribe
        selector={(state) => ({ canSubmit: state.canSubmit, isSubmitting: state.isSubmitting })}
      >
        {({ canSubmit, isSubmitting }) => (
          <Button
            type="submit"
            className="min-h-[44px] w-full"
            disabled={!canSubmit || isSubmitting}
          >
            {isSetup
              ? isSubmitting
                ? t("auth:resetPassword.setup.submitting")
                : t("auth:resetPassword.setup.submit")
              : isInvite
                ? isSubmitting
                  ? t("auth:resetPassword.invite.submitting")
                  : t("auth:resetPassword.invite.submit")
                : isSubmitting
                  ? t("auth:resetPassword.resetting")
                  : t("auth:resetPassword.submit")}
          </Button>
        )}
      </form.Subscribe>
    </form>
  );
}
