import { describe, expect, it } from "vitest";

import { safeRedirectTo } from "./safe-redirect";

describe("safeRedirectTo", () => {
  it("allows internal routes within the current locale", () => {
    expect(safeRedirectTo("/en-US/settings", "en-US")).toBe("/en-US/settings");
    expect(safeRedirectTo("/en-US/admin?tab=users", "en-US")).toBe("/en-US/admin?tab=users");
    expect(safeRedirectTo("/en-US/?tab=studio&title=!'()*~+ space#match~1", "en-US")).toBe(
      "/en-US/?tab=studio&title=!'()*~+ space#match~1",
    );
  });

  it("falls back to app home for external, wrong-locale, or non-string values", () => {
    expect(safeRedirectTo(undefined, "en-US")).toBe("/en-US");
    expect(safeRedirectTo("https://evil.example/en-US/admin", "en-US")).toBe("/en-US");
    expect(safeRedirectTo("/es-MX/settings", "en-US")).toBe("/en-US");
  });

  it("refuses auth and first-admin setup routes to prevent redirect loops", () => {
    expect(safeRedirectTo("/en-US/login", "en-US")).toBe("/en-US");
    expect(safeRedirectTo("/en-US/signup?redirectTo=%2Fen-US%2Fadmin", "en-US")).toBe("/en-US");
    expect(safeRedirectTo("/en-US/setup", "en-US")).toBe("/en-US");
    expect(safeRedirectTo("/en-US/setup?redirectTo=%2Fen-US%2Fsetup", "en-US")).toBe("/en-US");
    expect(safeRedirectTo("/en-US/x/../setup", "en-US")).toBe("/en-US");
    expect(safeRedirectTo("/en-US/x/../login", "en-US")).toBe("/en-US");
    expect(safeRedirectTo("/en-US/../es-MX/admin", "en-US")).toBe("/en-US");
  });
});
