import { execFile, spawn } from "node:child_process";
import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({
  missingStat: false,
  deniedStat: false,
  machine: undefined as string | undefined,
  status: undefined as string | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (String(args[0]) === "/etc/machine-id" && faults.machine !== undefined) {
        if (faults.machine === "ENOENT" || faults.machine === "EACCES")
          throw Object.assign(new Error("machine unavailable"), { code: faults.machine });
        return faults.machine;
      }
      if (String(args[0]) === "/proc/self/status" && faults.status !== undefined)
        return faults.status;
      if (
        String(args[0]) === `/proc/${process.pid}/stat` &&
        (faults.missingStat || faults.deniedStat)
      ) {
        throw Object.assign(new Error("identity unavailable"), {
          code: faults.missingStat ? "ENOENT" : "EACCES",
        });
      }
      return actual.readFile(...args);
    },
  };
});

import {
  createWindowsIdentityClient,
  deriveWindowsBootId,
  ownerIsDead,
  parseWindowsIdentityOutput,
  processIdentity,
  RunnerLock,
  resolveWindowsPowerShellCandidates,
  runIdentityCommand,
  windowsIdentityEnv,
} from "./runner-lock";
import { openRunnerSpend, spendingAuthorityId } from "./runner-spend";

const roots: string[] = [];
afterEach(async () => {
  faults.missingStat = false;
  faults.deniedStat = false;
  faults.machine = undefined;
  faults.status = undefined;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
describe.skipIf(process.platform !== "linux")("native Linux identity failure boundaries", () => {
  it("procfs ENOENT does not prove a live process dead: actual signal-zero check fences acquisition", async () => {
    const root = await mkdtemp(join(tmpdir(), "cp-runrecover-identity-"));
    roots.push(root);
    const lock = await RunnerLock.acquire(join(root, "owner.lock"));
    faults.missingStat = true;
    // A procfs visibility/mount fault can report ENOENT while the PID still exists.
    await expect(processIdentity(process.pid)).rejects.toThrow();
    await expect(RunnerLock.acquire(join(root, "owner.lock"))).rejects.toThrow("STORAGE");
    expect((await readdir(root)).filter((name) => name.endsWith(".next"))).toEqual([]);
    faults.missingStat = false;
    await lock.check();
    await lock.release();
  });
  it("permission failure never becomes death evidence", async () => {
    faults.deniedStat = true;
    await expect(processIdentity(process.pid)).rejects.toMatchObject({ code: "EACCES" });
  });
  it("different live PID namespaces and unreadable owner probes fail closed", async () => {
    const current = await processIdentity(process.pid);
    if (!current) throw new Error("identity unavailable");
    await expect(ownerIsDead({ ...current, scope: "pid:[1]" }, current)).rejects.toThrow("STORAGE");
    await expect(
      ownerIsDead(current, current, async () => {
        throw new Error("unreadable");
      }),
    ).rejects.toThrow("unreadable");
  });
  it.each(["", "ENOENT"])(
    "missing machine-id %s uses boot-scoped identity, never cross-boot proof",
    async (machine) => {
      faults.machine = machine;
      const current = await processIdentity(process.pid);
      expect(current?.machine).toBe(`boot:${current?.boot}`);
      if (!current) throw new Error("missing identity");
      await expect(
        ownerIsDead({ ...current, boot: "11111111-2222-3333-4444-555555555555" }, current),
      ).rejects.toThrow("STORAGE");
      expect(await ownerIsDead(current, current)).toBe(false);
    },
  );
  it.each(["0".repeat(32), "f".repeat(32), "malformed", "EACCES"])(
    "bad/unreadable machine-id %s refuses",
    async (machine) => {
      faults.machine = machine;
      await expect(processIdentity(process.pid)).rejects.toThrow();
    },
  );
  it.each([`NSpid:\t999999 ${process.pid}\n`, "Name:\tnode\n", "NSpid:\t999999\n"])(
    "procfs view %s cannot reach numeric identity",
    async (status) => {
      faults.status = status;
      await expect(processIdentity(process.pid)).rejects.toThrow("STORAGE");
    },
  );
  it.each(["linux", "darwin", "win32"] as const)(
    "%s machine/boot sentinels never prove death",
    async (platform) => {
      const linux = await processIdentity(process.pid);
      if (!linux) throw new Error("missing identity");
      const base = {
        ...linux,
        platform,
        birth: platform === "darwin" ? "Sat Nov 28 00:00:00 2026" : linux.birth,
        scope: platform === "linux" ? linux.scope : "system",
        machine:
          platform === "linux"
            ? "123456789abcdef0123456789abcdef0"
            : "12345678-1234-1234-1234-123456789abc",
      };
      for (const sentinel of ["0", "f"]) {
        const id =
          platform === "linux"
            ? sentinel.repeat(32)
            : `${sentinel.repeat(8)}-${sentinel.repeat(4)}-${sentinel.repeat(4)}-${sentinel.repeat(4)}-${sentinel.repeat(12)}`;
        await expect(
          ownerIsDead(
            { ...base, machine: id },
            { ...base, machine: id, boot: "11111111-2222-3333-4444-555555555555" },
          ),
        ).rejects.toThrow("STORAGE");
        const boot = `${sentinel.repeat(8)}-${sentinel.repeat(4)}-${sentinel.repeat(4)}-${sentinel.repeat(4)}-${sentinel.repeat(12)}`;
        await expect(ownerIsDead({ ...base, boot }, base)).rejects.toThrow("STORAGE");
      }
    },
  );
  it("Darwin equal coarse birth always remains locked; a different birth proves predecessor dead", async () => {
    const base = {
      platform: "darwin" as const,
      pid: 123,
      birth: "Sat Nov 28 00:00:00 2026",
      boot: "11111111-2222-3333-4444-555555555555",
      machine: "12345678-1234-1234-1234-123456789abc",
      scope: "system",
    };
    expect(await ownerIsDead(base, base, async () => ({ ...base }))).toBe(false);
    expect(
      await ownerIsDead(base, base, async () => ({ ...base, birth: "Sat Nov 28 00:00:01 2026" })),
    ).toBe(true);
  });
  it("a SIGKILL after durable violation intent preserves the block even before the ledger rewrite", async () => {
    const root = await mkdtemp(join(tmpdir(), "cp-runrecover-block-intent-"));
    roots.push(root);
    const options = {
      authorityId: spendingAuthorityId("synthetic-intent-proof"),
      file: join(root, "spend.json"),
    };
    const spend = await openRunnerSpend(options);
    await spend.reserve({
      matchId: "match-1",
      requestId: "request-1",
      micros: 100,
      matchLimitMicros: 100,
      dayLimitMicros: 100,
    });
    await spend.settle({ requestId: "request-1", micros: 40 });
    await spend.close();
    const script = `import {RunnerLock} from ${JSON.stringify(new URL("./runner-lock.ts", import.meta.url).href)}; const lock = await RunnerLock.acquire(${JSON.stringify(`${options.file}.lock`)}); await lock.fence(); process.kill(process.pid, "SIGKILL");`;
    await expect(
      promisify(execFile)(
        process.execPath,
        [
          "--import",
          createRequire(import.meta.url).resolve("tsx/esm"),
          "--input-type=module",
          "-e",
          script,
        ],
        { timeout: 10_000, env: { HOME: root, LC_ALL: "C" } },
      ),
    ).rejects.toMatchObject({ signal: "SIGKILL" });
    expect(JSON.parse(await readFile(options.file, "utf8")).blocked).toBe(false);
    await expect(openRunnerSpend(options)).rejects.toMatchObject({ code: "SETTLEMENT" });
    const recovery = await openRunnerSpend({ ...options, recovery: true });
    expect(recovery.recoverySnapshot()).toMatchObject({
      blocked: true,
      records: [{ micros: 40, reservedMicros: 100, settled: true }],
    });
    await expect(recovery.resolveUncertain()).rejects.toMatchObject({ code: "SETTLEMENT" });
    await recovery.close();
  });
  it("candidate GC preserves live empty initialization and published successor while collecting prior-boot empty residue", async () => {
    const root = await mkdtemp(join(tmpdir(), "cp-runrecover-candidate-"));
    roots.push(root);
    const path = join(root, "owner.lock");
    let initialized = () => {};
    let resume = () => {};
    const entered = new Promise<void>((resolve) => {
      initialized = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const first = RunnerLock.acquire(path, {
      opened: async () => {
        initialized();
        await gate;
      },
    });
    const outcome = first.then(
      () => "ACQUIRED",
      (error: unknown) => String(error),
    );
    try {
      await entered;
      const [candidate] = (await readdir(root)).filter((name) => name.startsWith("cp-candidate-"));
      if (!candidate) throw new Error("candidate missing");
      expect(Buffer.byteLength(candidate)).toBeLessThanOrEqual(255);
      expect((await lstat(join(root, candidate))).size).toBe(0);
      const current = await processIdentity(process.pid);
      if (!current) throw new Error("identity unavailable");
      const old = candidate.replace(
        current.boot.replaceAll("-", ""),
        "11111111222233334444555555555555",
      );
      await writeFile(join(root, old), "", { mode: 0o600 });
      const winner = await RunnerLock.acquire(path);
      // No partial metadata is needed to prove stable-machine/different-boot death.
      if (current.machine.startsWith("boot:")) expect((await lstat(join(root, old))).size).toBe(0);
      else await expect(lstat(join(root, old))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await lstat(join(root, candidate))).size).toBe(0);
      resume();
      expect(await outcome).toContain("LOCKED");
      await winner.check();
      await winner.release();
      expect((await readdir(root)).filter((name) => name.startsWith("cp-candidate-"))).toEqual(
        current.machine.startsWith("boot:") ? [old] : [],
      );
    } finally {
      resume();
      await outcome;
    }
  });
  it("synchronous cancellation guard runs before publishing release and cannot free authority when it throws", async () => {
    const root = await mkdtemp(join(tmpdir(), "cp-runrecover-release-"));
    roots.push(root);
    const lock = await RunnerLock.acquire(join(root, "owner.lock"));
    expect(() =>
      lock.releaseSync(() => {
        throw new Error("retry cancellation");
      }),
    ).toThrow("retry cancellation");
    await expect(RunnerLock.acquire(join(root, "owner.lock"))).rejects.toThrow("LOCKED");
    await lock.check();
    await lock.release();
    const successor = await RunnerLock.acquire(join(root, "owner.lock"));
    await successor.check();
    await successor.release();
  });
});

describe("Windows identity contract (cross-platform)", () => {
  const machine = "cea5f957-3d47-4859-bc4a-1f0c5195ded3";

  it("strips credentials and preloads from Windows helper env while keeping system paths", () => {
    const env = windowsIdentityEnv(
      {
        SystemRoot: "C:\\Windows",
        OPENROUTER_API_KEY: "sk-or-v1-secret",
        OPENAI_API_KEY: "sk-secret",
        NODE_OPTIONS: "--import=evil.mjs",
        USERPROFILE: "C:\\Users\\alice",
        PATH: "C:\\Users\\alice\\bin;C:\\Windows\\System32",
      },
      "C:\\Temp\\probe",
    );
    expect(env).toEqual({
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      WINDIR: "C:\\Windows",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      PSModulePath: "",
      POWERSHELL_TELEMETRY_OPTOUT: "1",
      POWERSHELL_UPDATECHECK: "Off",
      DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      TEMP: "C:\\Temp\\probe",
      TMP: "C:\\Temp\\probe",
      PATH: "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
    });
    expect("OPENROUTER_API_KEY" in env).toBe(false);
    expect("NODE_OPTIONS" in env).toBe(false);
    expect("USERPROFILE" in env).toBe(false);

    // Canonical C:\Windows wins over an environment-supplied SystemRoot when present.
    expect(
      resolveWindowsPowerShellCandidates(
        { SystemRoot: "D:\\Windows", PATH: "C:\\evil" },
        (candidate) =>
          candidate === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" ||
          candidate === "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" ||
          candidate === "D:\\Program Files\\PowerShell\\7\\pwsh.exe",
      ),
    ).toEqual(["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]);

    // Non-C: Windows installs work only when C:\Windows PowerShell is absent and
    // SystemRoot matches <Drive>:\Windows with verified executables.
    expect(
      resolveWindowsPowerShellCandidates(
        { SystemRoot: "D:\\Windows", PATH: "C:\\evil" },
        (candidate) =>
          candidate === "D:\\Program Files\\PowerShell\\7\\pwsh.exe" ||
          candidate === "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ),
    ).toEqual([
      "D:\\Program Files\\PowerShell\\7\\pwsh.exe",
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ]);

    // Arbitrary or traversal SystemRoot paths and unverified candidates fail closed ([]).
    expect(
      resolveWindowsPowerShellCandidates(
        { SystemRoot: "C:\\Users\\alice\\fake-windows" },
        (candidate) => candidate.startsWith("C:\\Users\\alice\\fake-windows"),
      ),
    ).toEqual([]);
    expect(
      resolveWindowsPowerShellCandidates({ SystemRoot: "C:\\Windows\\..\\evil" }, () => false),
    ).toEqual([]);
  });

  it("derives a deterministic boot UUID from unbiased boot time arithmetic and changes it across reboots", () => {
    const bootA = deriveWindowsBootId(machine, 134390667587640841n, -97359159n);
    const bootSameUnbiased = deriveWindowsBootId(
      machine,
      134390667587640841n + 600_000_000n,
      -97359159n + 600_000_000n,
    );
    const bootAfterReboot = deriveWindowsBootId(machine, 134400000000000000n, 0n);
    expect(bootA).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(bootSameUnbiased).toBe(bootA);
    expect(bootAfterReboot).not.toBe(bootA);
  });

  it("parses valid Windows helper output, null absence, and fails closed on malformed, polluted or sentinel data", async () => {
    expect(parseWindowsIdentityOutput(1234, "null\r\n")).toBeUndefined();
    const parsed = parseWindowsIdentityOutput(
      1234,
      `134404545325242571|134390667587640841|-97359159|${machine.toUpperCase()}\r\n`,
    );
    expect(parsed).toEqual({
      platform: "win32",
      pid: 1234,
      birth: "134404545325242571",
      boot: deriveWindowsBootId(machine, 134390667587640841n, -97359159n),
      machine,
      scope: "system",
    });
    if (!parsed) throw new Error("missing parsed Windows identity");
    expect(await ownerIsDead(parsed, parsed, async () => ({ ...parsed }))).toBe(false);
    expect(
      await ownerIsDead(parsed, parsed, async () => ({ ...parsed, birth: "134404545325242572" })),
    ).toBe(true);
    expect(await ownerIsDead(parsed, parsed, async () => undefined)).toBe(true);

    // Legacy Windows record (older boot GUID format) must NEVER be reclaimed while
    // native PID + creation-time evidence still matches a live process, and must
    // fail closed if probing throws.
    const legacyOwner = { ...parsed, boot: "fb62bbb1-1554-11ed-9e34-8e709fed757d" };
    expect(await ownerIsDead(legacyOwner, parsed, async () => ({ ...parsed }))).toBe(false);
    expect(
      await ownerIsDead(legacyOwner, parsed, async () => ({
        ...parsed,
        birth: "134404545325242572",
      })),
    ).toBe(true);
    expect(await ownerIsDead(legacyOwner, parsed, async () => undefined)).toBe(true);
    await expect(
      ownerIsDead(legacyOwner, parsed, async () => {
        throw new Error("access denied");
      }),
    ).rejects.toThrow("access denied");

    for (const bad of [
      "",
      "garbage",
      `WARNING: extra output\n134404545325242571|134390667587640841|0|${machine}`,
      `0|134390667587640841|0|${machine}`,
      `134404545325242571|0|0|${machine}`,
      `134404545325242571|100|100|${machine}`,
      `134404545325242571|100|200|${machine}`,
      "134404545325242571|134390667587640841|0|00000000-0000-0000-0000-000000000000",
      "134404545325242571|134390667587640841|0|ffffffff-ffff-ffff-ffff-ffffffffffff",
      `134404545325242571|134390667587640841|0|${machine}|extra`,
    ]) {
      expect(() => parseWindowsIdentityOutput(1234, bad)).toThrow("RUNNER_LOCK_STORAGE");
    }
  });

  it("fails closed when the identity helper exits non-zero, times out, or exceeds output bounds", async () => {
    await expect(
      runIdentityCommand(process.execPath, ["-e", "process.exit(2)"], {
        env: process.env as Record<string, string>,
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow("identity helper failed");
    await expect(
      runIdentityCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
        env: process.env as Record<string, string>,
        timeoutMs: 150,
      }),
    ).rejects.toThrow("timed out");
    await expect(
      runIdentityCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(256))"], {
        env: process.env as Record<string, string>,
        timeoutMs: 5_000,
        maxOutputBytes: 64,
      }),
    ).rejects.toThrow("output exceeded bound");
    await expect(
      runIdentityCommand(process.execPath, ["-e", "process.stderr.write('e'.repeat(256))"], {
        env: process.env as Record<string, string>,
        timeoutMs: 5_000,
        maxOutputBytes: 64,
      }),
    ).rejects.toThrow("stderr exceeded bound");
  });

  it("serializes persistent helper queries, correlates request IDs against split output, falls back across candidates, and fails closed on protocol or timeout faults", async () => {
    const mockHelper = `
      const readline = require("node:readline");
      process.stdout.write("READY\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (raw) => {
        const [reqId, pid] = raw.split(" ");
        if (pid === "101") setTimeout(() => process.stdout.write(reqId + " 101 1001|1000|0|${machine}\\n"), 40);
        else if (pid === "102") process.stdout.write(reqId + " 102 1002|1000|0|${machine}\\n");
        else if (pid === "4") process.stdout.write(reqId + " 4 ERR:OpenProcess:5\\n");
        else if (pid === "999") process.stdout.write(reqId + " 999 null\\n");
        else if (pid === "500") process.stdout.write(reqId + " 500 ERR:BootQueryFailed\\n");
        else if (pid === "600") process.stdout.write(reqId + " 600 line1\\n" + reqId + " 600 line2\\n");
        else if (pid === "700") process.stdout.write(reqId + " 700 " + "x".repeat(256) + "\\n");
        else if (pid === "800") { /* hang until timeout */ }
        else if (pid === "901") {
          process.stdout.write(reqId + " 901 null\\n");
          setTimeout(() => process.stdout.write(reqId + " 901 null\\n"), 30);
        } else if (pid === "902") {
          /* silent: delayed duplicate from 901 must never satisfy 902 */
        }
      });
    `;
    const clientOptions = {
      candidates: [join(tmpdir(), "definitely-missing-pwsh-binary-xyz"), process.execPath],
      args: ["-e", mockHelper],
      env: process.env as Record<string, string>,
      idleMs: 1_000,
      maxOutputBytes: 192,
    };
    // Each concern gets a budget matched to its own contract so no assertion can be decided
    // by the other's timer: the desync/overflow faults depend on the helper's spawn-and-write
    // latency, while the timeout fault must reach its timer before that latency does.
    const client = createWindowsIdentityClient({ ...clientOptions, timeoutMs: 5_000 });
    const timeoutClient = createWindowsIdentityClient({ ...clientOptions, timeoutMs: 300 });
    try {
      const [first, second] = await Promise.all([client.query(101), client.query(102)]);
      expect(first).toBe(`1001|1000|0|${machine}`);
      expect(second).toBe(`1002|1000|0|${machine}`);
      expect(await client.query(999)).toBe("null");
      // Per-PID access denial fails closed without tearing down the helper.
      await expect(client.query(4)).rejects.toThrow("ERR:OpenProcess:5");
      expect(await client.query(102)).toBe(`1002|1000|0|${machine}`);
      // Host error tears down the helper and restarts cleanly on the next query.
      await expect(client.query(500)).rejects.toThrow("ERR:BootQueryFailed");
      expect(await client.query(102)).toBe(`1002|1000|0|${machine}`);
      // Split delayed duplicate line from PID 901 must NEVER resolve PID 902 to "null".
      const splitResults = await Promise.allSettled([client.query(901), client.query(902)]);
      expect(splitResults[0]).toEqual({ status: "fulfilled", value: "null" });
      expect(splitResults[1]?.status).toBe("rejected");
      if (splitResults[1]?.status === "rejected") {
        expect(String(splitResults[1].reason)).toMatch(/protocol desync|timed out/);
      }
      // Coalesced multiline desync, output overflow, and timeout all fail closed.
      await expect(client.query(600)).rejects.toThrow("identity helper protocol desync");
      await expect(client.query(700)).rejects.toThrow("output exceeded bound");
      await expect(timeoutClient.query(800)).rejects.toThrow("identity helper timed out");
    } finally {
      timeoutClient.close();
      client.close();
    }
  });
  it("rejects v2/v3 cross-version lock records and candidate names in both directions", async () => {
    const root = await mkdtemp(join(tmpdir(), "cp-lock-compat-"));
    roots.push(root);
    const lockPath = join(root, "owner.lock");
    const lock = await RunnerLock.acquire(lockPath);
    try {
      const published = JSON.parse(await readFile(lockPath, "utf8")) as Record<string, unknown>;
      // Older v2 readers enforce `version: z.literal(2)`, so they fail closed on v3 locks.
      expect(published.version).toBe(3);
    } finally {
      await lock.release();
    }

    // New v3 reader fails closed on an older v2 owner record instead of reclaiming it.
    const current = await processIdentity(process.pid);
    if (!current) throw new Error("missing current identity");
    const v2LockPath = join(root, "v2.lock");
    await writeFile(
      v2LockPath,
      JSON.stringify({
        ...current,
        version: 2,
        token: "11111111-2222-4333-8444-555555555555",
      }),
      { mode: 0o600 },
    );
    await expect(RunnerLock.acquire(v2LockPath)).rejects.toThrow("STORAGE");

    // Verify candidate alias mutual incompatibility:
    // v3 candidate uses `cp-candidate-<hash>-v3-...` which matches v2's prefix check
    // but fails v2's `^(\d{1,10})-...` regex (causing v2 to throw STORAGE instead of unlinking);
    // and a v2 candidate name causes v3's collectCandidates to throw STORAGE without unlinking.
    const candRoot = await mkdtemp(join(tmpdir(), "cp-lock-cand-compat-"));
    roots.push(candRoot);
    const candLockPath = join(candRoot, "owner.lock");
    let v3CandidateName = "";
    const first = await RunnerLock.acquire(candLockPath, {
      opened: async () => {
        const names = (await readdir(candRoot)).filter((n) => n.startsWith("cp-candidate-"));
        v3CandidateName = names[0] ?? "";
      },
    });
    await first.release();
    expect(v3CandidateName).toMatch(/^cp-candidate-[A-Za-z0-9_-]{32}-v3-\d+-/);
    const v2Prefix = v3CandidateName.slice(0, "cp-candidate-".length + 32 + 1);
    const v2Suffix = v3CandidateName.slice(v2Prefix.length);
    expect(/^\d{1,10}-/.test(v2Suffix)).toBe(false);

    const legacyCandidate = `${v2Prefix}${v2Suffix.slice(3)}`;
    await writeFile(join(candRoot, legacyCandidate), "", { mode: 0o600 });
    await expect(RunnerLock.acquire(candLockPath)).rejects.toThrow("STORAGE");
    expect((await lstat(join(candRoot, legacyCandidate))).isFile()).toBe(true);
  }, 90_000);
});

describe.skipIf(process.platform !== "win32")("native Windows identity and RunnerLock", () => {
  it("probes live self, dead child, nonexistent PID, and fails closed on access-denied PID 4", async () => {
    const selfA = await processIdentity(process.pid);
    const selfB = await processIdentity(process.pid);
    expect(selfA).toBeDefined();
    expect(selfA).toEqual(selfB);
    expect(selfA?.platform).toBe("win32");
    expect(selfA?.scope).toBe("system");

    const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const deadPid = child.pid;
    if (!deadPid) throw new Error("missing child pid");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(await processIdentity(deadPid)).toBeUndefined();
    expect(await processIdentity(0x7ffffff0)).toBeUndefined();
    // PID 4 (Windows System) is live: standard users get ERROR_ACCESS_DENIED
    // (must fail closed) while elevated CI runners can read its live identity.
    // Either way it must never be reported dead (`undefined`).
    let systemPidResult: Awaited<ReturnType<typeof processIdentity>> | "rejected" = "rejected";
    try {
      systemPidResult = await processIdentity(4);
    } catch {
      systemPidResult = "rejected";
    }
    if (systemPidResult !== "rejected") {
      expect(systemPidResult).toBeDefined();
      expect(systemPidResult?.pid).toBe(4);
      expect(systemPidResult?.platform).toBe("win32");
      expect(systemPidResult?.machine).toBe(selfA?.machine);
      expect(systemPidResult?.boot).toBe(selfA?.boot);
    }
  }, 90_000);

  it("acquires, fences contention, preserves live locks across boot-ID mismatch, releases, and reclaims a crashed Windows holder", async () => {
    const root = await mkdtemp(join(tmpdir(), "cp-winlock-"));
    roots.push(root);
    const lockPath = join(root, "owner.lock");
    const lock = await RunnerLock.acquire(lockPath);
    await expect(RunnerLock.acquire(lockPath)).rejects.toThrow("LOCKED");
    await lock.check();
    await lock.release();

    // A v3 Windows lock record with a different boot GUID for this still-live
    // process must stay LOCKED (never reclaimed on boot-ID mismatch alone).
    const current = await processIdentity(process.pid);
    if (!current) throw new Error("missing current identity");
    const otherBootLockPath = join(root, "other-boot.lock");
    await writeFile(
      otherBootLockPath,
      JSON.stringify({
        ...current,
        boot: "fb62bbb1-1554-11ed-9e34-8e709fed757d",
        version: 3,
        token: "11111111-2222-4333-8444-555555555555",
      }),
    );
    await expect(RunnerLock.acquire(otherBootLockPath)).rejects.toThrow("LOCKED");

    // Spawn a child that acquires the lock and terminates without releasing.
    const script = `import {RunnerLock} from ${JSON.stringify(new URL("./runner-lock.ts", import.meta.url).href)}; await RunnerLock.acquire(${JSON.stringify(lockPath)}); process.exit(0);`;
    await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href,
        "--input-type=module",
        "-e",
        script,
      ],
      { timeout: 60_000, windowsHide: true },
    );

    const reclaimed = await RunnerLock.acquire(lockPath);
    await reclaimed.check();
    await reclaimed.release();
  }, 90_000);
});
