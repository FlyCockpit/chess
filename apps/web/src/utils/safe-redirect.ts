import { appHomeHref } from "@/lib/app-home";

/**
 * Validate a `redirectTo` search param so it can only point back into the
 * current locale's own routes (never to an external origin, never back to the
 * auth pages themselves). Falls back to the signed-in home (`lib/app-home.ts`).
 */
export function safeRedirectTo(value: unknown, lang: string): string {
  const home = appHomeHref(lang);
  if (typeof value !== "string" || !value.startsWith(`/${lang}/`)) return home;
  let normalized: URL;
  try {
    normalized = new URL(value, "https://app.invalid");
  } catch {
    return home;
  }
  if (normalized.origin !== "https://app.invalid") return home;
  const path = normalized.pathname;
  if (!path.startsWith(`/${lang}/`)) return home;
  if (path.startsWith(`/${lang}/login`)) return home;
  if (path.startsWith(`/${lang}/signup`)) return home;
  if (path.startsWith(`/${lang}/setup`)) return home;
  const suffixIdx = value.search(/[?#]/);
  return suffixIdx === -1 ? path : `${path}${value.slice(suffixIdx)}`;
}
