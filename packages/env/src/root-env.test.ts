import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRootDotenv } from "./root-env";

describe("loadRootDotenv — web VITE_APP_NAME fallback", () => {
  const originalCwd = process.cwd();
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAppName = process.env.VITE_APP_NAME;
  const originalClubName = process.env.CLUB_NAME;
  const originalRootBrand = process.env.ROOT_BRAND;
  const tempDirs: string[] = [];

  function makeRepoFixture(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-chess-root-env-"));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return dir;
  }

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalAppName === undefined) delete process.env.VITE_APP_NAME;
    else process.env.VITE_APP_NAME = originalAppName;
    if (originalClubName === undefined) delete process.env.CLUB_NAME;
    else process.env.CLUB_NAME = originalClubName;
    if (originalRootBrand === undefined) delete process.env.ROOT_BRAND;
    else process.env.ROOT_BRAND = originalRootBrand;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to apps/web/.env* in Vite precedence order when VITE_APP_NAME is unset", () => {
    const dir = makeRepoFixture({
      "apps/web/.env": "VITE_APP_NAME=Base Chess\nVITE_SERVER_URL=https://ignored.example\n",
      "apps/web/.env.local": "VITE_APP_NAME=Local Chess\n",
      "apps/web/.env.development": "VITE_APP_NAME=Dev Chess\n",
      "apps/web/.env.development.local": "VITE_APP_NAME=Dev Local Chess\n",
    });
    delete process.env.VITE_APP_NAME;
    process.env.NODE_ENV = "development";

    const result = loadRootDotenv({ rootOverride: dir });
    expect(result.root).toBe(dir);
    expect(process.env.VITE_APP_NAME).toBe("Dev Local Chess");
    expect(process.env.VITE_SERVER_URL).toBeUndefined();
  });

  it("expands env references (including root .env vars, nested fallbacks, self-referential defaults, and escaped dollars) and supports custom modes", () => {
    const dir = makeRepoFixture({
      ".env": "ROOT_BRAND=Northwind\nVITE_APP_NAME=Root Ignored\n",
      "apps/web/.env": `CLUB_NAME=FallbackClub\nVITE_APP_NAME="\${ROOT_BRAND} \${CLUB_NAME} \${MISSING:-\${ALT_LABEL:-Chess}} \\$1"\n`,
      "apps/web/.env.local": "CLUB_NAME=Southwind\n",
      "apps/web/.env.staging": "ALT_LABEL=Staging Chess\n",
    });
    delete process.env.VITE_APP_NAME;
    delete process.env.CLUB_NAME;
    delete process.env.ROOT_BRAND;
    process.env.NODE_ENV = "development";

    loadRootDotenv({ rootOverride: dir, mode: "staging" });
    expect(process.env.VITE_APP_NAME).toBe("Northwind Southwind Staging Chess $1");

    // Exported process env takes precedence inside expansion without mutating unrelated keys.
    delete process.env.VITE_APP_NAME;
    process.env.CLUB_NAME = "Exported Club";
    loadRootDotenv({ rootOverride: dir, mode: "staging" });
    expect(process.env.VITE_APP_NAME).toBe("Northwind Exported Club Staging Chess $1");

    // Self-referential and cyclic defaults break cycles cleanly and apply fallbacks.
    const selfRefDir = makeRepoFixture({
      ".env": "VITE_APP_NAME=Root Shadow\n",
      "apps/web/.env": `VITE_APP_NAME="\${VITE_APP_NAME:-Northwind Chess}"\n`,
    });
    delete process.env.VITE_APP_NAME;
    loadRootDotenv({ rootOverride: selfRefDir });
    expect(process.env.VITE_APP_NAME).toBe("Northwind Chess");

    const mutualCycleDir = makeRepoFixture({
      "apps/web/.env": `A="\${B:-CycleFallback}"\nB="\$A"\nVITE_APP_NAME="\$A"\n`,
    });
    delete process.env.VITE_APP_NAME;
    loadRootDotenv({ rootOverride: mutualCycleDir });
    expect(process.env.VITE_APP_NAME).toBe("CycleFallback");
  });

  it("skips apps/web/.env.local in test mode and honours includeWebAppName: false", () => {
    const dir = makeRepoFixture({
      "apps/web/.env": "VITE_APP_NAME=Base Test Chess\n",
      "apps/web/.env.local": "VITE_APP_NAME=Should Not Load In Test\n",
    });
    delete process.env.VITE_APP_NAME;
    process.env.NODE_ENV = "test";

    loadRootDotenv({ rootOverride: dir, includeWebAppName: false });
    expect(process.env.VITE_APP_NAME).toBeUndefined();

    loadRootDotenv({ rootOverride: dir });
    expect(process.env.VITE_APP_NAME).toBe("Base Test Chess");
  });

  it("prefers apps/web/.env* over repo-root .env (matching Vite) while never overriding an exported process.env value", () => {
    const bothDir = makeRepoFixture({
      ".env": "VITE_APP_NAME=Root Chess\n",
      "apps/web/.env": "VITE_APP_NAME=Web Chess\n",
    });
    delete process.env.VITE_APP_NAME;
    process.env.NODE_ENV = "development";

    loadRootDotenv({ rootOverride: bothDir });
    expect(process.env.VITE_APP_NAME).toBe("Web Chess");

    // When apps/web/.env* does not set VITE_APP_NAME, repo-root .env still supplies it.
    const rootOnlyDir = makeRepoFixture({
      ".env": "VITE_APP_NAME=Root Only Chess\n",
      "apps/web/.env": "VITE_DEV_PORT=3001\n",
    });
    delete process.env.VITE_APP_NAME;
    loadRootDotenv({ rootOverride: rootOnlyDir });
    expect(process.env.VITE_APP_NAME).toBe("Root Only Chess");

    // Explicitly exported process.env always wins over both files.
    process.env.VITE_APP_NAME = "Explicit Env Chess";
    loadRootDotenv({ rootOverride: bothDir });
    expect(process.env.VITE_APP_NAME).toBe("Explicit Env Chess");
  });
});
