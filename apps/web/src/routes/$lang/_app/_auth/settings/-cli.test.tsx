import { CLI_INSTALL_AUTH_SCHEME } from "@cockpit-chess/config/cli";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const { install, copyActions } = vi.hoisted(() => ({
  install: vi.fn(),
  copyActions: [] as Array<() => Promise<void>>,
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => ({ options }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string }) =>
    queryKey === "install" ? { data: install() } : { isPending: true },
}));
vi.mock("@/utils/orpc", () => ({
  orpc: {
    cliAccess: {
      installCommand: { queryOptions: () => ({ queryKey: "install" }) },
      apiKeys: { list: { queryOptions: () => ({ queryKey: "list" }) } },
    },
  },
}));
vi.mock("@/components/cli/create-api-key-dialog", () => ({ CreateApiKeyDialog: () => null }));
vi.mock("@/components/cli/revoke-api-key-dialog", () => ({ RevokeApiKeyDialog: () => null }));
vi.mock("@/components/cli/runners-card", () => ({ RunnersCard: () => null }));
vi.mock("@cockpit-chess/ui/components/button", () => ({
  Button: ({
    "aria-label": label,
    onClick,
  }: {
    "aria-label"?: string;
    onClick: () => Promise<void>;
  }) => {
    if (label === "settings:cli.install.copyAriaLabel") copyActions.push(onClick);
    return <button type="button" aria-label={label} />;
  },
}));
vi.mock("@cockpit-chess/ui/components/sileo", () => ({ toast: { success: vi.fn() } }));
vi.mock("react-i18next", () => ({
  Trans: () => null,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en-US" } }),
}));

const { Route } = await import("./cli");
const Page = (
  Route as unknown as {
    options: { component: (() => ReactNode) & { preload?: () => Promise<void> } };
  }
).options.component;
await Page.preload?.();

afterEach(() => {
  copyActions.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("CLI installer display", () => {
  it("masks only the authorization token and copies both original commands", async () => {
    const token = "v1.fixture-payload.fixture_signature";
    const header = `${CLI_INSTALL_AUTH_SCHEME} ${token}`;
    const unix = `curl -fsSL -H "Authorization: ${header}" "https://example.test/api/cli/install.sh" | sh`;
    const windows = `irm -Headers @{ Authorization = "${header}" } "https://example.test/api/cli/install.ps1" | iex`;
    install.mockReturnValue({
      available: true,
      expiresAt: new Date(),
      unix,
      windows,
    });

    const html = renderToStaticMarkup(<Page />);
    expect(html).not.toContain(token);
    expect(html).toContain(
      `curl -fsSL -H &quot;Authorization: ${CLI_INSTALL_AUTH_SCHEME} ••••••••&quot; &quot;https://example.test/api/cli/install.sh&quot; | sh`,
    );
    expect(html).toContain(
      `irm -Headers @{ Authorization = &quot;${CLI_INSTALL_AUTH_SCHEME} ••••••••&quot; } &quot;https://example.test/api/cli/install.ps1&quot; | iex`,
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    for (const copy of copyActions) await copy();
    expect(writeText.mock.calls).toEqual([[unix], [windows]]);
  });

  it("masks a command in full if its authorization format is unrecognized", () => {
    install.mockReturnValue({
      available: true,
      expiresAt: new Date(),
      unix: "unknown-format fixture-token-unix",
      windows: "another-format fixture-token-windows",
    });

    const html = renderToStaticMarkup(<Page />);
    expect(html).not.toContain("fixture-token");
    expect(html.match(/••••••••/g)).toHaveLength(2);
  });
});
