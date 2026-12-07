import { APIError } from "better-auth/api";
import { describe, expect, it, vi } from "vitest";
import {
  enforceTwoFactorEnableIssuer,
  formatTwoFactorTotpUri,
  postProcessTwoFactorTotpUriResponse,
  resolveTwoFactorIconUrl,
  resolveTwoFactorIssuer,
  TWO_FACTOR_ENABLE_PATH,
  TWO_FACTOR_GET_TOTP_URI_PATH,
  TWO_FACTOR_ICON_PATH,
} from "./two-factor-issuer";

describe("resolveTwoFactorIssuer", () => {
  it("defaults to the product display name when unset, empty, or whitespace-only", () => {
    expect(resolveTwoFactorIssuer(undefined)).toBe("Cockpit Chess");
    expect(resolveTwoFactorIssuer("")).toBe("Cockpit Chess");
    expect(resolveTwoFactorIssuer("   \t\n  ")).toBe("Cockpit Chess");
  });

  it("preserves custom display names verbatim after trimming outer whitespace", () => {
    expect(resolveTwoFactorIssuer("Northwind Chess Club")).toBe("Northwind Chess Club");
    expect(resolveTwoFactorIssuer("  Acme & Co. (EU)  ")).toBe("Acme & Co. (EU)");
    expect(resolveTwoFactorIssuer("Café Échecs")).toBe("Café Échecs");
  });

  it("strips colons and ASCII control characters so the issuer never breaks Key URI labels", () => {
    expect(resolveTwoFactorIssuer("Northwind: Chess")).toBe("Northwind Chess");
    expect(resolveTwoFactorIssuer("Foo:Bar:Baz")).toBe("Foo Bar Baz");
    expect(resolveTwoFactorIssuer("Chess\r\nClub\u0000Pro")).toBe("Chess Club Pro");
    expect(resolveTwoFactorIssuer(":::")).toBe("Cockpit Chess");
    expect(resolveTwoFactorIssuer("\t:\n")).toBe("Cockpit Chess");
    expect(resolveTwoFactorIssuer(":::", "Fallback: Name")).toBe("Fallback Name");
    expect(resolveTwoFactorIssuer(":::", ":::")).toBe("Cockpit Chess");
  });
});

describe("resolveTwoFactorIconUrl", () => {
  it("builds the absolute 512px PNG URL from http(s) origins", () => {
    expect(resolveTwoFactorIconUrl("https://chess.example.test")).toBe(
      `https://chess.example.test${TWO_FACTOR_ICON_PATH}`,
    );
    expect(resolveTwoFactorIconUrl("https://chess.example.test/ignored/path?x=1#y")).toBe(
      "https://chess.example.test/pwa-512x512.png",
    );
    expect(resolveTwoFactorIconUrl("http://localhost:3001/")).toBe(
      "http://localhost:3001/pwa-512x512.png",
    );
  });

  it("returns undefined for missing, malformed, or non-http(s) origins", () => {
    expect(resolveTwoFactorIconUrl(undefined)).toBeUndefined();
    expect(resolveTwoFactorIconUrl("")).toBeUndefined();
    expect(resolveTwoFactorIconUrl("not-a-url")).toBeUndefined();
    expect(resolveTwoFactorIconUrl("javascript:alert(1)")).toBeUndefined();
    expect(resolveTwoFactorIconUrl("data:image/png;base64,abc")).toBeUndefined();
  });
});

describe("formatTwoFactorTotpUri", () => {
  const BASE_URI =
    "otpauth://totp/OldSlug:alice%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=OldSlug&digits=6&period=30";

  it("applies the default display name, URL-encoded image param, and RFC 3986 %20 encoding", () => {
    const formatted = formatTwoFactorTotpUri(BASE_URI, {
      origin: "https://chess.example.test",
    });

    expect(formatted).toBe(
      "otpauth://totp/Cockpit%20Chess:alice%40example.test" +
        "?secret=JBSWY3DPEHPK3PXP" +
        "&issuer=Cockpit%20Chess" +
        "&digits=6" +
        "&period=30" +
        "&image=https%3A%2F%2Fchess.example.test%2Fpwa-512x512.png",
    );

    const parsed = new URL(formatted);
    expect(parsed.protocol).toBe("otpauth:");
    expect(parsed.host).toBe("totp");
    expect(parsed.pathname).toBe("/Cockpit%20Chess:alice%40example.test");
    expect(parsed.searchParams.get("secret")).toBe("JBSWY3DPEHPK3PXP");
    expect(parsed.searchParams.get("issuer")).toBe("Cockpit Chess");
    expect(parsed.searchParams.get("digits")).toBe("6");
    expect(parsed.searchParams.get("period")).toBe("30");
    expect(parsed.searchParams.get("image")).toBe("https://chess.example.test/pwa-512x512.png");
  });

  it("applies a custom display name with spaces, reserved characters, colons, and Unicode", () => {
    const formatted = formatTwoFactorTotpUri(BASE_URI, {
      issuer: "Café & Tactics: Pro+Club",
      origin: "https://club.example.test:8443",
    });

    expect(formatted).toContain(
      "otpauth://totp/Caf%C3%A9%20%26%20Tactics%20Pro%2BClub:alice%40example.test?",
    );
    expect(formatted).toContain("issuer=Caf%C3%A9%20%26%20Tactics%20Pro%2BClub");
    expect(formatted).toContain("image=https%3A%2F%2Fclub.example.test%3A8443%2Fpwa-512x512.png");
    expect(formatted).not.toContain("+");

    const parsed = new URL(formatted);
    expect(parsed.searchParams.get("issuer")).toBe("Café & Tactics Pro+Club");
    expect(parsed.searchParams.get("issuer")).not.toContain(":");
    expect(parsed.searchParams.get("image")).toBe("https://club.example.test:8443/pwa-512x512.png");
  });

  it("handles encoded %3A labels, missing issuer prefix, missing issuer param, and replaces stale image/duplicate issuer", () => {
    const encodedLabel = formatTwoFactorTotpUri(
      "otpauth://totp/Better%20Auth%3Abob%2B1%40example.test?secret=ABCDEF&issuer=One&issuer=Two&image=https%3A%2F%2Fevil.test%2Fx.png",
      { issuer: "Northwind Chess", origin: "https://northwind.example.test" },
    );
    expect(encodedLabel).toBe(
      "otpauth://totp/Northwind%20Chess:bob%2B1%40example.test" +
        "?secret=ABCDEF" +
        "&issuer=Northwind%20Chess" +
        "&image=https%3A%2F%2Fnorthwind.example.test%2Fpwa-512x512.png",
    );

    const noPrefixOrIssuer = formatTwoFactorTotpUri(
      "otpauth://totp/carol%40example.test?secret=ABCDEF",
      { issuer: "Northwind Chess" },
    );
    expect(noPrefixOrIssuer).toBe(
      "otpauth://totp/Northwind%20Chess:carol%40example.test?secret=ABCDEF&issuer=Northwind%20Chess",
    );
    expect(new URL(noPrefixOrIssuer).searchParams.has("image")).toBe(false);
  });

  it("rejects non-otpauth or non-totp URIs", () => {
    expect(() => formatTwoFactorTotpUri("not-a-uri")).toThrow("Invalid otpauth URI");
    expect(() => formatTwoFactorTotpUri("https://example.test/totp")).toThrow(
      "Expected an otpauth://totp/ URI",
    );
    expect(() => formatTwoFactorTotpUri("otpauth://hotp/Test:a@b?secret=ABC")).toThrow(
      "Expected an otpauth://totp/ URI",
    );
  });
});

describe("Better Auth two-factor issuer hooks", () => {
  it("overwrites client-supplied body.issuer on /two-factor/enable only", () => {
    expect(
      enforceTwoFactorEnableIssuer(
        { path: TWO_FACTOR_ENABLE_PATH, body: { password: "pw", issuer: "spoofed:slug" } },
        "Northwind Chess",
      ),
    ).toEqual({
      context: { body: { password: "pw", issuer: "Northwind Chess" } },
    });

    expect(
      enforceTwoFactorEnableIssuer(
        { path: TWO_FACTOR_ENABLE_PATH, body: { password: "pw" } },
        "Northwind Chess",
      ),
    ).toBeUndefined();

    expect(
      enforceTwoFactorEnableIssuer(
        { path: "/other", body: { password: "pw", issuer: "other" } },
        "Northwind Chess",
      ),
    ).toBeUndefined();
  });

  it("post-processes totpURI on enable and get-totp-uri while passing errors and unrelated responses through", () => {
    const json = vi.fn((body: Record<string, unknown>) => body);

    for (const path of [TWO_FACTOR_ENABLE_PATH, TWO_FACTOR_GET_TOTP_URI_PATH]) {
      json.mockClear();
      const result = postProcessTwoFactorTotpUriResponse(
        {
          path,
          context: {
            returned: {
              totpURI:
                "otpauth://totp/Better%20Auth:u%40example.test?secret=ABC&issuer=Better+Auth",
              backupCodes: ["CODE-1"],
            },
          },
          json,
        },
        { issuer: "Northwind Chess", origin: "https://northwind.example.test" },
      );
      expect(json).toHaveBeenCalledOnce();
      expect(result).toEqual({
        totpURI:
          "otpauth://totp/Northwind%20Chess:u%40example.test" +
          "?secret=ABC" +
          "&issuer=Northwind%20Chess" +
          "&image=https%3A%2F%2Fnorthwind.example.test%2Fpwa-512x512.png",
        backupCodes: ["CODE-1"],
      });
    }

    expect(
      postProcessTwoFactorTotpUriResponse(
        {
          path: TWO_FACTOR_ENABLE_PATH,
          context: { returned: new APIError("UNAUTHORIZED", { message: "Unauthorized" }) },
          json,
        },
        { issuer: "Northwind Chess", origin: "https://northwind.example.test" },
      ),
    ).toBeUndefined();

    expect(
      postProcessTwoFactorTotpUriResponse(
        {
          path: "/two-factor/verify-totp",
          context: { returned: { status: true } },
          json,
        },
        { issuer: "Northwind Chess", origin: "https://northwind.example.test" },
      ),
    ).toBeUndefined();
  });
});
