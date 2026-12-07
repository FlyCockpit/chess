import enAuth from "@cockpit-chess/locales/src/en-US/auth.json";
import enCommon from "@cockpit-chess/locales/src/en-US/common.json";
import enNav from "@cockpit-chess/locales/src/en-US/nav.json";
import { createInstance } from "i18next";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every auth page has exactly one h1, its card's title (`AuthCard`), in each
 * of its states, and no `role="heading"` stand-in: sign-in, sign-up, forgot
 * and reset password, verify email, the "unable to connect" card, the forced
 * 2FA takeover and the CLI device approval page. Route files cannot hold
 * tests, so the routes are rendered from here.
 */
const fixture = vi.hoisted(() => ({
  config: undefined as Record<string, unknown> | undefined,
  search: {} as Record<string, unknown>,
  authenticated: false,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  // The original for the route files' code-split loader (`lazyRouteComponent`).
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useParams: () => ({ lang: "en-US" }),
    useSearch: () => fixture.search,
    useRouteContext: () => ({ session: { user: { id: "u1", role: "admin" } } }),
  }),
  redirect: (options: unknown) => ({ redirect: options }),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ invalidate: vi.fn() }),
  useLocation: () => "",
  useParams: () => ({ lang: "en-US" }),
  Outlet: () => null,
  Link: ({
    to,
    search,
    className,
    children,
  }: {
    to: string;
    search?: { redirectTo?: string };
    className?: string;
    children: ReactNode;
  }) => (
    <a data-to={to} data-redirect={search?.redirectTo} className={className ?? ""}>
      {children}
    </a>
  ),
}));
vi.mock("@tanstack/react-query", () => ({
  queryOptions: (options: unknown) => options,
  useQuery: () => ({ data: fixture.config, isPending: false, isError: false, refetch: vi.fn() }),
  useMutation: () => ({ mutateAsync: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
}));
vi.mock("@/utils/orpc", () => ({
  orpc: {
    appConfig: { queryOptions: () => ({}), queryKey: () => ["appConfig"], call: async () => ({}) },
    settings: { getAll: { queryOptions: () => ({}) } },
    setup: { claimFirstAdmin: { mutationOptions: () => ({}) } },
  },
}));
vi.mock("@/hooks/use-auth-session", () => ({
  useAuthSession: () => ({
    state: fixture.authenticated
      ? { status: "authenticated", session: { user: { id: "u1" } } }
      : { status: "anonymous" },
    actions: { retry: vi.fn() },
  }),
}));
vi.mock("@/hooks/use-peer-session-change", () => ({ usePeerSessionChange: () => {} }));
vi.mock("@/utils/two-factor-policy", () => ({
  twoFactorEnrollmentState: () => ({ status: "blocked" }),
}));
vi.mock("@cockpit-chess/env/web", () => ({ env: { VITE_APP_NAME: "Northwind" } }));
vi.mock("@/lib/auth-client", () => ({ authClient: {} }));
vi.mock("@/server/auth-session", () => ({
  getRouteSession: vi.fn(async () => ({ status: "resolved", session: null })),
  getSessionCookieHint: vi.fn(async () => false),
}));

const { AuthConfigGate } = await import("@/components/auth/auth-config-gate");
const { SignupCreatedCard } = await import("@/components/auth/signup-created-card");
const routes = {
  login: (await import("@/routes/$lang/_app/login")).Route,
  signup: (await import("@/routes/$lang/_app/signup")).Route,
  forgot: (await import("@/routes/$lang/_app/forgot-password")).Route,
  reset: (await import("@/routes/$lang/_app/reset-password")).Route,
  verify: (await import("@/routes/$lang/_app/verify-email")).Route,
  auth: (await import("@/routes/$lang/_app/_auth")).Route,
  device: (await import("@/routes/$lang/_app/_auth/device")).Route,
};

type LazyComponent = (() => ReactNode) & { preload?: () => Promise<void> };
const component = (route: unknown) =>
  (route as { options: { component: LazyComponent } }).options.component;
// Route components are code-split: load the real ones before rendering them.
for (const route of Object.values(routes)) await component(route).preload?.();

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: "en-US",
    resources: { "en-US": { auth: enAuth, common: enCommon, nav: enNav } },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});
beforeEach(() => {
  fixture.config = undefined;
  fixture.search = {};
  fixture.authenticated = false;
});

function render(node: ReactNode): string {
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
}

/** The text of every h1 in the markup; no ARIA stand-ins for a heading. */
function h1s(html: string): string[] {
  expect(html).not.toContain('role="heading"');
  return [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map(([, inner = ""]) =>
    inner.replace(/<[^>]*>/g, ""),
  );
}

const OPEN = { signupEnabled: true, adminBootstrapSignupEnabled: false, emailEnabled: true };
const BOOTSTRAP = { signupEnabled: false, adminBootstrapSignupEnabled: true, emailEnabled: true };
const BOOTSTRAP_SMTP_AND_TOKEN = {
  signupEnabled: false,
  adminBootstrapSignupEnabled: true,
  bootstrapSetupState: "available" as const,
  emailEnabled: true,
};
const SETUP_NO_SMTP = {
  signupEnabled: false,
  adminBootstrapSignupEnabled: false,
  bootstrapSetupState: "available" as const,
  emailEnabled: false,
};
const CLOSED = { signupEnabled: false, adminBootstrapSignupEnabled: false, emailEnabled: true };
const FORCE_SSO = {
  signupEnabled: true,
  forceSso: true,
  ssoEnabled: true,
  ssoProviderName: "Okta",
};

describe("one h1 per auth page: the card's title", () => {
  it("offers terms and privacy before submitting signup, without asserting clickwrap acceptance", () => {
    fixture.config = OPEN;
    const Page = component(routes.signup);
    const html = render(<Page />);
    expect(html).toContain(enCommon.legal.signupIntro);
    expect(html).toContain('data-to="/$lang/terms"');
    expect(html).toContain('data-to="/$lang/privacy"');
    expect(html.indexOf(enCommon.legal.signupIntro)).toBeLessThan(html.indexOf("<form"));
  });

  it.each([
    ["sign-in", routes.login, OPEN, {}, enAuth.login.signinTitle],
    ["sign-up, open", routes.signup, OPEN, {}, enAuth.login.createAccount],
    ["sign-up, bootstrap", routes.signup, BOOTSTRAP, {}, enAuth.signupMode.setupTitle],
    ["sign-up, closed", routes.signup, CLOSED, {}, enAuth.signupMode.closedTitle],
    ["sign-up, SSO required", routes.signup, FORCE_SSO, {}, enAuth.login.ssoRequiredTitle],
    ["forgot password", routes.forgot, OPEN, {}, enAuth.forgotPassword.title],
    ["reset password", routes.reset, OPEN, { token: "t" }, enAuth.resetPassword.title],
    ["reset password, bad link", routes.reset, OPEN, {}, enAuth.resetPassword.invalidTitle],
    [
      "set password, bad link",
      routes.reset,
      OPEN,
      { setup: 1 },
      enAuth.resetPassword.setup.invalidTitle,
    ],
    ["verify email", routes.verify, OPEN, {}, enAuth.verifyEmail.pendingTitle],
    ["verify email, done", routes.verify, OPEN, { ok: 1 }, enAuth.verifyEmail.successTitle],
    ["forced 2FA takeover", routes.auth, {}, {}, enAuth.twoFactor.requiredTitle],
    ["CLI device approval", routes.device, OPEN, {}, enAuth.device.title],
  ])("%s", (_name, route, config, search, title) => {
    fixture.config = config;
    fixture.search = search;
    const Page = component(route);
    expect(h1s(render(<Page />))).toEqual([title]);
  });

  it("unable to connect", () => {
    const html = render(
      <AuthConfigGate isPending={false} isError onRetry={() => {}}>
        <p>form</p>
      </AuthConfigGate>,
    );
    expect(h1s(html)).toEqual([enAuth.login.unableToConnect]);
  });
});

describe("verification page destination links", () => {
  it.each([{}, { ok: true }, { ok: true, error: "TOKEN_EXPIRED" }])(
    "keeps the destination on sign-in links for %j",
    (search) => {
      fixture.config = OPEN;
      fixture.search = { ...search, redirectTo: "/en-US/?tab=studio" };
      const Page = component(routes.verify);
      expect(render(<Page />)).toContain('data-redirect="/en-US/?tab=studio"');
    },
  );

  it.each([
    ["/en-US/?tab=studio", "/en-US/?tab=studio"],
    ["https://evil.example/", "/en-US"],
  ])("uses a safe continuation for an already signed-in visitor: %s", (redirectTo, expected) => {
    fixture.authenticated = true;
    fixture.config = OPEN;
    fixture.search = { ok: true, redirectTo };
    const Page = component(routes.verify);
    expect(render(<Page />)).toContain(`data-to="${expected}"`);
  });
});

describe("verify-email without resend form", () => {
  it.each([
    [{}, enAuth.verifyEmail.pendingDescriptionNoResend, enAuth.verifyEmail.pendingDescription],
    [
      { ok: true, error: "TOKEN_EXPIRED" },
      enAuth.verifyEmail.invalidDescriptionNoResend,
      enAuth.verifyEmail.invalidDescription,
    ],
  ])("omits enter-your-email prompt when email is disabled (%j)", (search, shown, hidden) => {
    fixture.config = { ...OPEN, emailEnabled: false };
    fixture.search = search;
    const Page = component(routes.verify);
    const html = render(<Page />).replaceAll("&#x27;", "'");
    expect(html).toContain(shown);
    expect(html).toContain(enAuth.verifyEmail.emailUnavailable);
    expect(html).not.toContain(hidden);
  });

  it("points SSO-only deployments to SSO sign-in without emailUnavailable copy", () => {
    fixture.config = FORCE_SSO;
    fixture.search = {};
    const Page = component(routes.verify);
    const html = render(<Page />).replaceAll("&#x27;", "'");
    expect(html).toContain(enAuth.login.ssoRequiredDescription);
    expect(html).not.toContain(enAuth.verifyEmail.emailUnavailable);
    expect(html).not.toContain(enAuth.verifyEmail.pendingDescription);
  });
});

function links(html: string) {
  return [...html.matchAll(/<a data-to="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map(
    ([, to = "", inner = ""]) => ({ to, text: inner.replace(/<[^>]*>/g, "") }),
  );
}

describe("sign-in and /signup modes", () => {
  it("titles sign-in neutrally as Sign In", () => {
    fixture.config = OPEN;
    const Page = component(routes.login);
    expect(render(<Page />)).toContain(`>${enAuth.login.signinTitle}<`);
    expect(enAuth.login.signinTitle).toBe("Sign In");
  });

  it("shows invite-only copy on sign-in when closed, setup hint on bootstrap, nothing under forceSso", () => {
    const Page = component(routes.login);

    fixture.config = OPEN;
    expect(
      links(render(<Page />))
        .filter((l) => l.to === "/$lang/signup")
        .map((l) => l.text),
    ).toEqual([enAuth.login.signupHint]);

    fixture.config = BOOTSTRAP;
    expect(
      links(render(<Page />))
        .filter((l) => l.to === "/$lang/signup")
        .map((l) => l.text),
    ).toEqual([enAuth.signupMode.setupHint]);

    fixture.config = SETUP_NO_SMTP;
    const setupLoginHtml = render(<Page />);
    expect(
      links(setupLoginHtml)
        .filter((l) => l.to === "/$lang/setup")
        .map((l) => l.text),
    ).toEqual([enAuth.signupMode.setupHint]);
    expect(links(setupLoginHtml).filter((l) => l.to === "/$lang/signup")).toEqual([]);

    fixture.config = CLOSED;
    const closedHtml = render(<Page />);
    expect(links(closedHtml).filter((l) => l.to === "/$lang/signup")).toEqual([]);
    expect(closedHtml).toContain(enAuth.signupMode.inviteOnly);

    fixture.config = FORCE_SSO;
    const ssoHtml = render(<Page />);
    expect(ssoHtml).toContain(enAuth.login.ssoOnlyDescription.replace("{{provider}}", "Okta"));
    expect(links(ssoHtml).filter((l) => l.to === "/$lang/signup")).toEqual([]);
    expect(ssoHtml).not.toContain(enAuth.signupMode.inviteOnly);
  });

  it("shows the password rule up front on /signup open and renders closed/bootstrap cards", () => {
    const Page = component(routes.signup);

    fixture.config = OPEN;
    const openHtml = render(<Page />);
    const rule = enAuth.fields.passwordRule.replace("{{min}}", "12");
    const descMatch = openHtml.match(/<div id="([^"]*-password-description)"[^>]*>([^<]*)<\/div>/);
    expect(descMatch?.[2]).toBe(rule);
    const input = openHtml.match(/<input[^>]*name="password"[^>]*>/)?.[0] ?? "";
    expect(input).toContain(`aria-describedby="${descMatch?.[1]}"`);
    expect(input).not.toContain('aria-invalid="');

    fixture.config = BOOTSTRAP;
    const bootHtml = render(<Page />);
    expect(bootHtml).toContain(enAuth.signupMode.setupTitle);
    expect(bootHtml).toContain(enAuth.signupMode.setupOthers);
    expect(bootHtml).toContain('name="password"');

    fixture.config = BOOTSTRAP_SMTP_AND_TOKEN;
    const bootTokenHtml = render(<Page />);
    expect(bootTokenHtml).toContain(enAuth.signupMode.setupTitle);
    expect(
      links(bootTokenHtml)
        .filter((l) => l.to === "/$lang/setup")
        .map((l) => l.text),
    ).toEqual([enAuth.signupMode.setupLogTokenLink]);

    fixture.config = SETUP_NO_SMTP;
    const setupSignupHtml = render(<Page />);
    expect(setupSignupHtml).toContain(enAuth.bootstrapSetup.title);
    expect(
      links(setupSignupHtml)
        .filter((l) => l.to === "/$lang/setup")
        .map((l) => l.text),
    ).toEqual([enAuth.bootstrapSetup.title]);
    expect(setupSignupHtml).not.toContain("<input");

    fixture.config = CLOSED;
    const closedHtml = render(<Page />);
    expect(closedHtml).toContain(enAuth.signupMode.closedTitle);
    expect(closedHtml).toContain(enAuth.signupMode.closedDescription);
    expect(closedHtml).not.toContain("<input");
    expect(
      links(closedHtml)
        .filter((l) => l.to === "/$lang/login")
        .map((l) => l.text),
    ).toEqual([enAuth.login.signIn]);
  });

  it("lets closed /signup render its card in beforeLoad while forceSso still redirects", async () => {
    const beforeLoad = (
      routes.signup as unknown as {
        options: { beforeLoad: (ctx: unknown) => Promise<void> };
      }
    ).options.beforeLoad;
    const ctx = (config: Record<string, unknown>) => ({
      context: { queryClient: { ensureQueryData: async () => config } },
      params: { lang: "en-US" },
      search: {},
    });
    await expect(beforeLoad(ctx(CLOSED))).resolves.toBeUndefined();
    await expect(beforeLoad(ctx(FORCE_SSO))).rejects.toMatchObject({
      redirect: { to: "/$lang/login" },
    });
  });

  it("SignupCreatedCard shows resend with redirectTo when email is on and omits it when off", () => {
    const withMail = render(
      <SignupCreatedCard
        lang="en-US"
        email="ada@example.test"
        canResend={true}
        redirectTo="/en-US/?tab=studio"
      />,
    ).replaceAll("&#x27;", "'");
    expect(withMail).toContain(enAuth.verifyEmail.sentTitle);
    expect(withMail).toContain(enAuth.verifyEmail.resend);
    expect(withMail).toContain('data-redirect="/en-US/?tab=studio"');

    const noMail = render(
      <SignupCreatedCard
        lang="en-US"
        email="ada@example.test"
        canResend={false}
        redirectTo={undefined}
      />,
    ).replaceAll("&#x27;", "'");
    expect(noMail).toContain(enAuth.verifyEmail.pendingTitle);
    expect(noMail).not.toContain(enAuth.verifyEmail.resend);
  });
});
