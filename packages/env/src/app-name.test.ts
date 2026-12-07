import { describe, expect, it } from "vitest";
import {
  APP_NAME_MAX_LENGTH,
  DEFAULT_APP_NAME,
  normalizeAppNameInput,
  resolveAppNameValue,
} from "./app-name";

describe("app-name", () => {
  it("normalizes empty and whitespace-only strings to undefined and trims surrounding spaces", () => {
    expect(normalizeAppNameInput(undefined)).toBeUndefined();
    expect(normalizeAppNameInput("")).toBeUndefined();
    expect(normalizeAppNameInput("   \t\n  ")).toBeUndefined();
    expect(normalizeAppNameInput("  Northwind Chess  ")).toBe("Northwind Chess");
    expect(normalizeAppNameInput(42)).toBe(42);
  });

  it("resolves default and custom values and rejects overlong names", () => {
    expect(resolveAppNameValue(undefined)).toBe(DEFAULT_APP_NAME);
    expect(resolveAppNameValue("")).toBe(DEFAULT_APP_NAME);
    expect(resolveAppNameValue("   ")).toBe(DEFAULT_APP_NAME);
    expect(resolveAppNameValue("  Northwind Chess  ")).toBe("Northwind Chess");
    expect(resolveAppNameValue("x".repeat(APP_NAME_MAX_LENGTH))).toBe(
      "x".repeat(APP_NAME_MAX_LENGTH),
    );
    expect(() => resolveAppNameValue("x".repeat(APP_NAME_MAX_LENGTH + 1))).toThrow();
  });
});
