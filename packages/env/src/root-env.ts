/**
 * Pure helpers for locating and loading the repository-root `.env`.
 *
 * Nothing in this module runs at import time. Importing it has no effect on
 * `process.env` — that is the whole point of keeping it separate from
 * `./load-dotenv`, which is the side-effect entry:
 *
 * - `./load-dotenv` — `import "@cockpit-chess/env/load-dotenv";` as the FIRST import
 *   of a process entrypoint. Side effect only, exports nothing.
 * - `./root-env` (this file) — for callers that need to know WHICH keys the
 *   file supplied (see `LoadRootDotenvResult.parsed`). The one such caller today
 *   is `apps/web/vite.config.ts`.
 *
 *   `packages/db/prisma.config.ts` is NOT an example of this, despite looking
 *   like one: it imports `dotenv` directly and must keep doing so. It is loaded
 *   by `prisma generate` during `pnpm install`, before any workspace source
 *   exists in the Docker build context, so routing it through this module breaks
 *   both image builds — a failure `pnpm build`, `pnpm test`, and typecheck all
 *   miss. `scripts/check-load-dotenv-contract.ts` allowlists it deliberately.
 *
 * Either way the rule from `./load-dotenv` still holds: only process
 * entrypoints load. The validation modules (`./shared`, `./server`, `./web`,
 * `./native`) must never import this file — they run inside the production
 * server bundle and the web SSR graph, which must stay free of `dotenv`.
 * `pnpm env:check-entrypoints` enforces both halves of that contract.
 */
import fs from "node:fs";
import path from "node:path";
import { config as loadEnv, parse as parseEnv } from "dotenv";

/**
 * Files that only exist at the monorepo root. Checked as a set rather than a
 * fixed `../../..` hop from `import.meta.dirname` because that relative depth
 * is only correct for unbundled source under `packages/env/src` — it is wrong
 * for tsdown output, for a Vite SSR chunk, and for anything else that moves the
 * module relative to the root.
 */
const ROOT_MARKERS = ["pnpm-workspace.yaml", "turbo.json"] as const;

export interface LoadRootDotenvResult {
  /** Absolute path to the monorepo root, or `null` if it could not be found. */
  root: string | null;
  /** Absolute path to the root `.env`, or `null` when the root is unknown. */
  envPath: string | null;
  /** True when a `.env` file was found AND parsed. */
  loaded: boolean;
  /**
   * Keys the root `.env` file itself declared, whether or not they won.
   *
   * dotenv never overrides an existing `process.env` value, so this is NOT the
   * same as "keys this call set". It answers a different question: "did this
   * value come from the developer's root `.env`?" — which is what a consumer
   * needs when a root-only variable would otherwise be mistaken for one the
   * platform injected. See `apps/web/vite.config.ts` for the worked case.
   */
  parsed: Record<string, string>;
}

/** Walk up from `startDir` until a directory contains a root marker. */
export function findRepoRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    if (ROOT_MARKERS.some((marker) => fs.existsSync(path.join(dir, marker)))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Locate the monorepo root from this module's location, falling back to the
 * process CWD (covers bundled output that no longer sits inside the repo tree).
 */
export function resolveRepoRoot(): string | null {
  return findRepoRoot(import.meta.dirname) ?? findRepoRoot(process.cwd());
}

/** Absolute path to the root `.env`, or `null` if the root cannot be located. */
export function resolveRootEnvPath(): string | null {
  const root = resolveRepoRoot();
  return root ? path.join(root, ".env") : null;
}

// Warn-once guard. A process may reach this more than once (a side-effect
// import plus a direct call), and repeating the same advice makes it read like
// two distinct problems.
let warnedNoRoot = false;

export interface LoadRootDotenvOptions {
  /**
   * When true (default), read `VITE_APP_NAME` from `apps/web/.env*` (in Vite's
   * precedence order with `${VAR}` expansion) whenever `VITE_APP_NAME` was not
   * explicitly exported in `process.env` before this call. An app-local web
   * value takes precedence over a repo-root `.env` entry — matching
   * `apps/web/vite.config.ts` — while an explicitly exported environment
   * variable always wins. `apps/web/vite.config.ts` passes `false` so Vite
   * retains its native `.env*` loading untouched.
   */
  includeWebAppName?: boolean;
  /** Override the env mode used to select `.env.<mode>*` files (defaults to `NODE_ENV || "development"`). */
  mode?: string;
  /** Override the resolved monorepo root (used in tests). */
  rootOverride?: string;
}

const MAX_ENV_EXPAND_DEPTH = 16;

function findMatchingBrace(raw: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function expandEnvValue(
  raw: string,
  lookup: (name: string) => string | undefined,
  active: ReadonlySet<string> = new Set(),
  depth = 0,
): string {
  if (depth >= MAX_ENV_EXPAND_DEPTH) return raw;
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && raw[i + 1] === "$") {
      out += "$";
      i++;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "{") {
      const closeIdx = findMatchingBrace(raw, i);
      if (closeIdx > i + 2) {
        const inner = raw.slice(i + 2, closeIdx);
        const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([\s\S]*))?$/.exec(inner);
        if (match) {
          const [, name, op, fallback] = match;
          const resolved = active.has(name!) ? undefined : lookup(name!);
          const nextActive = new Set(active);
          nextActive.add(name!);
          const expanded =
            resolved !== undefined
              ? expandEnvValue(resolved, lookup, nextActive, depth + 1)
              : undefined;
          if (op === ":-") {
            out +=
              expanded !== undefined && expanded !== ""
                ? expanded
                : expandEnvValue(fallback ?? "", lookup, active, depth + 1);
          } else if (op === "-") {
            out +=
              expanded !== undefined
                ? expanded
                : expandEnvValue(fallback ?? "", lookup, active, depth + 1);
          } else {
            out += expanded ?? "";
          }
          i = closeIdx;
          continue;
        }
      }
    }
    if (ch === "$") {
      const bare = /^[A-Za-z_][A-Za-z0-9_]*/.exec(raw.slice(i + 1));
      if (bare) {
        const name = bare[0];
        const resolved = active.has(name) ? undefined : lookup(name);
        const nextActive = new Set(active);
        nextActive.add(name);
        out +=
          resolved !== undefined ? expandEnvValue(resolved, lookup, nextActive, depth + 1) : "";
        i += name.length;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function readWebAppNameFallback(
  root: string,
  mode: string,
  baseEnv: Record<string, string | undefined>,
): string | undefined {
  const candidates = [
    ".env",
    ...(mode === "test" ? [] : [".env.local"]),
    `.env.${mode}`,
    `.env.${mode}.local`,
  ];
  const fileVars: Record<string, string> = {};
  for (const filename of candidates) {
    const filePath = path.join(root, "apps", "web", filename);
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = parseEnv(fs.readFileSync(filePath, "utf-8"));
      Object.assign(fileVars, parsed);
    } catch {
      // Optional app-local env file could not be read; keep scanning.
    }
  }
  if (!Object.hasOwn(fileVars, "VITE_APP_NAME")) return undefined;
  const lookup = (name: string): string | undefined =>
    baseEnv[name] !== undefined ? baseEnv[name] : fileVars[name];
  return expandEnvValue(fileVars.VITE_APP_NAME!, lookup, new Set(["VITE_APP_NAME"]));
}

/**
 * Load the repository-root `.env` into `process.env`.
 *
 * Idempotent and safe to call more than once: dotenv never overrides a key that
 * is already present, so values from the real environment always win over the
 * file, and a second call changes nothing.
 *
 * A missing `.env` is a no-op, not an error — production containers inject env
 * vars and ship no `.env` file.
 */
export function loadRootDotenv(options: LoadRootDotenvOptions = {}): LoadRootDotenvResult {
  const { includeWebAppName = true, mode, rootOverride } = options;
  const root = rootOverride ?? resolveRepoRoot();

  if (!root) {
    // Production injects env and may not have monorepo markers next to a
    // fully-bundled binary; stay silent there. Locally, a missing root usually
    // means a wrong CWD — surface that before Zod "required env" noise.
    if (!warnedNoRoot && process.env.NODE_ENV !== "production") {
      warnedNoRoot = true;
      console.warn(
        "[env] Could not find the monorepo root (no pnpm-workspace.yaml / turbo.json " +
          "above this module or process.cwd()). Root .env was not loaded — set env " +
          "vars in the process environment, or run from the repository tree.",
      );
    }
    return { root: null, envPath: null, loaded: false, parsed: {} };
  }

  // Snapshot keys already exported in the real process environment before
  // loading repo-root `.env`, so an app-local `apps/web/.env*` `VITE_APP_NAME`
  // outranks a root-file `VITE_APP_NAME` (matching `apps/web/vite.config.ts`)
  // without ever overriding an explicitly exported environment variable.
  const exportedKeys = new Set(Object.keys(process.env));
  const appNameAlreadyExported = process.env.VITE_APP_NAME !== undefined;

  const envPath = path.join(root, ".env");
  const result = loadEnv({ path: envPath });

  if (includeWebAppName && !appNameAlreadyExported) {
    // Mirror `apps/web/vite.config.ts`: include non-`VITE_*` keys loaded from
    // repo-root `.env` for `${VAR}` expansion while dropping root-only `VITE_*`
    // keys so `apps/web/.env*` remains authoritative for web branding.
    const expansionBase: Record<string, string | undefined> = { ...process.env };
    for (const key of Object.keys(result.parsed ?? {})) {
      if (key.startsWith("VITE_") && !exportedKeys.has(key)) {
        delete expansionBase[key];
      }
    }
    const resolvedMode = mode ?? (process.env.NODE_ENV || "development");
    const webAppName = readWebAppNameFallback(root, resolvedMode, expansionBase);
    if (webAppName !== undefined) {
      process.env.VITE_APP_NAME = webAppName;
    }
  }

  return {
    root,
    envPath,
    loaded: result.parsed !== undefined,
    parsed: result.parsed ?? {},
  };
}
