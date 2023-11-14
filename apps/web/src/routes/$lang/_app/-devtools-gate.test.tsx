import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The TanStack Router/Query devtools are a DEV-only, opt-in affordance:
 * `import.meta.env.DEV && env.VITE_DEVTOOLS === "1"` (route.tsx). An unset
 * variable — the default for every clone and every deployment — renders
 * nothing, so the devtools packages stay out of a production bundle's graph
 * (the `DEV` constant is inlined `false` there, dead-branch eliminated).
 *
 * These tests can only exercise the runtime half (the flag comparison): the
 * test graph always has `DEV` true. The production half is structural —
 * `import.meta.env.DEV &&` comes first, so a minifier drops the whole branch —
 * and is covered by the vite build in `pnpm verify:fast`.
 */
const fixture = vi.hoisted(() => ({
  /** The `VITE_DEVTOOLS` value, as @cockpit-chess/env/web reports it. */
  devtools: undefined as string | undefined,
  routerDevtools: vi.fn(),
  queryDevtools: vi.fn(),
}));

vi.mock("@cockpit-chess/env/web", () => ({
  env: {
    get VITE_DEVTOOLS() {
      return fixture.devtools;
    },
  },
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  // The original for the route files' code-split loader (`lazyRouteComponent`).
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useParams: () => ({ lang: "en-US" }),
  }),
  Outlet: () => null,
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({}),
}));
// Spied devtools: the mocks record whether the gate mounted them at all.
vi.mock("@tanstack/react-query-devtools", () => ({
  ReactQueryDevtools: () => {
    fixture.queryDevtools();
    return null;
  },
}));
vi.mock("@tanstack/react-router-devtools", () => ({
  TanStackRouterDevtools: () => {
    fixture.routerDevtools();
    return null;
  },
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/admin-setup-banner", () => ({ AdminSetupBanner: () => null }));
vi.mock("@/components/bottom-nav", () => ({ default: () => null }));
vi.mock("@/components/header", () => ({ default: () => null }));
vi.mock("@/components/setup-key-banner", () => ({ SetupKeyBanner: () => null }));
vi.mock("@/components/route-content-skeleton", () => ({ RouteContentSkeleton: () => null }));
vi.mock("@/components/pull-to-refresh", () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/offline-band", () => ({ OfflineBand: () => null }));
vi.mock("@/hooks/use-document-lang", () => ({ useDocumentLang: () => {} }));
vi.mock("@/hooks/use-user-locale-sync", () => ({ useUserLocaleSync: () => {} }));
vi.mock("@/hooks/use-session-hint-sync", () => ({ useSessionHintSync: () => {} }));
vi.mock("@/hooks/use-reload-on-identity-change", () => ({
  useReloadOnIdentityChange: () => {},
}));
vi.mock("@/hooks/use-mobile-keyboard", () => ({ useMobileKeyboard: () => false }));
vi.mock("@/hooks/use-mount-effect", () => ({ useMountEffect: () => {} }));
vi.mock("@/lib/app-shell-hydration", () => ({ markAppShellHydrated: () => {} }));
vi.mock("@/lib/session-unconfirmed", () => ({
  SessionUnconfirmed: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/main-scroller", () => ({ MAIN_SCROLLER_ID: "main-content" }));

const { Route: AppRoute } = await import("@/routes/$lang/_app/route");

type LazyComponent = (() => ReactNode) & { preload?: () => Promise<void> };
const AppShell = (AppRoute as unknown as { options: { component: LazyComponent } }).options
  .component;
await AppShell.preload?.();

function renderShell(): string {
  return renderToStaticMarkup(<AppShell />);
}

beforeEach(() => {
  fixture.devtools = undefined;
  fixture.routerDevtools.mockClear();
  fixture.queryDevtools.mockClear();
});

describe("the TanStack devtools gate", () => {
  it("renders no devtools by default (VITE_DEVTOOLS unset)", () => {
    expect(renderShell()).not.toContain("devtools");
    expect(fixture.routerDevtools).not.toHaveBeenCalled();
    expect(fixture.queryDevtools).not.toHaveBeenCalled();
  });

  it("renders no devtools for any value other than '1'", () => {
    fixture.devtools = "0";
    renderShell();
    expect(fixture.routerDevtools).not.toHaveBeenCalled();
    expect(fixture.queryDevtools).not.toHaveBeenCalled();

    fixture.devtools = "true";
    renderShell();
    expect(fixture.routerDevtools).not.toHaveBeenCalled();
    expect(fixture.queryDevtools).not.toHaveBeenCalled();
  });

  it("mounts both devtools only when VITE_DEVTOOLS is exactly '1'", () => {
    fixture.devtools = "1";
    renderShell();
    expect(fixture.routerDevtools).toHaveBeenCalled();
    expect(fixture.queryDevtools).toHaveBeenCalled();
  });
});
