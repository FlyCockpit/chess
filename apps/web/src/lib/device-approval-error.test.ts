import { describe, expect, it } from "vitest";
import { deviceErrorKind, IMPERSONATED_SESSION } from "./device-approval-error";

describe("deviceErrorKind", () => {
  it("names an impersonated approver's refusal instead of blaming the network", () => {
    expect(deviceErrorKind({ status: 401, code: IMPERSONATED_SESSION })).toBe("impersonating");
  });
  it("asks for a fresh sign-in on any other refusal of the session", () => {
    expect(deviceErrorKind({ status: 401, statusText: "Unauthorized" })).toBe("sessionEnded");
  });
  it("keeps the RFC 8628 and validation answers", () => {
    expect(deviceErrorKind({ status: 400, error: "expired_token" })).toBe("expired");
    expect(deviceErrorKind({ status: 400, error: "invalid_request" })).toBe("invalid");
    expect(deviceErrorKind({ status: 400 })).toBe("invalid");
  });
  it("keeps the generic retry copy for server failures and unknown shapes", () => {
    expect(deviceErrorKind({ status: 500 })).toBe("failed");
    expect(deviceErrorKind(new TypeError("Failed to fetch"))).toBe("failed");
    expect(deviceErrorKind(undefined)).toBe("failed");
  });
});
