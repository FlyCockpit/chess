/** Page copy for a failed device-flow check or decision (routes/$lang/_app/_auth/device.tsx). */
export type DeviceErrorKind =
  | "invalid"
  | "expired"
  | "alreadyProcessed"
  | "impersonating"
  | "sessionEnded"
  | "failed";

/** The server's named 401 for an impersonated approver (device-redemption-lock.ts). */
export const IMPERSONATED_SESSION = "IMPERSONATED_SESSION";

/**
 * Map Better-Auth's error answer to page copy: the RFC 8628 body
 * (`{ error: "expired_token" }`), a named refusal (`code`), or the status. A
 * request that never got an answer is thrown instead and stays "failed".
 */
export function deviceErrorKind(error: unknown): DeviceErrorKind {
  const field = (name: "error" | "code" | "status") =>
    error && typeof error === "object" && name in error
      ? (error as Record<typeof name, unknown>)[name]
      : undefined;
  const rfcError = field("error");
  if (rfcError === "expired_token") return "expired";
  if (rfcError === "invalid_request") return "invalid";
  if (field("code") === IMPERSONATED_SESSION) return "impersonating";
  const status = field("status");
  if (status === 401) return "sessionEnded";
  return status === 400 ? "invalid" : "failed";
}
