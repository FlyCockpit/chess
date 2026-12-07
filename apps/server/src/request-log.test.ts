import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRequestLog, requestLog, sanitizedRequestPath } from "./request-log";

afterEach(() => vi.restoreAllMocks());

describe("sanitizedRequestPath", () => {
  it.each([
    [
      "/api/auth/reset-password/PATH_SENTINEL?callbackURL=QUERY_SENTINEL",
      "/api/auth/reset-password/[redacted]",
    ],
    ["/api/auth/reset-password/ENCODED%2FSENTINEL", "/api/auth/reset-password/[redacted]"],
    ["/api/auth/verify-email?token=QUERY_SENTINEL", "/api/auth/verify-email"],
    [
      "/api/auth/callback/provider?code=CODE_SENTINEL&state=STATE_SENTINEL",
      "/api/auth/callback/provider",
    ],
    ["/en-US/reset-password?token=QUERY_SENTINEL", "/en-US/reset-password"],
    ["/rpc/chess/list?input=QUERY_SENTINEL", "/rpc/chess/list"],
    ["/api/cli/runner/ws?token=RUNNER_QUERY_SENTINEL", "/api/cli/runner/ws"],
  ])("sanitizes %s", (path, expected) => {
    expect(sanitizedRequestPath(`https://example.test${path}`)).toBe(expected);
  });
});

describe("requestLog", () => {
  it("never logs runner bearer/cookie/subprotocol or rejected query credentials", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const app = new Hono();
    app.use("*", requestLog);
    app.get("/api/cli/runner/ws", (c) => c.json({ error: "UNAUTHORIZED" }, 401));
    await app.request("/api/cli/runner/ws?token=QUERY_SENTINEL", {
      headers: {
        Authorization: "Bearer BEARER_SENTINEL",
        Cookie: "session=COOKIE_SENTINEL",
        "Sec-WebSocket-Protocol": "PROTOCOL_SENTINEL",
      },
    });
    expect(log).toHaveBeenCalledOnce();
    const output = JSON.stringify(log.mock.calls);
    expect(output).toContain("/api/cli/runner/ws 401");
    expect(output).not.toContain("SENTINEL");
  });

  it("logs no claim proof, token, claimant or fragment", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const app = new Hono();
    app.use("*", requestLog);
    app.post("/api/cli/runner/begin", (c) => c.json({ claimToken: "TOKEN_SENTINEL" }));
    app.get("/en-US/runner/claim", (c) => c.text("page"));
    await app.request("/api/cli/runner/begin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ proof: "PROOF_SENTINEL", email: "IDENTITY_SENTINEL" }),
    });
    await app.request("/en-US/runner/claim#runner-claim=TOKEN_SENTINEL");
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain("SENTINEL");
  });

  it("logs the request ID, method, safe path, status and duration once", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const app = new Hono<{ Variables: { requestId: string } }>();
    app.use("*", async (c, next) => {
      c.set("requestId", "request-123");
      await next();
    });
    app.use("*", requestLog);
    app.post("*", (c) => c.text("ok", 202));

    const res = await app.request("/api/auth/reset-password/PATH_SENTINEL?token=QUERY_SENTINEL", {
      method: "POST",
    });

    expect(res.status).toBe(202);
    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\[request-123\] POST \/api\/auth\/reset-password\/\[redacted\] 202 \d+ms$/,
      ),
    );
  });

  it("logs probes and static assets when quietProbesAndAssets is off (development)", async () => {
    const lines: string[] = [];
    const app = new Hono<{ Variables: { requestId: string } }>();
    app.use("/*", async (c, next) => {
      c.set("requestId", "abcd1234");
      await next();
    });
    app.use(
      "/*",
      createRequestLog((line) => lines.push(line), { quietProbesAndAssets: false }),
    );
    app.get("/health", (c) => c.json({ ok: true }));
    app.get("/ready", (c) => c.json({ ok: true }));
    app.get("/assets/app-123.js", (c) => c.text("console.log(1)"));
    app.get("/manifest.webmanifest", (c) => c.text("{}"));
    app.get("/favicon.ico", (c) => c.text("ico"));

    expect((await app.request("/health")).status).toBe(200);
    expect((await app.request("/ready")).status).toBe(200);
    expect((await app.request("/assets/app-123.js")).status).toBe(200);
    expect((await app.request("/manifest.webmanifest")).status).toBe(200);
    expect((await app.request("/favicon.ico")).status).toBe(200);

    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatch(/^\[abcd1234\] GET \/health 200 \d+ms$/);
    expect(lines[1]).toMatch(/^\[abcd1234\] GET \/ready 200 \d+ms$/);
    expect(lines[2]).toMatch(/^\[abcd1234\] GET \/assets\/app-123\.js 200 \d+ms$/);
    expect(lines[3]).toMatch(/^\[abcd1234\] GET \/manifest\.webmanifest 200 \d+ms$/);
    expect(lines[4]).toMatch(/^\[abcd1234\] GET \/favicon\.ico 200 \d+ms$/);
  });

  it("omits successful GET/HEAD probes and static assets in production", async () => {
    const lines: string[] = [];
    const app = new Hono<{ Variables: { requestId: string } }>();
    app.use("/*", async (c, next) => {
      c.set("requestId", "abcd1234");
      await next();
    });
    app.use(
      "/*",
      createRequestLog((line) => lines.push(line), { quietProbesAndAssets: true }),
    );
    app.get("/health", (c) => c.json({ ok: true }));
    app.get("/ready", (c) => c.json({ ok: true }));
    app.get("/assets/app-abc123.js", (c) => c.text("ok"));
    app.get("/assets/cached.css", (c) => c.body(null, 304));
    app.get("/favicon.ico", (c) => c.text("ico"));
    app.get("/manifest.webmanifest", (c) => c.text("{}"));
    app.get("/sw.js", (c) => c.text(""));
    app.get("/registerSW.js", (c) => c.text(""));
    app.get("/workbox-abc123.js", (c) => c.text(""));
    app.get("/pwa-32x32.png", (c) => c.text("png"));
    app.get("/pwa-64x64.png", (c) => c.text("png"));
    app.get("/pwa-128x128.png", (c) => c.text("png"));
    app.get("/pwa-192x192.png", (c) => c.text("png"));
    app.get("/pwa-512x512.png", (c) => c.text("png"));
    app.get("/apple-touch-icon-180x180.png", (c) => c.text("png"));
    app.get("/maskable-icon-512x512.png", (c) => c.text("png"));
    app.get("/offline.html", (c) => c.text("offline"));

    for (const [method, path] of [
      ["GET", "/health"],
      ["HEAD", "/health"],
      ["GET", "/ready"],
      ["HEAD", "/ready"],
      ["GET", "/assets/app-abc123.js"],
      ["HEAD", "/assets/app-abc123.js"],
      ["GET", "/assets/cached.css"],
      ["GET", "/favicon.ico"],
      ["GET", "/manifest.webmanifest"],
      ["GET", "/sw.js"],
      ["GET", "/registerSW.js"],
      ["GET", "/workbox-abc123.js"],
      ["GET", "/pwa-32x32.png"],
      ["GET", "/pwa-64x64.png"],
      ["GET", "/pwa-128x128.png"],
      ["GET", "/pwa-192x192.png"],
      ["GET", "/pwa-512x512.png"],
      ["GET", "/apple-touch-icon-180x180.png"],
      ["GET", "/maskable-icon-512x512.png"],
      ["GET", "/offline.html"],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status).toBeLessThan(400);
    }

    expect(lines).toEqual([]);
  });

  it("still logs errors on quieted probe and static asset paths in production", async () => {
    const lines: string[] = [];
    const app = new Hono<{ Variables: { requestId: string } }>();
    app.use("/*", async (c, next) => {
      c.set("requestId", "abcd1234");
      await next();
    });
    app.use(
      "/*",
      createRequestLog((line) => lines.push(line), { quietProbesAndAssets: true }),
    );
    app.get("/ready", (c) => c.json({ ok: false }, 503));
    app.get("/health", () => {
      throw new Error("boom");
    });
    app.onError((_err, c) => c.text("Internal Server Error", 500));

    expect((await app.request("/ready")).status).toBe(503);
    expect((await app.request("/assets/missing.js?secret=nope")).status).toBe(404);
    expect((await app.request("/favicon.ico")).status).toBe(404);
    expect((await app.request("/health")).status).toBe(500);

    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\[abcd1234\] GET \/ready 503 \d+ms$/);
    expect(lines[1]).toMatch(/^\[abcd1234\] GET \/assets\/missing\.js 404 \d+ms$/);
    expect(lines[2]).toMatch(/^\[abcd1234\] GET \/favicon\.ico 404 \d+ms$/);
    expect(lines[3]).toMatch(/^\[abcd1234\] GET \/health 500 \d+ms$/);
    expect(lines.join("\n")).not.toContain("secret=nope");
  });

  it("logs a 500 line and rethrows if a downstream handler rejects on a quieted path", async () => {
    const lines: string[] = [];
    const middleware = createRequestLog((line) => lines.push(line), { quietProbesAndAssets: true });
    const ctx = {
      req: { method: "GET", url: "https://example.test/health", path: "/health" },
      res: new Response(null, { status: 200 }),
      get: () => "abcd1234",
    };

    await expect(
      middleware(ctx as unknown as Parameters<typeof middleware>[0], async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[abcd1234\] GET \/health 500 \d+ms$/);
  });

  it("still logs non-asset requests, traversal attempts, and non-GET/HEAD probe/asset methods in production", async () => {
    const lines: string[] = [];
    const app = new Hono<{ Variables: { requestId: string } }>();
    app.use("/*", async (c, next) => {
      c.set("requestId", "abcd1234");
      await next();
    });
    app.use(
      "/*",
      createRequestLog((line) => lines.push(line), { quietProbesAndAssets: true }),
    );
    app.get("/en-US/setup", (c) => c.text("setup"));
    app.post("/rpc/setup/bootstrapFirstAdmin", (c) => c.json({ ok: true }));
    app.get("/api/assets/file-1", (c) => c.text("asset"));
    app.get("/robots.txt", (c) => c.text("User-agent: *"));
    app.get("/.well-known/security.txt", (c) => c.text("Contact: mailto:security@example.com"));
    app.get("/third-party/stockfish/stockfish-17.1.tar.gz", (c) => c.text("tar"));
    app.get("/api/auth/reset-password/:token", (c) => c.text("reset"));
    app.post("/health", (c) => c.json({ ok: true }));

    expect((await app.request("/en-US/setup")).status).toBe(200);
    expect((await app.request("/rpc/setup/bootstrapFirstAdmin", { method: "POST" })).status).toBe(
      200,
    );
    expect((await app.request("/api/assets/file-1")).status).toBe(200);
    expect((await app.request("/robots.txt")).status).toBe(200);
    expect((await app.request("/.well-known/security.txt")).status).toBe(200);
    expect((await app.request("/third-party/stockfish/stockfish-17.1.tar.gz")).status).toBe(200);
    expect((await app.request("/assets/../api/auth/reset-password/tok123")).status).toBe(200);
    expect((await app.request("/health", { method: "POST" })).status).toBe(200);

    // Direct middleware calls with unnormalized traversal/encoded-slash paths under /assets/
    const traversalMiddleware = createRequestLog((line) => lines.push(line), {
      quietProbesAndAssets: true,
    });
    await traversalMiddleware(
      {
        req: {
          method: "GET",
          url: "https://example.test/assets/%2e%2e/secret",
          path: "/assets/%2e%2e/secret",
        },
        res: new Response(null, { status: 200 }),
        get: () => "abcd1234",
      } as unknown as Parameters<typeof traversalMiddleware>[0],
      async () => {},
    );
    await traversalMiddleware(
      {
        req: {
          method: "GET",
          url: "https://example.test/assets/foo%2fbar",
          path: "/assets/foo%2fbar",
        },
        res: new Response(null, { status: 200 }),
        get: () => "abcd1234",
      } as unknown as Parameters<typeof traversalMiddleware>[0],
      async () => {},
    );
    await traversalMiddleware(
      {
        req: {
          method: "GET",
          url: "https://example.test/assets/..%5Csecret",
          path: "/assets/..%5Csecret",
        },
        res: new Response(null, { status: 200 }),
        get: () => "abcd1234",
      } as unknown as Parameters<typeof traversalMiddleware>[0],
      async () => {},
    );

    expect(lines).toHaveLength(11);
    expect(lines[0]).toMatch(/^\[abcd1234\] GET \/en-US\/setup 200 \d+ms$/);
    expect(lines[1]).toMatch(/^\[abcd1234\] POST \/rpc\/setup\/bootstrapFirstAdmin 200 \d+ms$/);
    expect(lines[2]).toMatch(/^\[abcd1234\] GET \/api\/assets\/file-1 200 \d+ms$/);
    expect(lines[3]).toMatch(/^\[abcd1234\] GET \/robots\.txt 200 \d+ms$/);
    expect(lines[4]).toMatch(/^\[abcd1234\] GET \/\.well-known\/security\.txt 200 \d+ms$/);
    expect(lines[5]).toMatch(
      /^\[abcd1234\] GET \/third-party\/stockfish\/stockfish-17\.1\.tar\.gz 200 \d+ms$/,
    );
    expect(lines[6]).toMatch(
      /^\[abcd1234\] GET \/api\/auth\/reset-password\/\[redacted\] 200 \d+ms$/,
    );
    expect(lines[7]).toMatch(/^\[abcd1234\] POST \/health 200 \d+ms$/);
    expect(lines[8]).toMatch(/^\[abcd1234\] GET \/secret 200 \d+ms$/);
    expect(lines[9]).toMatch(/^\[abcd1234\] GET \/assets\/foo%2fbar 200 \d+ms$/);
    expect(lines[10]).toMatch(/^\[abcd1234\] GET \/assets\/\.\.%5Csecret 200 \d+ms$/);
    expect(lines.join("\n")).not.toContain("tok123");
  });
});
