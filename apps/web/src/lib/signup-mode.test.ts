import { describe, expect, it } from "vitest";

import { signupMode } from "./signup-mode";

describe("signupMode", () => {
  it.each([
    [{ signupEnabled: true }, "open"],
    [{ signupEnabled: false, adminBootstrapSignupEnabled: true }, "bootstrap"],
    [
      {
        signupEnabled: false,
        adminBootstrapSignupEnabled: true,
        bootstrapSetupState: "available",
        emailEnabled: true,
      },
      "bootstrap",
    ],
    [
      {
        signupEnabled: false,
        adminBootstrapSignupEnabled: true,
        bootstrapSetupState: "available",
        emailEnabled: false,
      },
      "setup",
    ],
    [
      {
        signupEnabled: false,
        adminBootstrapSignupEnabled: false,
        bootstrapSetupState: "available",
        emailEnabled: false,
      },
      "setup",
    ],
    [
      {
        signupEnabled: true,
        adminBootstrapSignupEnabled: false,
        bootstrapSetupState: "available",
        emailEnabled: false,
      },
      "setup",
    ],
    [
      {
        signupEnabled: false,
        adminBootstrapSignupEnabled: false,
        bootstrapSetupState: "expired",
        emailEnabled: false,
      },
      "setup",
    ],
    [
      { signupEnabled: false, adminBootstrapSignupEnabled: false, bootstrapSetupState: null },
      "closed",
    ],
    [{}, "closed"],
    [{ forceSso: true, signupEnabled: true, bootstrapSetupState: "available" }, "sso"],
    [{ forceSso: true, adminBootstrapSignupEnabled: true }, "sso"],
  ] as const)("%o is %s", (config, mode) => {
    expect(signupMode(config)).toBe(mode);
  });
});
