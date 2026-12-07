import { DEFAULT_APP_NAME } from "@cockpit-chess/env/app-name";
import { isAPIError } from "better-auth/api";

/**
 * Public 512px PNG app icon served by the web app (`apps/web/public/pwa-512x512.png`).
 * Authenticator apps that support the Key URI `image` extension fetch this URL
 * so they display this deployment's icon rather than guessing by issuer string.
 */
export const TWO_FACTOR_ICON_PATH = "/pwa-512x512.png";

/** Better-Auth endpoints whose success payload carries a `totpURI`. */
export const TWO_FACTOR_ENABLE_PATH = "/two-factor/enable";
export const TWO_FACTOR_GET_TOTP_URI_PATH = "/two-factor/get-totp-uri";

// Control characters (C0 + DEL) and colons (the Key URI `<issuer>:<account>` delimiter).
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control characters from otpauth issuer labels
const INVALID_ISSUER_CHARS_RE = /[\u0000-\u001F\u007F:]+/g;

function sanitizeIssuer(value: string | undefined): string {
  if (typeof value !== "string") return "";
  return value.replace(INVALID_ISSUER_CHARS_RE, " ").replace(/\s+/g, " ").trim();
}

/**
 * Resolve the human-readable TOTP issuer from the deployment's configured
 * display name (defaulting to the product name).
 *
 * The Key URI format uses `:` to split `<issuer>:<account>`, so colons and
 * control characters are replaced with spaces and collapsed; an empty result
 * falls back to the product name (never a short slug).
 */
export function resolveTwoFactorIssuer(
  displayName?: string,
  fallback: string = DEFAULT_APP_NAME,
): string {
  return sanitizeIssuer(displayName) || sanitizeIssuer(fallback) || DEFAULT_APP_NAME;
}

/**
 * Build the absolute logo URL for the `otpauth://` `image` query parameter on
 * this deployment's public web origin (`<origin>/pwa-512x512.png`). Returns
 * `undefined` when no valid http(s) origin is available.
 */
export function resolveTwoFactorIconUrl(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  return `${parsed.origin}${TWO_FACTOR_ICON_PATH}`;
}

function extractEncodedAccount(pathname: string): string {
  const rawLabel = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  let rawAccount = rawLabel;
  const colonIdx = rawLabel.indexOf(":");
  if (colonIdx >= 0) {
    rawAccount = rawLabel.slice(colonIdx + 1);
  } else {
    const encodedColonIdx = rawLabel.search(/%3a/i);
    if (encodedColonIdx >= 0) {
      rawAccount = rawLabel.slice(encodedColonIdx + 3);
    }
  }
  if (!rawAccount) return "";
  try {
    return encodeURIComponent(decodeURIComponent(rawAccount));
  } catch {
    return rawAccount;
  }
}

function encodeQueryParam(key: string, value: string): string {
  return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

export type FormatTwoFactorTotpUriOptions = {
  /** Deployment display name (normalized via {@link resolveTwoFactorIssuer}). */
  issuer?: string;
  /** Deployment public web origin (used to build `<origin>/pwa-512x512.png`). */
  origin?: string;
};

/**
 * Post-process an `otpauth://totp/...` URI so its label and `issuer` parameter
 * always use the deployment's resolved display name (never a slug, never
 * containing `:`), its query parameters use RFC 3986 `%20` percent-encoding,
 * and it carries the URL-encoded `image` parameter pointing at the deployment's
 * 512px PNG logo.
 */
export function formatTwoFactorTotpUri(
  totpUri: string,
  options: FormatTwoFactorTotpUriOptions = {},
): string {
  let parsed: URL;
  try {
    parsed = new URL(totpUri);
  } catch {
    throw new Error("Invalid otpauth URI");
  }
  if (parsed.protocol !== "otpauth:" || parsed.host.toLowerCase() !== "totp") {
    throw new Error("Expected an otpauth://totp/ URI");
  }

  const issuer = resolveTwoFactorIssuer(options.issuer);
  const encodedIssuer = encodeURIComponent(issuer);
  const encodedAccount = extractEncodedAccount(parsed.pathname);
  const label = encodedAccount ? `${encodedIssuer}:${encodedAccount}` : encodedIssuer;

  const entries: [string, string][] = [];
  let wroteIssuer = false;
  for (const [key, value] of parsed.searchParams.entries()) {
    if (key === "issuer") {
      if (!wroteIssuer) {
        entries.push(["issuer", issuer]);
        wroteIssuer = true;
      }
      continue;
    }
    if (key === "image") continue;
    entries.push([key, value]);
  }
  if (!wroteIssuer) {
    entries.push(["issuer", issuer]);
  }

  const iconUrl = resolveTwoFactorIconUrl(options.origin);
  if (iconUrl) {
    entries.push(["image", iconUrl]);
  }

  const query = entries.map(([key, value]) => encodeQueryParam(key, value)).join("&");
  return query ? `otpauth://totp/${label}?${query}` : `otpauth://totp/${label}`;
}

type TwoFactorEnableBeforeHookContext = {
  path?: string;
  body?: unknown;
};

/**
 * Before-hook for `/two-factor/enable`: overwrite any client-supplied
 * `body.issuer` with the deployment's canonical display name so callers cannot
 * inject a short slug or arbitrary issuer string.
 */
export function enforceTwoFactorEnableIssuer(
  ctx: TwoFactorEnableBeforeHookContext,
  issuer: string,
): { context: { body: Record<string, unknown> } } | undefined {
  if (ctx.path !== TWO_FACTOR_ENABLE_PATH) return undefined;
  if (!ctx.body || typeof ctx.body !== "object" || Array.isArray(ctx.body)) return undefined;
  const body = ctx.body as Record<string, unknown>;
  if (!Object.hasOwn(body, "issuer") || body.issuer === undefined) return undefined;
  return {
    context: {
      body: {
        ...body,
        issuer: resolveTwoFactorIssuer(issuer),
      },
    },
  };
}

type TwoFactorAfterHookContext = {
  path?: string;
  context: { returned?: unknown };
  json: (body: Record<string, unknown>) => unknown;
};

/**
 * After-hook for `/two-factor/enable` and `/two-factor/get-totp-uri`:
 * post-process Better Auth's returned `totpURI` through
 * {@link formatTwoFactorTotpUri} so every emitted URI carries the canonical
 * display name and deployment logo `image` parameter.
 */
export function postProcessTwoFactorTotpUriResponse(
  ctx: TwoFactorAfterHookContext,
  options: FormatTwoFactorTotpUriOptions,
): unknown {
  if (ctx.path !== TWO_FACTOR_ENABLE_PATH && ctx.path !== TWO_FACTOR_GET_TOTP_URI_PATH) {
    return undefined;
  }
  const { returned } = ctx.context;
  if (
    isAPIError(returned) ||
    !returned ||
    typeof returned !== "object" ||
    returned instanceof Response
  ) {
    return undefined;
  }
  if (!("totpURI" in returned) || typeof returned.totpURI !== "string" || !returned.totpURI) {
    return undefined;
  }
  return ctx.json({
    ...returned,
    totpURI: formatTwoFactorTotpUri(returned.totpURI, options),
  });
}
