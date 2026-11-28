/** Real Better Auth + PostgreSQL; invoked only by the owned disposable runner. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

export async function impersonationCheck() {
  assert.equal(process.env.RUNTIME_OPERATIONS_CHILD, "owned-disposable-services");
  assert.equal(process.argv[2], "--runtime-child");
  assert.equal(process.argv[3], "impersonation");
  const serverRequire = createRequire(new URL("../../apps/server/package.json", import.meta.url));
  const apiRequire = createRequire(new URL("../../packages/api/package.json", import.meta.url));
  const [{ Hono }, { createRouterClient }, { auth }, { default: prisma }, gate, fence, api] =
    await Promise.all([
      import(serverRequire.resolve("hono")),
      import(apiRequire.resolve("@orpc/server")),
      import("../../packages/auth/src/index.ts"),
      import("../../packages/db/src/index.ts"),
      import("../../apps/server/src/better-auth-admin-gate.ts"),
      import("../../packages/auth/src/password-sign-in-fence.ts"),
      import("../../packages/api/src/routers/users.ts"),
    ]);
  const app = new Hono();
  app.use("/api/auth/admin/*", gate.betterAuthAdminGate);
  app.all("/api/auth/*", (c) => {
    const headers = new Headers(c.req.raw.headers);
    headers.delete("authorization");
    const request = new Request(c.req.raw, { headers });
    return c.req.path === "/api/auth/sign-in/email"
      ? fence.withPasswordSignInFence(request, () => auth.handler(request))
      : auth.handler(request);
  });
  const origin = process.env.BETTER_AUTH_URL;
  const users = [];
  const password = `Disposable-impersonation-${randomUUID()}`;
  const passwordHash = await (await auth.$context).password.hash(password);
  const fixture = async (role = "user") => {
    const id = `impersonation-${randomUUID()}`;
    users.push(id);
    return prisma.user.create({
      data: {
        id,
        name: "Impersonation fixture",
        email: `${id}@example.test`,
        emailVerified: true,
        role,
        accounts: {
          create: { accountId: id, providerId: "credential", password: passwordHash },
        },
      },
    });
  };
  const request = (path, jar, body = {}, extraHeaders = {}, method = "POST") =>
    app.request(`${origin}/api/auth${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin,
        cookie: [...jar].map(([key, value]) => `${key}=${value}`).join("; "),
        ...extraHeaders,
      },
      ...(method === "GET" || method === "HEAD" ? {} : { body: JSON.stringify(body) }),
    });
  const apply = (jar, response) => {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0];
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (!value || /max-age=0(?:;|$)/i.test(cookie)) jar.delete(name);
      else jar.set(name, value);
    }
  };
  const session = (jar) =>
    auth.api.getSession({
      headers: new Headers({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }),
    });
  const signIn = async (actor) => {
    const jar = new Map();
    const response = await request("/sign-in/email", jar, { email: actor.email, password });
    assert.equal(response.status, 200);
    apply(jar, response);
    await prisma.user.update({ where: { id: actor.id }, data: { twoFactorEnabled: true } });
    return { jar, session: await session(jar) };
  };
  const begin = async (existing) => {
    const actor = existing?.actor ?? (await fixture("admin"));
    const target = existing?.target ?? (await fixture());
    // Genuine primary sign-in during the existing enrollment grace.
    const { jar, session: original } = await signIn(actor);
    assert.equal(original.user.role, "admin");
    assert.ok(original.session.authenticatedAt);
    const response = await request("/admin/impersonate-user", jar, { userId: target.id });
    assert.equal(response.status, 200, "real Better Auth impersonation succeeds");
    apply(jar, response);
    const impersonated = await session(jar);
    assert.equal(impersonated.user.id, target.id);
    assert.equal(impersonated.session.impersonatedBy, actor.id);
    assert.equal(impersonated.session.authenticatedAt, null);
    return { actor, target, original, impersonated, jar };
  };
  try {
    const manager = await fixture("admin");
    const managerSignIn = await signIn(manager);
    const managerClient = createRouterClient(api.usersRouter, {
      context: { session: managerSignIn.session },
    });
    const victim = await fixture();
    await prisma.user.update({ where: { id: victim.id }, data: { banned: true } });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: victim.id } });
    const blockedPaths = [
      "update-user",
      "unban-user",
      "set-user-password",
      "create-user",
      "revoke-user-session",
      "revoke-user-sessions",
      "remove-user",
      "set-role",
      "ban-user",
      "list-users",
      "get-user",
      "list-user-sessions",
      "unknown",
    ];
    const refuse = async (path, body, method = "POST") => {
      const response = await request(path, managerSignIn.jar, body, {}, method);
      assert.equal(response.status, 403, `${method} ${path} must be refused`);
      if (method !== "HEAD") {
        assert.equal((await response.json()).error, "USE_ORPC_USER_MANAGEMENT");
      }
      assert.deepEqual(await prisma.user.findUniqueOrThrow({ where: { id: victim.id } }), before);
    };
    for (const path of blockedPaths) {
      await refuse(`/admin/${path}`, { userId: victim.id, data: { name: "changed" } });
    }
    for (const [key, value] of Object.entries({
      createdAt: "2099-01-01T00:00:00.000Z",
      twoFactorEnabled: true,
      banReason: "changed",
      name: "changed",
      locale: "fr",
      unknown: "changed",
    })) {
      await refuse("/admin/update-user", { userId: victim.id, data: { [key]: value } });
    }
    for (const path of [
      "/admin/impersonate-user/",
      "/admin/Impersonate-user",
      "/admin//impersonate-user",
      "/admin/stop-impersonating/",
      "/admin/Stop-impersonating",
      "/admin//stop-impersonating",
      "/admin/%69mpersonate-user",
      "/admin/%73top-impersonating",
    ])
      await refuse(path, { userId: victim.id });
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      await refuse("/admin/impersonate-user", { userId: victim.id }, method);
      await refuse("/admin/stop-impersonating", {}, method);
    }

    for (const action of ["archive", "remove", "setRole"]) {
      const flow = await begin();
      const unrelated = await begin();
      assert.ok(await session(unrelated.jar));
      if (action === "setRole") {
        await managerClient.setRole({ userId: flow.actor.id, role: "user" });
      } else {
        await managerClient[action]({ userId: flow.actor.id });
      }
      assert.equal(
        await prisma.session.count({ where: { impersonatedBy: flow.actor.id } }),
        0,
        action,
      );
      assert.equal(await session(flow.jar), null, `${action} revokes the impersonation cookie`);
      assert.ok(await session(unrelated.jar), `${action} preserves unrelated sessions`);
      assert.ok(
        await prisma.session.findUnique({ where: { id: unrelated.impersonated.session.id } }),
      );
      assert.ok(await session(managerSignIn.jar), `${action} preserves the managing admin`);
    }
    // Pause after Better Auth has authorized the actor but before its adapter
    // inserts the impersonation session. Demotion must fence that late write.
    const raceActor = await fixture("admin");
    const raceTarget = await fixture();
    const raceSignIn = await signIn(raceActor);
    const adapter = (await auth.$context).internalAdapter;
    const originalCreateSession = adapter.createSession;
    let signalPaused;
    const paused = new Promise((resolve) => {
      signalPaused = resolve;
    });
    let releaseInsertion;
    const insertionReleased = new Promise((resolve) => {
      releaseInsertion = resolve;
    });
    let pending;
    try {
      adapter.createSession = async function (...args) {
        if (args[2]?.impersonatedBy === raceActor.id) {
          signalPaused();
          await insertionReleased;
        }
        return originalCreateSession.apply(this, args);
      };
      pending = request("/admin/impersonate-user", raceSignIn.jar, { userId: raceTarget.id });
      await Promise.race([
        paused,
        pending.then(() => {
          throw new Error("impersonation ended before session insertion");
        }),
      ]);
      await managerClient.setRole({ userId: raceActor.id, role: "user" });
      releaseInsertion();
      const response = await pending;
      assert.ok([401, 403].includes(response.status), "demotion refuses the late impersonation");
      assert.equal(response.headers.getSetCookie().length, 0);
      assert.equal(await prisma.session.count({ where: { impersonatedBy: raceActor.id } }), 0);
    } finally {
      releaseInsertion();
      adapter.createSession = originalCreateSession;
      if (pending) await pending;
    }
    // The inverse ordering matters too: an insertion holding the credential
    // lock must commit before demotion starts its serializable snapshot.
    const insertionActor = await fixture("admin");
    const insertionTarget = await fixture();
    const insertionSignIn = await signIn(insertionActor);
    const [{ createCredentialSetupAdapter }, { loadPg }] = await Promise.all([
      import("../../packages/auth/src/credential-setup-adapter.ts"),
      import("../db/lib/prisma.mjs"),
    ]);
    const pg = loadPg();
    const observer = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await observer.connect();
    let signalInsert;
    const insertPaused = new Promise((resolve) => {
      signalInsert = resolve;
    });
    let releaseInsert;
    const insertReleased = new Promise((resolve) => {
      releaseInsert = resolve;
    });
    const delayedDatabase = prisma.$extends({
      query: {
        session: {
          async create({ args, query }) {
            signalInsert();
            await insertReleased;
            return query(args);
          },
        },
      },
    });
    const insertionAdapter = createCredentialSetupAdapter(delayedDatabase)({});
    let insertion;
    let demotion;
    try {
      const baseline = await observer.query(
        "SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'",
      );
      insertion = insertionAdapter.create({
        model: "session",
        data: fence.bindImpersonationSession(
          {
            userId: insertionTarget.id,
            impersonatedBy: insertionActor.id,
            token: randomUUID(),
            origin: "sign-in",
            expiresAt: new Date(Date.now() + 600_000),
          },
          {
            path: "/admin/impersonate-user",
            context: { session: { session: insertionSignIn.session.session } },
          },
        ),
      });
      await Promise.race([
        insertPaused,
        insertion.then(() => {
          throw new Error("Expected paused session insertion");
        }),
        delay(5000).then(() => {
          throw new Error("Timed out waiting for session insertion");
        }),
      ]);
      demotion = managerClient.setRole({ userId: insertionActor.id, role: "user" });
      // Attach handlers immediately so failures while observing do not become
      // unhandled rejections; await the original operation after releasing.
      demotion.catch(() => {});
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline) {
        const result = await observer.query(
          "SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'",
        );
        if (result.rows[0].n > baseline.rows[0].n) {
          waiting = true;
          break;
        }
        await delay(10);
      }
      assert.ok(waiting, "demotion waits for the insertion credential lock");
      releaseInsert();
      await insertion;
      await demotion;
      assert.equal(await prisma.session.count({ where: { impersonatedBy: insertionActor.id } }), 0);
      assert.ok(await session(insertionSignIn.jar), "demotion preserves the primary session");
    } finally {
      releaseInsert();
      await Promise.allSettled([insertion, demotion].filter(Boolean));
      await observer.end();
    }
    for (const state of ["active", "banned", "deletion-pending"]) {
      const flow = await begin();
      assert.equal((await request("/admin/list-users", flow.jar)).status, 403);
      const client = createRouterClient(api.usersRouter, {
        context: { session: flow.impersonated },
      });
      await assert.rejects(client.list({ limit: 1 }), (error) => error.code === "NOT_FOUND");
      if (state !== "active") {
        // Defense in depth when a status changes while a target row survives.
        // Normal archival/deletion also revokes sessions; no revoked row may
        // become live just to facilitate returning from impersonation.
        await prisma.user.update({
          where: { id: flow.target.id },
          data:
            state === "banned"
              ? { banned: true }
              : { deletionRequestedAt: new Date(), deletionState: "pending" },
        });
      }
      const cookieBefore = new Map(flow.jar);
      const csrf = await request(
        "/admin/stop-impersonating",
        flow.jar,
        {},
        {
          origin: "https://untrusted.example.test",
        },
      );
      assert.equal(csrf.status, 403, "Better Auth rejects foreign-origin restoration");
      assert.equal(csrf.headers.getSetCookie().length, 0);
      assert.deepEqual(flow.jar, cookieBefore);
      assert.ok(await prisma.session.findUnique({ where: { id: flow.impersonated.session.id } }));
      const response = await request(
        "/admin/stop-impersonating",
        flow.jar,
        {},
        {
          "x-expected-user": flow.target.id,
        },
      );
      assert.equal(response.status, 200, `return from ${state} target succeeds`);
      apply(flow.jar, response);
      const restored = await session(flow.jar);
      assert.equal(restored.user.id, flow.actor.id);
      assert.equal(restored.user.role, "admin");
      assert.equal(restored.session.id, flow.original.session.id);
      assert.equal(restored.session.impersonatedBy, null);
      assert.equal(
        +new Date(restored.session.authenticatedAt),
        +new Date(flow.original.session.authenticatedAt),
      );
      assert.equal(
        await prisma.session.findUnique({ where: { id: flow.impersonated.session.id } }),
        null,
      );
      assert.equal(
        [...flow.jar.keys()].some((key) => key.endsWith(".admin_session")),
        false,
      );
      const restoredClient = createRouterClient(api.usersRouter, {
        context: { session: restored },
      });
      assert.ok(await restoredClient.list({ limit: 1 }));
    }
    for (const state of [
      "revoked",
      "expired",
      "device-session",
      "nested-impersonation",
      "demoted",
      "banned",
      "deletion-pending",
      "unverified",
      "needs-2fa",
    ]) {
      const flow = await begin();
      if (state === "revoked")
        await prisma.session.delete({ where: { id: flow.original.session.id } });
      else if (state === "expired")
        await prisma.session.update({
          where: { id: flow.original.session.id },
          data: { expiresAt: new Date(0) },
        });
      else if (state === "device-session" || state === "nested-impersonation")
        await prisma.session.update({
          where: { id: flow.original.session.id },
          data:
            state === "device-session"
              ? { origin: "device-flow" }
              : { impersonatedBy: flow.target.id },
        });
      else
        await prisma.user.update({
          where: { id: flow.actor.id },
          data:
            state === "demoted"
              ? { role: "user" }
              : state === "banned"
                ? { banned: true }
                : state === "deletion-pending"
                  ? { deletionRequestedAt: new Date(), deletionState: "pending" }
                  : state === "unverified"
                    ? { emailVerified: false }
                    : { twoFactorEnabled: false, createdAt: new Date("2025-01-01") },
        });
      const response = await request("/admin/stop-impersonating", flow.jar);
      assert.ok([401, 403].includes(response.status), `refuse ${state} actor`);
      assert.equal(response.headers.getSetCookie().length, 0);
      assert.equal((await session(flow.jar)).user.id, flow.target.id);
    }
    for (const state of [
      "missing-cookie",
      "tampered-cookie",
      "unrelated-cookie",
      "no-target-session",
    ]) {
      const flow = await begin();
      const name = [...flow.jar.keys()].find((key) => key.endsWith(".admin_session"));
      assert.ok(name);
      if (state === "missing-cookie") flow.jar.delete(name);
      else if (state === "tampered-cookie") flow.jar.set(name, `${flow.jar.get(name)}tampered`);
      else if (state === "unrelated-cookie") {
        const other = await begin();
        flow.jar.set(name, other.jar.get(name));
      } else await prisma.session.delete({ where: { id: flow.impersonated.session.id } });
      const response = await request("/admin/stop-impersonating", flow.jar);
      assert.equal(response.status, 401, `refuse ${state}`);
      assert.equal(response.headers.getSetCookie().length, 0);
    }
    // Two legitimately signed saved cookies for the same actor. The malformed
    // first value used to be discarded by Hono, while Better Call stripped the
    // opening quote and last character and restored the expired saved session.
    const expired = await begin();
    await prisma.session.update({
      where: { id: expired.original.session.id },
      data: { expiresAt: new Date(0) },
    });
    await prisma.user.update({
      where: { id: expired.actor.id },
      data: { twoFactorEnabled: false },
    });
    const live = await begin(expired);
    const savedName = [...live.jar.keys()].find((key) => key.endsWith(".admin_session"));
    assert.ok(savedName);
    const otherCookies = [...live.jar]
      .filter(([key]) => key !== savedName)
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
    for (const prefix of [
      `${savedName}="${expired.jar.get(savedName)}X`,
      `${savedName}=${expired.jar.get(savedName)}`,
    ]) {
      const response = await request(
        "/admin/stop-impersonating",
        live.jar,
        {},
        {
          cookie: `${prefix}; ${savedName}=${live.jar.get(savedName)}; ${otherCookies}`,
        },
      );
      assert.equal(response.status, 401, "ambiguous saved cookies cannot restore an expired actor");
      assert.equal(response.headers.getSetCookie().length, 0);
      assert.ok(await prisma.session.findUnique({ where: { id: live.impersonated.session.id } }));
    }
    console.log(
      "impersonation: real Better Auth gate refusals, session revocation, both demotion races, restoration, actor policy, cookie binding and CSRF passed.",
    );
  } finally {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  }
}
