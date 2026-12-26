import prisma, { type Prisma } from "@cockpit-chess/db";
import { BASE_ERROR_CODES, type BetterAuthOptions } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError } from "better-auth/api";
import { ownerActiveInTransaction } from "./account-deletion.js";
import { revokeCredentialsAfterPasswordReset } from "./credential-revocation.js";
import { lockCliCredentials } from "./device-redemption-lock.js";
import { withLockSlot } from "./lock-slots.js";
import { admitResetSpend, RESET_ACCOUNT_UNAVAILABLE_CODE } from "./password-reset-links.js";
import { impersonationSessionBinding } from "./password-sign-in-fence.js";
import {
  assertPasswordWriteLocked,
  isResetPasswordWrite,
  passwordWriteLockKey,
} from "./password-write-lock.js";
import { isAdminRole } from "./roles.js";
import {
  deleteResetLinks,
  lockSetPasswordLinks,
  RESET_PASSWORD_IDENTIFIER_PREFIX,
  readDatabaseNow,
} from "./set-password-link-lock.js";
import { clearPendingInvitePassword } from "./sso-invite-activation.js";
import {
  authorizeAdminInvite,
  BOOTSTRAP_LOCK_KEY,
  BOOTSTRAP_TOKEN_IDENTIFIER,
  getAllowedUserCreationMode,
  SETUP_TOKEN_PREFIX,
} from "./user-creation-policy.js";

type Adapter = ReturnType<ReturnType<typeof prismaAdapter>>;

/** One client, one acyclic order. No separate/nested lock connection. */
async function lockActivation(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${passwordWriteLockKey(userId)}))`;
  await lockCliCredentials(userId, tx);
  await lockSetPasswordLinks(userId, tx);
  if (!(await ownerActiveInTransaction(tx, userId))) throw new APIError("UNAUTHORIZED");
}

/**
 * Global transactions stay OFF. Only the reset's existing adapter transaction
 * is real. Verification writes, IdP inserts and token updates use short local transactions;
 * signup locale reads, SMTP and callback network work never sit inside one.
 */
export function createCredentialSetupAdapter(database = prisma) {
  return (options: BetterAuthOptions): Adapter => {
    const admittedResets = new WeakMap<Prisma.TransactionClient, Set<string>>();
    const make = (client: typeof prisma | Prisma.TransactionClient) =>
      prismaAdapter(client, { provider: "postgresql" })(options);
    const bind = (inner: Adapter, tx?: Prisma.TransactionClient): Adapter => {
      // Set only after reset consumption acquired CLI credentials, before
      // admission takes the setup lock. Never take another owner's lock later.
      let resetCredentialOwner: string | undefined;
      const admitResetRow = async (row: { identifier: string; value: string }) => {
        if (!row.identifier.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX)) return;
        if (!tx || !isResetPasswordWrite())
          throw new Error("Reset consumption requires its password transaction");
        assertPasswordWriteLocked();
        if (resetCredentialOwner !== undefined && resetCredentialOwner !== row.value)
          throw new APIError("UNAUTHORIZED");
        const token = row.identifier.slice(RESET_PASSWORD_IDENTIFIER_PREFIX.length);
        let admitted = admittedResets.get(tx);
        if (admitted?.has(token)) return;
        await lockCliCredentials(row.value, tx);
        resetCredentialOwner = row.value;
        if (!(await admitResetSpend(tx, token))) {
          throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
        }
        if (!admitted) {
          admitted = new Set<string>();
          admittedResets.set(tx, admitted);
        }
        admitted.add(token);
      };
      /** Current non-FK auth proofs must share deletion's owner fence. */
      const createVerification = async <T>(
        data: Record<string, unknown>,
        write: (adapter: Adapter, createdAt?: Date) => Promise<T>,
      ): Promise<T> => {
        const { identifier, value } = data;
        if (typeof identifier !== "string" || typeof value !== "string")
          throw new Error("Authentication verification requires an identifier and value");
        const isResetPassword = identifier.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX);
        if (isResetPassword && value.trim().length === 0) throw new APIError("UNAUTHORIZED");
        const insert = async (client: Prisma.TransactionClient, writer: Adapter) => {
          // Resolve children through their live challenge/session anchor. Resolve
          // again after acquiring the owner's lock: an early lookup is no proof
          // that reset/deletion did not remove the anchor while this write waited.
          const resolveOwner = async (): Promise<string | null> => {
            if (identifier.startsWith("2fa-otp-") || identifier.startsWith("2fa-attempts-")) {
              const key = identifier.slice(identifier.startsWith("2fa-otp-") ? 8 : 13);
              if (key.startsWith("2fa-")) {
                const challenge = await client.verification.findFirst({
                  where: { identifier: key, expiresAt: { gt: new Date() } },
                  select: { value: true },
                });
                if (!challenge) throw new APIError("UNAUTHORIZED");
                return challenge.value;
              }
              const separator = key.lastIndexOf("!");
              if (!identifier.startsWith("2fa-otp-") || separator < 1)
                throw new APIError("UNAUTHORIZED");
              const userId = key.slice(0, separator);
              const session = await client.session.findFirst({
                where: { id: key.slice(separator + 1), userId, expiresAt: { gt: new Date() } },
                select: { id: true },
              });
              if (!session) throw new APIError("UNAUTHORIZED");
              return userId;
            }
            if (
              identifier.startsWith("reset-password:") ||
              identifier.startsWith("2fa-") ||
              identifier.startsWith("trust-device-") ||
              identifier.startsWith("delete-account-") ||
              identifier.startsWith("runner-limit-totp:v1:")
            )
              return value;
            if (
              identifier.startsWith("auth-state:") ||
              identifier.startsWith("reset-password-mailed:") ||
              identifier.startsWith("runner-limits:v1:") ||
              identifier.startsWith("runner-limit-proof:v1:")
            ) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(value);
              } catch {
                throw new APIError("UNAUTHORIZED");
              }
              if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
                throw new APIError("UNAUTHORIZED");
              const record = parsed as Record<string, unknown>;
              if (identifier.startsWith("auth-state:")) {
                if (record.link === undefined) return null; // Anonymous sign-in state, ten-minute TTL.
                if (typeof record.link !== "object" || record.link === null)
                  throw new APIError("UNAUTHORIZED");
                const link = record.link as Record<string, unknown>;
                if (typeof link.userId !== "string" || typeof link.email !== "string")
                  throw new APIError("UNAUTHORIZED");
                const owner = await client.user.findUnique({
                  where: { id: link.userId },
                  select: { email: true },
                });
                if (owner?.email !== link.email) throw new APIError("UNAUTHORIZED");
                return link.userId;
              }
              if (typeof record.userId !== "string") throw new APIError("UNAUTHORIZED");
              return record.userId;
            }
            throw new Error("Unsupported authentication verification namespace");
          };
          const owner = await resolveOwner();
          if (owner === null) return write(writer);
          if (tx) {
            assertPasswordWriteLocked();
            if (resetCredentialOwner !== owner) throw new APIError("UNAUTHORIZED");
          } else {
            await lockCliCredentials(owner, client);
          }
          // Serialize reset-password link minting with password-change/reset
          // link cleanup (which always takes set-password-link, even when
          // revokeOtherSessions is false and cli-credentials is not taken).
          // Taken after cli-credentials to preserve password -> cli -> setup.
          if (isResetPassword) await lockSetPasswordLinks(owner, client);
          if (!(await ownerActiveInTransaction(client, owner))) {
            if (isResetPassword)
              throw new APIError("UNAUTHORIZED", {
                code: RESET_ACCOUNT_UNAVAILABLE_CODE,
                message: "Authentication request unavailable",
              });
            throw new APIError("UNAUTHORIZED");
          }
          if ((await resolveOwner()) !== owner) throw new APIError("UNAUTHORIZED");
          const createdAt = isResetPassword ? await readDatabaseNow(client) : undefined;
          return write(writer, createdAt);
        };
        if (tx) return insert(tx, inner);
        return withLockSlot(() =>
          database.$transaction((client) => insert(client, make(client)), {
            isolationLevel: "ReadCommitted",
            timeout: 20_000,
          }),
        );
      };
      const verificationWrite = async <T>(
        args: Parameters<Adapter["update"]>[0],
        write: (adapter: Adapter) => Promise<T>,
      ): Promise<T> => {
        // /verify-email uses updateUserByEmail; IdP activation uses id.
        // Email is immutable. Require scalar, case-sensitive equality before
        // lookup, locks or writes: one selector must identify exactly one user.
        if (
          args.where.length !== 1 ||
          !["id", "email"].includes(args.where[0]!.field) ||
          (args.where[0]!.operator && args.where[0]!.operator !== "eq") ||
          args.where[0]!.mode === "insensitive" ||
          typeof args.where[0]!.value !== "string"
        ) {
          throw new Error("Activation requires an exact user selector");
        }
        const target = await inner.findOne<{ id: string }>({ model: "user", where: args.where });
        if (!target) return write(inner);
        const userId = target.id;
        if (tx) {
          // Reset already holds password-write/credential; never reacquire them.
          await lockSetPasswordLinks(userId, tx);
          const result = await write(inner);
          await deleteResetLinks(userId, tx);
          return result;
        }
        return withLockSlot(() =>
          database.$transaction(async (client) => {
            await lockActivation(client, userId);
            const result = await write(make(client));
            await deleteResetLinks(userId, client);
            return result;
          }),
        );
      };
      /** Existing linked IdP callbacks update tokens before creating a session. */
      const idpAccountWrite = async <T>(
        args: Parameters<Adapter["update"]>[0],
        write: (adapter: Adapter) => Promise<T>,
      ): Promise<T> => {
        const selector = args.where[0];
        if (
          args.where.length !== 1 ||
          selector?.field !== "id" ||
          (selector.operator && selector.operator !== "eq") ||
          selector.mode === "insensitive" ||
          typeof selector.value !== "string"
        )
          throw new Error("IdP account updates require an exact account selector");
        type Binding = { userId: string; providerId: string; accountId: string; issuer?: string };
        const target = await inner.findOne<Binding>({
          model: "account",
          where: args.where,
        });
        if (!target) throw new APIError("UNAUTHORIZED");
        if (target.providerId === "credential") return write(inner);
        // Identity binding is not writable through token refresh/callback updates.
        const identityFields = ["userId", "providerId", "accountId", "issuer"] as const;
        if (identityFields.some((key) => key in args.update && args.update[key] !== target[key]))
          throw new Error("IdP account identity cannot change during token update");
        if (tx) throw new Error("IdP token updates cannot nest inside a reset transaction");
        return withLockSlot(() =>
          database.$transaction(
            async (client) => {
              await lockCliCredentials(target.userId, client);
              if (!(await ownerActiveInTransaction(client, target.userId)))
                throw new APIError("UNAUTHORIZED");
              const writer = make(client);
              const current = await writer.findOne<Binding>({
                model: "account",
                where: args.where,
              });
              if (!current || identityFields.some((key) => current[key] !== target[key]))
                throw new APIError("UNAUTHORIZED");
              return write(writer);
            },
            { isolationLevel: "ReadCommitted", timeout: 20_000 },
          ),
        );
      };
      return {
        ...inner,
        // BA consults this AFTER transaction failure to decide whether queued
        // hooks must run for writes that could not roll back. Advertise the
        // selective reset truth per request, without mutating shared options.
        options: inner.options && {
          ...inner.options,
          adapterConfig: {
            ...inner.options.adapterConfig,
            get transaction() {
              return isResetPasswordWrite() ? inner.transaction : false;
            },
          },
        },
        transaction: async (callback) => {
          if (tx || !isResetPasswordWrite()) return callback(bind(inner, tx));
          // The outer password-write holder reserved this nested slot before
          // opening its lock connection. Hooks flush after this returns/releases.
          return withLockSlot(() =>
            database.$transaction(async (client) => {
              return callback(bind(make(client), client));
            }),
          );
        },
        deleteMany: async (args) => {
          if (args.model.toLowerCase() === "verification" && tx && isResetPasswordWrite()) {
            const hasOr = args.where.some((clause) => clause.connector === "OR");
            const idClause = hasOr
              ? undefined
              : args.where.find(
                  (clause) =>
                    clause.field === "identifier" &&
                    (!clause.operator || clause.operator === "eq") &&
                    clause.mode !== "insensitive" &&
                    typeof clause.value === "string" &&
                    clause.value.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX),
                );
            if (idClause && typeof idClause.value === "string") {
              // Better Auth 1.7.29's consumeVerificationValue runs deleteMany to
              // clear duplicate rows before consumeOne. Admit the reset spend (and
              // acquire the owner credential lock) before any write executes in tx.
              const [row] = await inner.findMany<{ identifier: string; value: string }>({
                model: "verification",
                where: [{ field: "identifier", value: idClause.value }],
                sortBy: { field: "createdAt", direction: "desc" },
                limit: 1,
              });
              if (row) await admitResetRow(row);
            }
          }
          return inner.deleteMany(args);
        },
        consumeOne: async (args) => {
          if (args.model.toLowerCase() !== "verification") return inner.consumeOne(args);
          const row = await inner.findOne<{ identifier: string; value: string }>({ ...args });
          if (row) await admitResetRow(row);
          return inner.consumeOne(args);
        },
        update: async <T>(args: Parameters<Adapter["update"]>[0]): Promise<T | null> => {
          if (args.model.toLowerCase() === "account")
            return idpAccountWrite(args, (writer) => writer.update<T>(args));
          if (args.model.toLowerCase() !== "user" || args.update.emailVerified !== true)
            return inner.update<T>(args);
          return verificationWrite(args, (writer) => writer.update<T>(args));
        },
        updateMany: async (args) => {
          if (args.model.toLowerCase() === "account") {
            // Pinned Better Auth's updatePassword is the only bulk account writer.
            // Its password-write/reset hooks already own that authorization path.
            const credential = args.where.find((selector) => selector.field === "providerId");
            const user = args.where.find((selector) => selector.field === "userId");
            const account = args.where.find((selector) => selector.field === "accountId");
            const passwordWrite =
              args.where.length === 3 &&
              credential?.value === "credential" &&
              typeof user?.value === "string" &&
              account?.value === user.value &&
              args.where.every(
                (selector) =>
                  (!selector.operator || selector.operator === "eq") &&
                  selector.mode !== "insensitive" &&
                  (!selector.connector || selector.connector === "AND"),
              ) &&
              typeof args.update.password === "string" &&
              Object.keys(args.update).every((key) => key === "password" || key === "updatedAt");
            if (passwordWrite) return inner.updateMany(args);
            return idpAccountWrite(args, (writer) => writer.updateMany(args));
          }
          if (args.model.toLowerCase() !== "user" || args.update.emailVerified !== true)
            return inner.updateMany(args);
          return verificationWrite(args, (writer) => writer.updateMany(args));
        },
        create: async <T extends Record<string, unknown>, R = T>(args: {
          model: string;
          data: Omit<T, "id">;
          select?: string[];
          forceAllowId?: boolean;
        }): Promise<R> => {
          if (args.model.toLowerCase() === "verification")
            return createVerification(args.data, (writer, createdAt) => {
              if (!createdAt) return writer.create<T, R>(args);
              const data = { ...args.data };
              Reflect.set(data, "createdAt", createdAt);
              return writer.create<T, R>({ ...args, data });
            });
          if (args.model.toLowerCase() === "session" && args.data.impersonatedBy) {
            if (tx) throw new Error("Impersonation cannot nest inside a reset transaction");
            const binding = Object.getOwnPropertyDescriptor(args.data, impersonationSessionBinding)
              ?.value as
              | { actorId?: unknown; parentSessionId?: unknown; targetUserId?: unknown }
              | undefined;
            if (
              !binding ||
              typeof binding.actorId !== "string" ||
              typeof binding.parentSessionId !== "string" ||
              binding.actorId !== args.data.impersonatedBy ||
              binding.targetUserId !== args.data.userId
            )
              throw new APIError("UNAUTHORIZED");
            const { actorId, parentSessionId } = binding;
            // A peer owns this session's FK; erasing the actor cannot cascade it.
            // Serialize the actual insertion with actor deletion/reset instead.
            const data = { ...args.data };
            Reflect.deleteProperty(data, impersonationSessionBinding);
            return withLockSlot(() =>
              database.$transaction(
                async (client) => {
                  await lockCliCredentials(actorId, client);
                  // Hold the actor row through insertion: role updates either
                  // revoke this committed session or precede this fresh check.
                  await client.$executeRaw`SELECT id FROM "user" WHERE id = ${actorId} FOR SHARE`;
                  const actor = await client.user.findUnique({
                    where: { id: actorId },
                    select: { role: true, emailVerified: true },
                  });
                  if (!actor?.emailVerified || !isAdminRole(actor.role))
                    throw new APIError("UNAUTHORIZED");
                  if (!(await ownerActiveInTransaction(client, actorId)))
                    throw new APIError("UNAUTHORIZED");
                  const parent = await client.session.findFirst({
                    where: {
                      id: parentSessionId,
                      userId: actorId,
                      impersonatedBy: null,
                      expiresAt: { gt: new Date() },
                    },
                    select: { id: true },
                  });
                  if (!parent) throw new APIError("UNAUTHORIZED");
                  return make(client).create<T, R>({ ...args, data });
                },
                { isolationLevel: "ReadCommitted", timeout: 20_000 },
              ),
            );
          }
          if (
            args.model.toLowerCase() === "user" &&
            getAllowedUserCreationMode() === "admin-invite"
          ) {
            if (tx) throw new Error("Admin invite cannot nest inside a reset transaction");
            const creatingAdmin = isAdminRole(
              typeof args.data.role === "string" ? args.data.role : null,
            );
            return withLockSlot(() =>
              database.$transaction(
                async (client) => {
                  await authorizeAdminInvite(client);
                  const result = await make(client).create<T, R>(args);
                  if (creatingAdmin) {
                    await client.verification.deleteMany({
                      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
                    });
                    await client.verification.deleteMany({
                      where: { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
                    });
                  }
                  return result;
                },
                { isolationLevel: "ReadCommitted", timeout: 20_000 },
              ),
            );
          }
          if (
            args.model.toLowerCase() === "user" &&
            isAdminRole(typeof args.data.role === "string" ? args.data.role : null)
          ) {
            if (tx) throw new Error("Admin user creation cannot nest inside a reset transaction");
            // Serialize Better-Auth admin creation (e.g. SMTP ADMIN_EMAILS
            // signup) with first-admin bootstrap issuance/claims so a racing
            // `[bootstrap]` or `SETUP_KEY` claim always sees either the
            // committed admin row (and deleted tokens) or finishes first.
            return withLockSlot(() =>
              database.$transaction(
                async (client) => {
                  await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${BOOTSTRAP_LOCK_KEY}))`;
                  const result = await make(client).create<T, R>(args);
                  await client.verification.deleteMany({
                    where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
                  });
                  await client.verification.deleteMany({
                    where: { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
                  });
                  return result;
                },
                { isolationLevel: "ReadCommitted", timeout: 20_000 },
              ),
            );
          }
          if (args.model.toLowerCase() !== "account" || args.data.providerId === "credential")
            return inner.create<T, R>(args);
          if (tx) throw new Error("IdP linking cannot nest inside a reset transaction");
          const userId = args.data.userId;
          if (typeof userId !== "string") throw new Error("IdP link requires a user id");
          const { result, pending } = await withLockSlot(() =>
            database.$transaction(async (client) => {
              await lockActivation(client, userId);
              // Capture before account insertion or a subsequent verifying user write.
              const pending = await clearPendingInvitePassword(client, userId);
              const result = await make(client).create<T, R>(args);
              await deleteResetLinks(userId, client);
              return { result, pending };
            }),
          );
          // Credential fingerprints now see null. Sweep rows inserted while the
          // clearing transaction was uncommitted, before BA mints the IdP session.
          if (pending) await revokeCredentialsAfterPasswordReset(userId);
          return result;
        },
      };
    };
    return bind(make(database));
  };
}
