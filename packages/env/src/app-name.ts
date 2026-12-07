export const DEFAULT_APP_NAME = "Cockpit Chess";
export const APP_NAME_MAX_LENGTH = 80;

/**
 * Normalize a raw `VITE_APP_NAME` input: trim outer whitespace and collapse
 * empty or whitespace-only strings to `undefined` so every consumer falls back
 * to {@link DEFAULT_APP_NAME}. Non-strings pass through untouched for Zod to reject.
 */
export function normalizeAppNameInput(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolve a raw `VITE_APP_NAME` string to the deployment's canonical display
 * name, trimmed and bounded to {@link APP_NAME_MAX_LENGTH}.
 */
export function resolveAppNameValue(raw: string | undefined): string {
  const normalized = normalizeAppNameInput(raw);
  if (normalized === undefined) return DEFAULT_APP_NAME;
  if (typeof normalized !== "string" || normalized.length > APP_NAME_MAX_LENGTH) {
    throw new Error(
      `VITE_APP_NAME must be at most ${APP_NAME_MAX_LENGTH} characters (got ${String(normalized).length}).`,
    );
  }
  return normalized;
}
