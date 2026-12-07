import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// server.ts validates process.env and runs its startup guards as import-time
// side effects, so every case re-imports a freshly reset module under a fully
// controlled environment. The helper snapshots and restores process.env so
// cases cannot leak state into each other or the surrounding test run.

type EnvMap = Record<string, string | undefined>;

const BASE_ENV: EnvMap = {
  NODE_ENV: "development",
  DATABASE_URL: "postgresql://localhost:5432/test",
  REDIS_URL: "redis://localhost:6379",
  // Strong enough for the entropy check: >10 distinct characters, no
  // placeholder words, no repeating pattern.
  BETTER_AUTH_SECRET: "kV3mQ7xZ2bN9wL5pR8tY4cJ6hF1dS0gU",
  // https, so the production-only http:// guards stay out of the way.
  BETTER_AUTH_URL: "https://app.example.com",
  BETTER_AUTH_SECRET_PREVIOUS: undefined,
  // Every optional key the startup guards read starts explicitly undefined,
  // so a value exported in the developer's shell cannot skew a case.
  ADMIN_EMAILS: undefined,
  SETUP_KEY: undefined,
  SIGNUP_ENABLED: undefined,
  SSO_ENABLED: undefined,
  SSO_CLIENT_ID: undefined,
  SSO_CLIENT_SECRET: undefined,
  SSO_ISSUER: undefined,
  FORCE_SSO: undefined,
  SMTP_HOST: undefined,
  SMTP_FROM: undefined,
  DATABASE_POOL_MAX: undefined,
  COCKPIT_CHESS_INSTANCE_ID: undefined,
  BACKUP_ENABLED: undefined,
  BACKUP_S3_BUCKET: undefined,
  BACKUP_S3_REGION: undefined,
  BACKUP_S3_ENDPOINT: undefined,
  BACKUP_S3_PREFIX: undefined,
  BACKUP_S3_ACCESS_KEY_ID: undefined,
  BACKUP_S3_SECRET_ACCESS_KEY: undefined,
  BACKUP_MONITOR_S3_ACCESS_KEY_ID: undefined,
  BACKUP_MONITOR_S3_SECRET_ACCESS_KEY: undefined,
};

const ENV_SNAPSHOT: EnvMap = { ...process.env };

async function importServerEnv(overrides: EnvMap = {}): Promise<typeof import("./server.js")> {
  const effective: EnvMap = { ...BASE_ENV, ...overrides };
  for (const [key, value] of Object.entries(effective)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await import("./server.js");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in ENV_SNAPSHOT)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(ENV_SNAPSHOT)) {
      process.env[key] = value;
    }
  }
}

function lockoutMessage(warn: Mock) {
  return warn.mock.calls.some((call) =>
    call.join(" ").includes("SIGNUP_ENABLED=false and ADMIN_EMAILS is empty"),
  );
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("server env — rate-limit budget defaults", () => {
  it("defaults every budget to its family reference (collapse is behavior-neutral)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv();
    expect(mod.env.RATE_LIMIT_AUTH_POINTS).toBe(30);
    expect(mod.env.RATE_LIMIT_AUTH_WINDOW_SECONDS).toBe(60);
    expect(mod.env.RATE_LIMIT_RPC_POINTS).toBe(100);
    expect(mod.env.RATE_LIMIT_RPC_WINDOW_SECONDS).toBe(60);
    expect(mod.env.RATE_LIMIT_EMAIL_POINTS).toBe(3);
    expect(mod.env.RATE_LIMIT_EMAIL_WINDOW_SECONDS).toBe(3600);
  });

  it("accepts 0 points for RATE_LIMIT_EMAIL_POINTS — the documented family disable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ RATE_LIMIT_EMAIL_POINTS: "0" });
    expect(mod.env.RATE_LIMIT_EMAIL_POINTS).toBe(0);
  });

  it("rejects a non-positive budget points/window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(importServerEnv({ RATE_LIMIT_RPC_POINTS: "0" })).rejects.toThrow();
    await expect(importServerEnv({ RATE_LIMIT_AUTH_WINDOW_SECONDS: "0" })).rejects.toThrow();
  });
});

describe("server env — public signup mail readiness", () => {
  it("keeps public signup disabled by default, including when mail is configured", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({
      NODE_ENV: "production",
      SMTP_HOST: "smtp.example.com",
      SMTP_FROM: "Chess <no-reply@example.com>",
    });
    expect(mod.SIGNUP_ENABLED).toBe(false);
  });

  it("refuses public signup in production without SMTP", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      importServerEnv({ NODE_ENV: "production", SIGNUP_ENABLED: "true" }),
    ).rejects.toThrow("SIGNUP_ENABLED=true but SMTP_HOST is not configured");
  });

  it("refuses a configured relay without an explicit sender in production", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      importServerEnv({
        NODE_ENV: "production",
        SIGNUP_ENABLED: "true",
        SMTP_HOST: "smtp.example.com",
      }),
    ).rejects.toThrow("SMTP_HOST is set but SMTP_FROM is not");
  });

  it("warns about missing mail in development without weakening the verification requirement", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ SIGNUP_ENABLED: "true" });
    expect(mod.SIGNUP_ENABLED).toBe(true);
    expect(
      warn.mock.calls.some((call) =>
        call.join(" ").includes("SIGNUP_ENABLED=true but SMTP_HOST is not configured"),
      ),
    ).toBe(true);
  });
});

describe("shared env — DATABASE_POOL_MAX", () => {
  it("defaults to the node-postgres default of 10", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv();
    expect(mod.env.DATABASE_POOL_MAX).toBe(10);
  });

  it("accepts a positive integer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ DATABASE_POOL_MAX: "25" });
    expect(mod.env.DATABASE_POOL_MAX).toBe(25);
  });

  it("accepts the minimum of 3", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ DATABASE_POOL_MAX: "3" });
    expect(mod.env.DATABASE_POOL_MAX).toBe(3);
  });

  // Lock transactions take at most pool - 1 connections, and a password write
  // holds two (its password-write lock and the revocation it runs).
  it("rejects a pool of 2 or 1, zero, negative, and non-numeric values", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(importServerEnv({ DATABASE_POOL_MAX: "2" })).rejects.toThrow();
    await expect(importServerEnv({ DATABASE_POOL_MAX: "1" })).rejects.toThrow();
    await expect(importServerEnv({ DATABASE_POOL_MAX: "0" })).rejects.toThrow();
    await expect(importServerEnv({ DATABASE_POOL_MAX: "-5" })).rejects.toThrow();
    await expect(importServerEnv({ DATABASE_POOL_MAX: "many" })).rejects.toThrow();
  });
});

describe("server env startup guards — admin lockout", () => {
  it("warns (never throws) in production when signup is disabled and ADMIN_EMAILS is unset — provisioned installs keep their DB admins", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ NODE_ENV: "production" });
    expect(mod.ADMIN_EMAILS.size).toBe(0);
    expect(lockoutMessage(warn)).toBe(true);
  });

  it("treats an empty-string ADMIN_EMAILS as unset (lockout still warns)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ NODE_ENV: "production", ADMIN_EMAILS: "" });
    expect(mod.ADMIN_EMAILS.size).toBe(0);
    expect(lockoutMessage(warn)).toBe(true);
  });

  it("still warns with SSO fully configured — SSO is not an admin escape hatch", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({
      NODE_ENV: "production",
      SSO_ENABLED: "true",
      SSO_CLIENT_ID: "client-id",
      SSO_CLIENT_SECRET: "sS0oW9eA1kZ3cR4eT5vB6nM7qP8xY2zQ4uV0wE",
      SSO_ISSUER: "https://sso.example.com",
      FORCE_SSO: "true",
    });
    expect(mod.ADMIN_EMAILS.size).toBe(0);
    expect(lockoutMessage(warn)).toBe(true);
  });

  it("does not throw when SIGNUP_ENABLED=true (the signup path exists)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({
      NODE_ENV: "production",
      SIGNUP_ENABLED: "true",
      SMTP_HOST: "smtp.example.com",
      SMTP_FROM: "App <no-reply@example.com>",
    });
    expect(mod.ADMIN_EMAILS.size).toBe(0);
    expect(lockoutMessage(warn)).toBe(false);
    // The pre-existing non-lockout warning still fires for this shape.
    expect(
      warn.mock.calls.some((call) =>
        call.join(" ").includes("no users will have admin privileges"),
      ),
    ).toBe(true);
  });

  it("does not throw in dev — the lockout shape only warns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ NODE_ENV: "development" });
    expect(mod.ADMIN_EMAILS.size).toBe(0);
    expect(lockoutMessage(warn)).toBe(true);
  });

  it("boots fine with a populated ADMIN_EMAILS, trimmed and lowercased", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({
      NODE_ENV: "production",
      ADMIN_EMAILS: "  Admin@Example.com , ,bob@example.com  ",
      SMTP_HOST: "smtp.example.com",
      SMTP_FROM: "App <no-reply@example.com>",
    });
    expect(mod.ADMIN_EMAILS).toEqual(new Set(["admin@example.com", "bob@example.com"]));
    expect(warn.mock.calls.some((call) => call.join(" ").includes("ADMIN_EMAILS"))).toBe(false);
  });

  it("warns when ADMIN_EMAILS is set without SMTP and points to the [bootstrap] /setup flow", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({
      NODE_ENV: "production",
      ADMIN_EMAILS: "admin@example.com",
    });
    expect(mod.ADMIN_EMAILS).toEqual(new Set(["admin@example.com"]));
    expect(
      warn.mock.calls.some(
        (call) =>
          call.join(" ").includes("ADMIN_EMAILS is set but SMTP is not configured") &&
          call.join(" ").includes("/en-US/setup"),
      ),
    ).toBe(true);
  });
});

describe("server env — SETUP_KEY", () => {
  const STRONG_KEY = "Qm7vT2xK9pL4wN8rB3cZ6hJ1dF5sG0yU";

  it("is unset by default, and an empty string counts as unset", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await importServerEnv()).env.SETUP_KEY).toBeUndefined();
    vi.resetModules();
    expect((await importServerEnv({ SETUP_KEY: "" })).env.SETUP_KEY).toBeUndefined();
  });

  it("rejects a key shorter than 32 characters", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(importServerEnv({ SETUP_KEY: STRONG_KEY.slice(0, 31) })).rejects.toThrow();
  });

  it("rejects a key longer than 512 characters, so every valid key fits the route's body", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const long = STRONG_KEY.repeat(17).slice(0, 513);
    await expect(importServerEnv({ SETUP_KEY: long })).rejects.toThrow();
    vi.resetModules();
    expect((await importServerEnv({ SETUP_KEY: long.slice(0, 512) })).env.SETUP_KEY).toHaveLength(
      512,
    );
  });

  it("accepts a 32-character key and tells the operator to remove it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ NODE_ENV: "production", SETUP_KEY: STRONG_KEY });
    expect(mod.env.SETUP_KEY).toBe(STRONG_KEY);
    expect(warn.mock.calls.some((call) => call.join(" ").includes("Remove SETUP_KEY"))).toBe(true);
  });

  it("refuses a weak key in production and only warns in dev", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const weak = "a".repeat(40);
    await expect(importServerEnv({ NODE_ENV: "production", SETUP_KEY: weak })).rejects.toThrow(
      "SETUP_KEY is weak",
    );
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await importServerEnv({ NODE_ENV: "development", SETUP_KEY: weak });
    expect(warn.mock.calls.some((call) => call.join(" ").includes("SETUP_KEY is weak"))).toBe(true);
  });

  it("counts as a bootstrap path, so the admin-lockout warning stays quiet", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await importServerEnv({ NODE_ENV: "production", SETUP_KEY: STRONG_KEY });
    expect(lockoutMessage(warn)).toBe(false);
    expect(
      warn.mock.calls.some((call) =>
        call.join(" ").includes("no users will have admin privileges"),
      ),
    ).toBe(false);
  });

  it("warns that FORCE_SSO makes the bootstrap useless", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await importServerEnv({ FORCE_SSO: "true", SETUP_KEY: STRONG_KEY });
    expect(
      warn.mock.calls.some((call) => call.join(" ").includes("SETUP_KEY is set but FORCE_SSO")),
    ).toBe(true);
  });
});

describe("server env — resolveAppName", () => {
  it("defaults to Cockpit Chess when unset, empty, or whitespace-only (Docker exports empty-string ARGs)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv();
    expect(mod.resolveAppName(undefined)).toBe("Cockpit Chess");
    expect(mod.resolveAppName("")).toBe("Cockpit Chess");
    expect(mod.resolveAppName("   \t  ")).toBe("Cockpit Chess");
  });

  it("trims outer whitespace and passes through a configured name via the canonical web schema", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv();
    expect(mod.resolveAppName("Acme")).toBe("Acme");
    expect(mod.resolveAppName("  Acme Chess  ")).toBe("Acme Chess");
  });

  it("fails fast on names the client schema rejects", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv();
    expect(() => mod.resolveAppName("x".repeat(81))).toThrow();
  });
});

describe("server env startup guards — SSO_CLIENT_SECRET entropy", () => {
  const STRONG_SSO_SECRET = "sS0oW9eA1kZ3cR4eT5vB6nM7qP8xY2zQ4uV0wE";

  function ssoWarning(warn: Mock) {
    return warn.mock.calls.some((call) => call.join(" ").includes("SSO_CLIENT_SECRET is weak"));
  }

  // One import per case: server.ts runs its guards as import-time side
  // effects, so a second import in the same test would hit the module cache
  // and never re-run them.
  it.each([["changeme"], ["my-secret-value"], ["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"]])(
    "warns in dev for placeholder SSO secret %s",
    async (placeholder) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await importServerEnv({ NODE_ENV: "development", SSO_CLIENT_SECRET: placeholder });
      expect(ssoWarning(warn)).toBe(true);
    },
  );

  it("throws in production for placeholder SSO secrets", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      importServerEnv({ NODE_ENV: "production", SSO_CLIENT_SECRET: "changeme" }),
    ).rejects.toThrowError("SSO_CLIENT_SECRET is weak");
  });

  it("stays silent when SSO_CLIENT_SECRET is unset (SSO inert)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await importServerEnv({ NODE_ENV: "development" });
    expect(ssoWarning(warn)).toBe(false);
  });

  it("stays silent for a strong SSO secret in dev and prod", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await importServerEnv({
      NODE_ENV: "development",
      SSO_CLIENT_SECRET: STRONG_SSO_SECRET,
    });
    expect(ssoWarning(warn)).toBe(false);
    warn.mockClear();
    const mod = await importServerEnv({
      NODE_ENV: "production",
      ADMIN_EMAILS: "admin@example.com",
      SSO_CLIENT_SECRET: STRONG_SSO_SECRET,
    });
    expect(mod.env.SSO_CLIENT_SECRET).toBe(STRONG_SSO_SECRET);
    expect(ssoWarning(warn)).toBe(false);
  });
});

describe("shared env — serving-process identity", () => {
  it("leaves native development identity optional", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv();
    expect(mod.env.COCKPIT_CHESS_INSTANCE_ID).toBeUndefined();
  });

  it("preserves the UUID generated during image admission", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = "16302cc4-40db-4ff7-8cb3-7cc1fc4bcc2f";
    const mod = await importServerEnv({ COCKPIT_CHESS_INSTANCE_ID: id });
    expect(mod.env.COCKPIT_CHESS_INSTANCE_ID).toBe(id);
  });

  it.each(["not-a-uuid", "16302cc4-40db-4ff7-8cb3"])(
    "rejects malformed instance identity %s",
    async (id) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await expect(importServerEnv({ COCKPIT_CHESS_INSTANCE_ID: id })).rejects.toThrow();
    },
  );
});

describe("shared env — independent backup monitoring", () => {
  it("defaults backups off without a missing-bucket warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv();
    expect(mod.env.BACKUP_ENABLED).toBe(false);
    expect(warn.mock.calls.some((call) => call.join(" ").includes("Freshness monitoring"))).toBe(
      false,
    );
  });

  it("warns about a missing bucket only when backups are enabled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ BACKUP_ENABLED: "true" });
    expect(mod.env.BACKUP_ENABLED).toBe(true);
    expect(warn.mock.calls.some((call) => call.join(" ").includes("Freshness monitoring"))).toBe(
      true,
    );
  });

  it("allows a monitor-only runtime without writer credentials", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({
      BACKUP_ENABLED: "true",
      BACKUP_S3_BUCKET: "deployment-backups",
      BACKUP_S3_REGION: "us-east-1",
      BACKUP_MONITOR_S3_ACCESS_KEY_ID: "monitor-fixture",
      BACKUP_MONITOR_S3_SECRET_ACCESS_KEY: "monitor-fixture-secret",
    });
    expect(mod.env.BACKUP_ENABLED).toBe(true);
    expect(warn.mock.calls.some((call) => call.join(" ").includes("BACKUP_"))).toBe(false);
  });

  it("does not require a backup destination when disabled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await importServerEnv({ BACKUP_ENABLED: "false" });
    expect(mod.env.BACKUP_ENABLED).toBe(false);
    expect(warn.mock.calls.some((call) => call.join(" ").includes("BACKUP_"))).toBe(false);
  });
});

describe("previous password pepper secret", () => {
  it("rejects the current secret as previous", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      importServerEnv({ BETTER_AUTH_SECRET_PREVIOUS: BASE_ENV.BETTER_AUTH_SECRET }),
    ).rejects.toThrow(/must differ/);
  });
  it("rejects a weak previous secret in production", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      importServerEnv({
        NODE_ENV: "production",
        BETTER_AUTH_SECRET_PREVIOUS: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
    ).rejects.toThrow(/PREVIOUS is weak/);
  });
});
