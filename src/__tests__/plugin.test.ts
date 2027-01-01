import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEnvironmentTestHarness,
  assertEnvironmentEventOrder,
  assertLeaseLifecycle,
  assertExecutionLifecycle,
} from "@paperclipai/plugin-sdk";
import manifest from "../manifest.js";
import { log, setLogger } from "../log.js";
import plugin, { START_STOPPED_INSTANCE_TIMEOUT_MS } from "../plugin.js";
import {
  assertSsmCliAvailable,
  resolveSsmInstanceByTag,
  runSsmCommand,
} from "../ssm-client.js";

vi.mock("../ssm-client.js", () => ({
  assertSsmCliAvailable: vi.fn().mockResolvedValue(undefined),
  resolveSsmInstanceByTag: vi.fn(),
  runSsmCommand: vi.fn(),
}));

const mockedResolve = vi.mocked(resolveSsmInstanceByTag);
const mockedRun = vi.mocked(runSsmCommand);
const mockedCliCheck = vi.mocked(assertSsmCliAvailable);

const definition = plugin.definition;
const driverKey = manifest.environmentDrivers![0].driverKey;

const ENV_ID = "env-1";
const BASE_CONFIG = {
  region: "us-east-1",
  awsProfile: "bastion",
  tagKey: "PaperclipAgent",
  tagValue: "ai-bastion",
  remoteWorkspacePath: "/home/ubuntu/paperclip",
};

function baseParams(config: Record<string, unknown> = BASE_CONFIG) {
  return {
    driverKey,
    companyId: "company-1",
    environmentId: ENV_ID,
    config,
  };
}

function makeHarness() {
  return createEnvironmentTestHarness({
    manifest,
    environmentDriver: {
      driverKey,
      onValidateConfig: definition.onEnvironmentValidateConfig,
      onProbe: definition.onEnvironmentProbe,
      onAcquireLease: definition.onEnvironmentAcquireLease,
      onResumeLease: definition.onEnvironmentResumeLease,
      onReleaseLease: definition.onEnvironmentReleaseLease,
      onDestroyLease: definition.onEnvironmentDestroyLease,
      onRealizeWorkspace: definition.onEnvironmentRealizeWorkspace,
      onExecute: definition.onEnvironmentExecute,
    },
  });
}

function givenHealthyInstance() {
  mockedResolve.mockResolvedValue({
    instanceId: "i-deadbeef",
    pingStatus: "Online",
    computerName: "ip-10-0-0-1",
    platformType: "Linux",
  });
  mockedRun.mockResolvedValue({
    stdout: "/home/ubuntu/paperclip\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
  });
}

beforeEach(() => {
  mockedResolve.mockReset();
  mockedRun.mockReset();
  mockedCliCheck.mockReset();
  mockedCliCheck.mockResolvedValue(undefined);
});

describe("manifest", () => {
  it("declares a discoverable, executable sandbox provider", () => {
    expect(manifest.capabilities).toContain("environment.drivers.register");
    const driver = manifest.environmentDrivers![0];
    expect(driver.kind).toBe("sandbox_provider");
    expect(driver.supportsReusableLeases).toBe(true);
    expect(driver.configSchema).toBeDefined();
  });
});

describe("setup", () => {
  it("sends the driver's own log lines to the host logger", async () => {
    const info = vi.fn();
    const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await definition.setup({ logger } as unknown as Parameters<typeof definition.setup>[0]);
    try {
      log.info("[ssm-start] hello");
      expect(info).toHaveBeenCalledWith("[ssm-start] hello", undefined);
    } finally {
      setLogger(null);
    }
  });
});

describe("validateConfig", () => {
  it("accepts a valid config and applies defaults", async () => {
    const harness = makeHarness();
    const result = await harness.validateConfig({ driverKey, config: BASE_CONFIG });
    expect(result.ok).toBe(true);
    expect(result.normalizedConfig).toMatchObject({
      region: "us-east-1",
      awsProfile: "bastion",
      largeOutputTimeoutThresholdMs: 300_000,
      reuseLease: true,
      outputS3Bucket: null,
    });
  });

  it("tolerates host-injected probe keys", async () => {
    const harness = makeHarness();
    const result = await harness.validateConfig({
      driverKey,
      config: { ...BASE_CONFIG, reuseLease: false, archiveOnRelease: true, driver: "sandbox" },
    });
    expect(result.ok).toBe(true);
    expect(result.normalizedConfig).toMatchObject({ reuseLease: false, archiveOnRelease: true });
  });

  it("rejects a config missing required fields", async () => {
    const harness = makeHarness();
    const result = await harness.validateConfig({
      driverKey,
      config: { region: "us-east-1" },
    });
    expect(result.ok).toBe(false);
    expect(result.errors?.join(" ")).toMatch(/tagKey/);
  });

  it("normalizes empty awsProfile to null", async () => {
    const harness = makeHarness();
    const result = await harness.validateConfig({
      driverKey,
      config: { ...BASE_CONFIG, awsProfile: "  " },
    });
    expect(result.ok).toBe(true);
    expect(result.normalizedConfig).toMatchObject({ awsProfile: null });
  });

  it("strips an s3:// scheme and trailing slashes from outputS3Bucket", async () => {
    // SSM stores OutputS3BucketName unvalidated and the S3 SDK only rejects the
    // URL form on the later read, so an unnormalized value yields commands that
    // succeed with no output at all instead of a visible failure.
    const harness = makeHarness();
    for (const input of ["s3://my-output-bucket", "S3://my-output-bucket/", "my-output-bucket"]) {
      const result = await harness.validateConfig({
        driverKey,
        config: { ...BASE_CONFIG, outputS3Bucket: input },
      });
      expect(result.ok).toBe(true);
      expect(result.normalizedConfig).toMatchObject({ outputS3Bucket: "my-output-bucket" });
    }
  });

  it("rejects an outputS3Bucket that is a path or key prefix rather than a bucket name", async () => {
    const harness = makeHarness();
    for (const input of ["s3://my-output-bucket/some/prefix", "my-output-bucket/prefix", "MyBucket"]) {
      const result = await harness.validateConfig({
        driverKey,
        config: { ...BASE_CONFIG, outputS3Bucket: input },
      });
      expect(result.ok).toBe(false);
      expect(result.errors?.join(" ")).toMatch(/outputS3Bucket/);
    }
  });

  it("still treats a blank outputS3Bucket as unset", async () => {
    const harness = makeHarness();
    const result = await harness.validateConfig({
      driverKey,
      config: { ...BASE_CONFIG, outputS3Bucket: "   " },
    });
    expect(result.ok).toBe(true);
    expect(result.normalizedConfig).toMatchObject({ outputS3Bucket: null });
  });
});

describe("starting a stopped instance", () => {
  it("asks the resolver to start a stopped instance by default", async () => {
    givenHealthyInstance();
    await makeHarness().acquireLease({ ...baseParams(), runId: "run-1" });
    expect(mockedResolve).toHaveBeenCalledWith(
      expect.objectContaining({ startStopped: { timeoutMs: START_STOPPED_INSTANCE_TIMEOUT_MS } }),
    );
    expect(START_STOPPED_INSTANCE_TIMEOUT_MS).toBeLessThan(manifest.environmentDrivers![0].defaultAcquireTimeoutMs!);
  });

  it("leaves a stopped instance alone with startStoppedInstance false", async () => {
    givenHealthyInstance();
    await makeHarness().acquireLease({ ...baseParams({ ...BASE_CONFIG, startStoppedInstance: false }), runId: "run-1" });
    expect(mockedResolve).toHaveBeenCalledWith(expect.objectContaining({ startStopped: null }));
  });
});

describe("probe", () => {
  it("verifies CLI, instance, and workspace end-to-end", async () => {
    givenHealthyInstance();
    const harness = makeHarness();

    const result = await harness.probe(baseParams());

    expect(result.ok).toBe(true);
    expect(result.summary).toContain("i-deadbeef");
    expect(result.metadata).toMatchObject({
      instanceId: "i-deadbeef",
      remoteCwd: "/home/ubuntu/paperclip",
      platformType: "Linux",
    });
    expect(mockedCliCheck).toHaveBeenCalled();
    expect(mockedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        awsProfile: "bastion",
        instanceId: "i-deadbeef",
        command: expect.stringContaining("mkdir -p /home/ubuntu/paperclip"),
      }),
    );
  });

  it("reports failure when the instance cannot be resolved", async () => {
    mockedResolve.mockRejectedValue(new Error("No online SSM-managed instance matches tag"));
    const harness = makeHarness();

    const result = await harness.probe(baseParams());

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("No online SSM-managed instance");
    expect(result.diagnostics?.[0]?.severity).toBe("error");
  });

  it("reports failure when workspace verification fails", async () => {
    mockedResolve.mockResolvedValue({
      instanceId: "i-deadbeef",
      pingStatus: "Online",
      computerName: null,
      platformType: "Linux",
    });
    mockedRun.mockResolvedValue({ stdout: "", stderr: "Permission denied", exitCode: 1, timedOut: false });
    const harness = makeHarness();

    const result = await harness.probe(baseParams());

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("Permission denied");
  });
});

describe("lease lifecycle", () => {
  it("acquires a lease with instance metadata including awsProfile", async () => {
    givenHealthyInstance();
    const harness = makeHarness();

    const lease = await harness.acquireLease({ ...baseParams(), runId: "run-1" });

    expect(lease.providerLeaseId).toBe("ssm://us-east-1/i-deadbeef/home/ubuntu/paperclip");
    expect(lease.metadata).toMatchObject({
      region: "us-east-1",
      awsProfile: "bastion",
      instanceId: "i-deadbeef",
      remoteCwd: "/home/ubuntu/paperclip",
    });
  });

  it("resumes a lease on the same instance", async () => {
    givenHealthyInstance();
    const harness = makeHarness();

    const lease = await harness.resumeLease({
      ...baseParams(),
      providerLeaseId: "ssm://us-east-1/i-deadbeef/home/ubuntu/paperclip",
      leaseMetadata: { instanceId: "i-deadbeef", remoteCwd: "/home/ubuntu/paperclip" },
    });

    expect(lease.providerLeaseId).toBe("ssm://us-east-1/i-deadbeef/home/ubuntu/paperclip");
    expect(lease.metadata).toMatchObject({ instanceId: "i-deadbeef" });
  });

  it("refuses to resume when the tag resolves to a different instance", async () => {
    givenHealthyInstance();
    const harness = makeHarness();

    await expect(
      harness.resumeLease({
        ...baseParams(),
        providerLeaseId: "ssm://us-east-1/i-other/home/ubuntu/paperclip",
        leaseMetadata: { instanceId: "i-other" },
      }),
    ).rejects.toThrow(/cannot be resumed/);
  });

  it("never touches the instance on release or destroy", async () => {
    const harness = makeHarness();

    await harness.releaseLease({
      ...baseParams(),
      providerLeaseId: "ssm://us-east-1/i-deadbeef/home/ubuntu/paperclip",
      leaseMetadata: { instanceId: "i-deadbeef" },
    });
    await harness.destroyLease({
      ...baseParams(),
      providerLeaseId: "ssm://us-east-1/i-deadbeef/home/ubuntu/paperclip",
      leaseMetadata: { instanceId: "i-deadbeef" },
    });

    expect(mockedResolve).not.toHaveBeenCalled();
    expect(mockedRun).not.toHaveBeenCalled();
  });
});

describe("realizeWorkspace", () => {
  it("prefers the lease's remoteCwd", async () => {
    const harness = makeHarness();
    const result = await harness.realizeWorkspace({
      ...baseParams(),
      lease: {
        providerLeaseId: "ssm://us-east-1/i-deadbeef/home/ubuntu/paperclip",
        metadata: { remoteCwd: "/home/ubuntu/paperclip/ws-42" },
      },
      workspace: { remotePath: "/somewhere/else" },
    });
    expect(result.cwd).toBe("/home/ubuntu/paperclip/ws-42");
  });

  it("falls back to workspace remotePath, then config path", async () => {
    const harness = makeHarness();
    const withRemote = await harness.realizeWorkspace({
      ...baseParams(),
      lease: { providerLeaseId: "x", metadata: {} },
      workspace: { remotePath: "/remote/ws" },
    });
    expect(withRemote.cwd).toBe("/remote/ws");

    const bare = await harness.realizeWorkspace({
      ...baseParams(),
      lease: { providerLeaseId: "x", metadata: {} },
      workspace: {},
    });
    expect(bare.cwd).toBe("/home/ubuntu/paperclip");
  });
});

describe("execute", () => {
  const LEASE = {
    providerLeaseId: "ssm://us-east-1/i-deadbeef/home/ubuntu/paperclip",
    metadata: {
      region: "us-east-1",
      awsProfile: "bastion",
      instanceId: "i-deadbeef",
      remoteCwd: "/home/ubuntu/paperclip",
    },
  };

  it("assembles cwd + env prefix + quoted args like the core driver", async () => {
    mockedRun.mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0, timedOut: false });
    const harness = makeHarness();

    const result = await harness.execute({
      ...baseParams(),
      lease: LEASE,
      command: "git",
      args: ["commit", "-m", "it's done"],
      env: { FOO: "bar baz" },
      timeoutMs: 30_000,
    });

    expect(result.exitCode).toBe(0);
    expect(mockedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        region: "us-east-1",
        awsProfile: "bastion",
        instanceId: "i-deadbeef",
        command:
          `cd '/home/ubuntu/paperclip' && export FOO='bar baz';git 'commit' '-m' 'it'"'"'s done'`,
        largeOutput: false,
        timeoutMs: 30_000,
      }),
    );
  });

  it("unwraps bash -c bodies instead of double-quoting them", async () => {
    mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
    const harness = makeHarness();

    await harness.execute({
      ...baseParams(),
      lease: LEASE,
      command: "bash",
      args: ["-c", "echo hello | wc -l"],
    });

    expect(mockedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        command: `cd '/home/ubuntu/paperclip' && echo hello | wc -l`,
      }),
    );
  });

  it("passes arguments after a -c body to the shell as $0 and positional parameters", async () => {
    // Paperclip's execution-target Git probe: sh -c <probe> paperclip-git-context managed.
    // Joining the trailing arguments onto the body ran `paperclip-git-context` as a
    // command on the instance, which exited 127 and failed every run's setup.
    mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
    const harness = makeHarness();

    await harness.execute({
      ...baseParams(),
      lease: LEASE,
      command: "sh",
      args: ["-c", `[ "$1" = host ] && echo 'it'`, "paperclip-git-context", "managed"],
    });

    expect(mockedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        command:
          `cd '/home/ubuntu/paperclip' && sh '-c' '[ "$1" = host ] && echo '"'"'it'"'"'' 'paperclip-git-context' 'managed'`,
      }),
    );
  });

  it("uses S3 large-output capture above the timeout threshold when a bucket is set", async () => {
    mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
    const harness = makeHarness();
    const config = { ...BASE_CONFIG, outputS3Bucket: "my-output-bucket" };

    await harness.execute({
      ...baseParams(config),
      lease: LEASE,
      command: "claude",
      args: ["-p", "do things"],
      timeoutMs: 600_000,
    });

    expect(mockedRun).toHaveBeenCalledWith(
      expect.objectContaining({ largeOutput: true, outputS3Bucket: "my-output-bucket" }),
    );
  });

  it("keeps bridge control messages off the S3 path regardless of the run timeout", async () => {
    // Control traffic inherits the agent run timeout (hours), so the plain
    // threshold test would route every queue poll through S3 — ~4 SendCommands
    // instead of 1, at the bridge's poll cadence, for the whole run. That is
    // what exhausted the account's Run Command quota and made unrelated SSM
    // calls fail with "Rate exceeded".
    mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
    const harness = makeHarness();

    await harness.execute({
      ...baseParams({ ...BASE_CONFIG, outputS3Bucket: "my-output-bucket" }),
      lease: LEASE,
      command: "sh",
      args: ["-c", "ls /queue/requests"],
      env: { PAPERCLIP_SANDBOX_EXEC_CHANNEL: "bridge" },
      timeoutMs: 4 * 60 * 60 * 1000,
    });

    expect(mockedRun).toHaveBeenCalledWith(
      expect.objectContaining({ largeOutput: false, outputS3Bucket: undefined, overflowS3Bucket: undefined }),
    );
    // And its deadline is bounded rather than multi-hour.
    expect(mockedRun.mock.calls[0][0].timeoutMs).toBe(60_000);
  });

  it("lets ordinary short commands fetch output past SSM's inline cap from the bucket", async () => {
    // Paperclip reads runner state as `base64 < file` under a 10s timeout: below the
    // large-output threshold, yet far over 24KB.
    mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
    const harness = makeHarness();
    await harness.execute({
      ...baseParams({ ...BASE_CONFIG, outputS3Bucket: "my-output-bucket" }),
      lease: LEASE,
      command: "sh",
      args: ["-c", "test -f state.json && base64 < state.json"],
      timeoutMs: 10_000,
    });
    expect(mockedRun).toHaveBeenCalledWith(
      expect.objectContaining({ largeOutput: false, overflowS3Bucket: "my-output-bucket" }),
    );
  });

  describe("bridge idle backoff", () => {
    // Each test gets its own lease: the backoff state is per lease and lives
    // for the worker's lifetime, like the real plugin's.
    let leaseSeq = 0;
    function freshLease() {
      leaseSeq += 1;
      return { ...LEASE, providerLeaseId: `ssm://us-east-1/i-deadbeef/backoff-${leaseSeq}` };
    }
    const BRIDGE_ENV = { PAPERCLIP_SANDBOX_EXEC_CHANNEL: "bridge" };

    async function runPoll(harness: ReturnType<typeof makeHarness>, lease: typeof LEASE, env?: Record<string, string>) {
      await harness.execute({ ...baseParams(), lease, command: "sh", args: ["-c", "ls /queue"], env });
    }

    it("slows an idle bridge's polls and resets when one returns output", async () => {
      vi.useFakeTimers();
      try {
        mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
        const harness = makeHarness();
        const lease = freshLease();

        // First poll: nothing recorded yet, so it runs at once.
        await runPoll(harness, lease, BRIDGE_ENV);
        expect(mockedRun).toHaveBeenCalledTimes(1);

        // Second poll waits 100ms after one idle result.
        const second = runPoll(harness, lease, BRIDGE_ENV);
        await vi.advanceTimersByTimeAsync(99);
        expect(mockedRun).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await second;
        expect(mockedRun).toHaveBeenCalledTimes(2);

        // A poll that lists a request resets the delay for the next command.
        mockedRun.mockResolvedValueOnce({ stdout: "req.json\n", stderr: "", exitCode: 0, timedOut: false });
        const third = runPoll(harness, lease, BRIDGE_ENV);
        await vi.advanceTimersByTimeAsync(200);
        await third;
        expect(mockedRun).toHaveBeenCalledTimes(3);
        await runPoll(harness, lease, BRIDGE_ENV);
        expect(mockedRun).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never delays a command outside the bridge channel", async () => {
      vi.useFakeTimers();
      try {
        mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
        const harness = makeHarness();
        const lease = freshLease();
        for (let i = 0; i < 5; i++) {
          const poll = runPoll(harness, lease, BRIDGE_ENV);
          await vi.advanceTimersByTimeAsync(2_000);
          await poll;
        }
        const callsBefore = mockedRun.mock.calls.length;

        // An agent command on the same lease runs at once.
        await runPoll(harness, lease, { SOME_OTHER_VAR: "x" });
        expect(mockedRun).toHaveBeenCalledTimes(callsBefore + 1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("still uses S3 large-output for ordinary long-running agent commands", async () => {
    // The exemption is scoped to the bridge channel: a real agent command with
    // the same long timeout must keep the S3 path, or its output is truncated
    // at SSM's 24KB inline limit.
    mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
    const harness = makeHarness();

    await harness.execute({
      ...baseParams({ ...BASE_CONFIG, outputS3Bucket: "my-output-bucket" }),
      lease: LEASE,
      command: "claude",
      args: ["-p", "do things"],
      env: { SOME_OTHER_VAR: "x" },
      timeoutMs: 4 * 60 * 60 * 1000,
    });

    expect(mockedRun).toHaveBeenCalledWith(
      expect.objectContaining({ largeOutput: true, outputS3Bucket: "my-output-bucket" }),
    );
    expect(mockedRun.mock.calls[0][0].timeoutMs).toBe(4 * 60 * 60 * 1000);
  });

  it("skips large-output below the threshold or without a bucket", async () => {
    mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
    const harness = makeHarness();

    await harness.execute({
      ...baseParams({ ...BASE_CONFIG, outputS3Bucket: "my-output-bucket" }),
      lease: LEASE,
      command: "whoami",
      timeoutMs: 30_000,
    });
    await harness.execute({
      ...baseParams(),
      lease: LEASE,
      command: "whoami",
      timeoutMs: 600_000,
    });

    for (const call of mockedRun.mock.calls) {
      expect(call[0]).toMatchObject({ largeOutput: false });
    }
  });

  it("maps a timed-out run to exitCode null", async () => {
    mockedRun.mockResolvedValue({ stdout: "", stderr: "", exitCode: null, timedOut: true });
    const harness = makeHarness();

    const result = await harness.execute({
      ...baseParams(),
      lease: LEASE,
      command: "sleep",
      args: ["999"],
    });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  it("fails fast when lease metadata is missing the instance", async () => {
    const harness = makeHarness();
    await expect(
      harness.execute({
        ...baseParams(),
        lease: { providerLeaseId: "x", metadata: {} },
        command: "whoami",
      }),
    ).rejects.toThrow(/missing instanceId/);
  });
});

describe("full lifecycle ordering", () => {
  it("acquire → realize → execute → release round-trips through the harness", async () => {
    givenHealthyInstance();
    const harness = makeHarness();

    const lease = await harness.acquireLease({ ...baseParams(), runId: "run-1" });
    await harness.realizeWorkspace({ ...baseParams(), lease, workspace: {} });
    await harness.execute({ ...baseParams(), lease, command: "whoami" });
    await harness.releaseLease({
      ...baseParams(),
      providerLeaseId: lease.providerLeaseId,
      leaseMetadata: lease.metadata,
    });

    assertEnvironmentEventOrder(harness.environmentEvents, [
      "acquireLease",
      "realizeWorkspace",
      "execute",
      "releaseLease",
    ]);
    assertLeaseLifecycle(harness.environmentEvents, ENV_ID);
    assertExecutionLifecycle(harness.environmentEvents, ENV_ID);
  });
});

describe("native file sync", () => {
  const BUCKET_CONFIG = { ...BASE_CONFIG, outputS3Bucket: "out-bucket" };
  const lease = {
    providerLeaseId: "ssm://us-east-1/i-deadbeef/home/ubuntu/paperclip",
    metadata: { instanceId: "i-deadbeef", remoteCwd: "/home/ubuntu/paperclip" },
    expiresAt: null,
  };

  it("advertises both sync hooks, so Paperclip can stage its provider pack", () => {
    expect(typeof definition.onEnvironmentSyncIn).toBe("function");
    expect(typeof definition.onEnvironmentSyncOut).toBe("function");
  });

  it("keeps leases without an output bucket on Paperclip's base64 fallback", async () => {
    givenHealthyInstance();
    const harness = makeHarness();
    const without = await harness.acquireLease({ ...baseParams(), runId: "run-1" });
    expect(without.metadata).toMatchObject({ nativeFileSyncUnsupported: true });
    const withBucket = await harness.acquireLease({ ...baseParams(BUCKET_CONFIG), runId: "run-2" });
    expect(withBucket.metadata).toMatchObject({ nativeFileSyncUnsupported: false });
    const resumed = await harness.resumeLease({
      ...baseParams(BUCKET_CONFIG),
      providerLeaseId: lease.providerLeaseId,
      leaseMetadata: { ...lease.metadata, nativeFileSyncUnsupported: true },
    });
    expect(resumed.metadata).toMatchObject({ nativeFileSyncUnsupported: false });
  });

  it("refuses to sync without a bucket or a workspace root", async () => {
    await expect(
      definition.onEnvironmentSyncIn!({ ...baseParams(), lease, operations: [] }),
    ).rejects.toThrow(/requires outputS3Bucket/);
    await expect(
      definition.onEnvironmentSyncOut!({
        ...baseParams(BUCKET_CONFIG),
        lease: { ...lease, metadata: { instanceId: "i-deadbeef" } },
        operations: [],
      }),
    ).rejects.toThrow(/remote dir \(remoteCwd\)/);
  });
});
