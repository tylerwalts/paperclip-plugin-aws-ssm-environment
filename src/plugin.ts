import { definePlugin } from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentProbeParams,
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentSyncInParams,
  PluginEnvironmentSyncOutParams,
  PluginEnvironmentSyncResult,
} from "@paperclipai/plugin-sdk";
import { parseSsmDriverConfig, requireSsmDriverConfig, type SsmDriverConfig } from "./config.js";
import { BridgeIdleBackoff } from "./bridge-idle-backoff.js";
import { shellQuoteForSsm } from "./shell.js";
import { performSyncIn, performSyncOut } from "./file-sync.js";
import { createSsmSyncExec } from "./ssm-sync-exec.js";
import {
  assertSsmCliAvailable,
  resolveSsmInstanceByTag,
  runSsmCommand,
} from "./ssm-client.js";
import { setLogger } from "./log.js";

function leaseString(metadata: Record<string, unknown> | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * How long one acquire, resume or probe waits for a stopped instance to boot.
 * Under the manifest's defaultAcquireTimeoutMs, so a fresh acquire gets a clear
 * error rather than an RPC deadline. A resume's deadline is shorter (90s at
 * Paperclip's pinned commit); Paperclip retries it, and the retry finds the
 * instance already starting.
 */
export const START_STOPPED_INSTANCE_TIMEOUT_MS = 240_000;

async function resolveInstanceAndWorkspace(config: SsmDriverConfig): Promise<{
  instanceId: string;
  platformType: string | null;
  remoteCwd: string;
}> {
  await assertSsmCliAvailable();

  const resolved = await resolveSsmInstanceByTag({
    region: config.region,
    awsProfile: config.awsProfile,
    assumeRoleArn: config.assumeRoleArn,
    tagKey: config.tagKey,
    tagValue: config.tagValue,
    startStopped: config.startStoppedInstance ? { timeoutMs: START_STOPPED_INSTANCE_TIMEOUT_MS } : null,
  });

  const remoteWorkspacePath = config.remoteWorkspacePath;
  const result = await runSsmCommand({
    region: config.region,
    awsProfile: config.awsProfile,
    assumeRoleArn: config.assumeRoleArn,
    instanceId: resolved.instanceId,
    command: `mkdir -p ${remoteWorkspacePath} && cd ${remoteWorkspacePath} && pwd`,
    timeoutMs: 15_000,
  });

  if (result.timedOut) {
    throw new Error(`SSM session timed out verifying workspace on ${resolved.instanceId}.`);
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(
      `Could not verify workspace path ${remoteWorkspacePath} on ${resolved.instanceId}${detail ? `: ${detail}` : "."}`,
    );
  }

  return {
    instanceId: resolved.instanceId,
    platformType: resolved.platformType,
    remoteCwd: result.stdout.trim() || remoteWorkspacePath,
  };
}

/**
 * Env var Paperclip sets on sandbox callback bridge control commands, and its
 * value. Mirrors `SANDBOX_EXEC_CHANNEL_ENV` / `SANDBOX_EXEC_CHANNEL_BRIDGE` in
 * the host's adapter-utils; duplicated rather than imported because the plugin
 * builds standalone against the plugin SDK only.
 */
const SANDBOX_EXEC_CHANNEL_ENV = "PAPERCLIP_SANDBOX_EXEC_CHANNEL";
const SANDBOX_EXEC_CHANNEL_BRIDGE = "bridge";

/**
 * Ceiling for a bridge control message. These are queue polls and small
 * file reads/writes that either answer in seconds or are not going to answer;
 * letting them inherit a multi-hour run timeout only means a stuck one holds a
 * slot until the run ends.
 */
const BRIDGE_CONTROL_TIMEOUT_MS = 60_000;

/** Slows an idle bridge's queue polls; see bridge-idle-backoff.ts. */
const bridgeIdleBackoff = new BridgeIdleBackoff();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Lease metadata Paperclip reads to keep a lease on its base64 fallback instead of
 * native file sync. Native sync moves bytes through the output bucket, so an
 * environment without one opts out per lease.
 */
function fileSyncMetadata(config: SsmDriverConfig): Record<string, unknown> {
  return config.outputS3Bucket ? { nativeFileSyncUnsupported: false } : { nativeFileSyncUnsupported: true };
}

/**
 * Bind native file sync to the lease's instance and workspace. The workspace remote dir
 * (`remoteCwd`) is the confinement root for every remote path, so a sync never runs
 * without one.
 */
function resolveSyncTarget(params: PluginEnvironmentSyncInParams | PluginEnvironmentSyncOutParams) {
  const config = requireSsmDriverConfig(params.config);
  const metadata = params.lease.metadata;
  const instanceId = leaseString(metadata, "instanceId");
  if (!instanceId) throw new Error("SSM lease metadata missing instanceId for file sync.");
  const remoteDir = leaseString(metadata, "remoteCwd");
  if (!remoteDir) throw new Error("AWS SSM file sync requires a workspace remote dir (remoteCwd) on the lease.");
  if (!config.outputS3Bucket) {
    throw new Error("AWS SSM file sync requires outputS3Bucket: file bytes move through its ssm-input/ and ssm-sync/ prefixes.");
  }
  const exec = createSsmSyncExec({
    region: leaseString(metadata, "region") ?? config.region,
    awsProfile: leaseString(metadata, "awsProfile") ?? config.awsProfile,
    assumeRoleArn: leaseString(metadata, "assumeRoleArn") ?? config.assumeRoleArn,
    instanceId,
    bucket: config.outputS3Bucket,
  });
  const timeoutMs = params.minimumTimeoutMs ?? FILE_SYNC_TIMEOUT_MS;
  return { exec, remoteDir, timeoutMs };
}

/** Per-exec ceiling for native file sync when Paperclip names none. */
const FILE_SYNC_TIMEOUT_MS = 300_000;

const plugin = definePlugin({
  async setup(ctx) {
    setLogger(ctx.logger);
  },

  async onHealth() {
    return { status: "ok", message: "AWS SSM environment plugin worker is running" };
  },

  async onEnvironmentValidateConfig(params: PluginEnvironmentValidateConfigParams) {
    const parsed = parseSsmDriverConfig(params.config);
    if (!parsed.ok || !parsed.config) {
      return { ok: false, errors: parsed.errors ?? ["Invalid AWS SSM driver config."] };
    }
    return { ok: true, normalizedConfig: parsed.config as unknown as Record<string, unknown> };
  },

  async onEnvironmentProbe(params: PluginEnvironmentProbeParams) {
    const config = requireSsmDriverConfig(params.config);
    try {
      const resolved = await resolveInstanceAndWorkspace(config);
      return {
        ok: true,
        summary: `Connected via SSM to ${resolved.instanceId} (tag ${config.tagKey}=${config.tagValue}) and verified the remote workspace path.`,
        metadata: {
          region: config.region,
          instanceId: resolved.instanceId,
          tagKey: config.tagKey,
          tagValue: config.tagValue,
          remoteWorkspacePath: config.remoteWorkspacePath,
          remoteCwd: resolved.remoteCwd,
          platformType: resolved.platformType,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        summary: `SSM probe failed for tag ${config.tagKey}=${config.tagValue} in ${config.region}: ${message}`,
        diagnostics: [{ severity: "error" as const, message }],
        metadata: {
          region: config.region,
          tagKey: config.tagKey,
          tagValue: config.tagValue,
          remoteWorkspacePath: config.remoteWorkspacePath,
        },
      };
    }
  },

  async onEnvironmentAcquireLease(params: PluginEnvironmentAcquireLeaseParams) {
    const config = requireSsmDriverConfig(params.config);
    const resolved = await resolveInstanceAndWorkspace(config);

    return {
      providerLeaseId: `ssm://${config.region}/${resolved.instanceId}${resolved.remoteCwd}`,
      metadata: {
        region: config.region,
        awsProfile: config.awsProfile,
        assumeRoleArn: config.assumeRoleArn,
        instanceId: resolved.instanceId,
        tagKey: config.tagKey,
        tagValue: config.tagValue,
        remoteWorkspacePath: config.remoteWorkspacePath,
        remoteCwd: resolved.remoteCwd,
        platformType: resolved.platformType,
        ...fileSyncMetadata(config),
      },
    };
  },

  async onEnvironmentResumeLease(params: PluginEnvironmentResumeLeaseParams) {
    const config = requireSsmDriverConfig(params.config);
    const previousInstanceId = leaseString(params.leaseMetadata, "instanceId");
    const resolved = await resolveInstanceAndWorkspace(config);

    if (previousInstanceId && previousInstanceId !== resolved.instanceId) {
      throw new Error(
        `SSM lease cannot be resumed: tag ${config.tagKey}=${config.tagValue} now resolves to ${resolved.instanceId}, but the lease was acquired on ${previousInstanceId}.`,
      );
    }

    return {
      providerLeaseId: params.providerLeaseId,
      metadata: {
        ...(params.leaseMetadata ?? {}),
        region: config.region,
        awsProfile: config.awsProfile,
        assumeRoleArn: config.assumeRoleArn,
        instanceId: resolved.instanceId,
        remoteCwd: resolved.remoteCwd,
        ...fileSyncMetadata(config),
        resumedAt: new Date().toISOString(),
      },
    };
  },

  // The target is a persistent host that Paperclip does not own: releasing or
  // destroying a lease must never touch the instance itself.
  async onEnvironmentReleaseLease(_params: PluginEnvironmentReleaseLeaseParams) {},

  async onEnvironmentDestroyLease(_params: PluginEnvironmentDestroyLeaseParams) {},

  async onEnvironmentRealizeWorkspace(params: PluginEnvironmentRealizeWorkspaceParams) {
    const config = requireSsmDriverConfig(params.config);
    const cwd =
      leaseString(params.lease.metadata, "remoteCwd") ??
      params.workspace.remotePath ??
      config.remoteWorkspacePath;
    return { cwd, metadata: {} };
  },

  async onEnvironmentExecute(params: PluginEnvironmentExecuteParams) {
    const config = requireSsmDriverConfig(params.config);
    const instanceId = leaseString(params.lease.metadata, "instanceId");
    if (!instanceId) {
      throw new Error("SSM lease metadata missing instanceId for command execution.");
    }
    const region = leaseString(params.lease.metadata, "region") ?? config.region;
    const awsProfile = leaseString(params.lease.metadata, "awsProfile") ?? config.awsProfile;
    const assumeRoleArn = leaseString(params.lease.metadata, "assumeRoleArn") ?? config.assumeRoleArn;

    const cwd = params.cwd ?? leaseString(params.lease.metadata, "remoteCwd") ?? "/tmp";
    const envPrefix = params.env
      ? Object.entries(params.env)
          .map(([k, v]) => `export ${k}=${shellQuoteForSsm(v)};`)
          .join(" ")
      : "";
    const cmd = params.command;
    const args = params.args ?? [];
    let scriptBody: string;
    // A bare `sh -c <body>` runs the body directly in SSM's shell. Arguments
    // after the body are the script's $0 and positional parameters, not more
    // script text, so with any present the shell must be invoked for real.
    // Paperclip's execution-target Git probe sends `sh -c <probe> <name> <mode>`.
    if ((cmd === "bash" || cmd === "sh") && args[0] === "-c" && args.length === 2) {
      scriptBody = args[1]!;
    } else {
      const argsStr = args.length
        ? " " + args.map((a) => shellQuoteForSsm(a)).join(" ")
        : "";
      scriptBody = `${cmd}${argsStr}`;
    }
    const fullCommand = `cd ${shellQuoteForSsm(cwd)} && ${envPrefix}${scriptBody}`;

    // Paperclip's sandbox callback bridge marks its own control-plane traffic
    // with this env var. Those messages are the queue poll, the request read,
    // and the response write — small by construction (the bridge caps request
    // and response bodies) and issued continuously for the whole run.
    const isBridgeControlMessage = params.env?.[SANDBOX_EXEC_CHANNEL_ENV] === SANDBOX_EXEC_CHANNEL_BRIDGE;

    // GetCommandInvocation truncates stdout/stderr at 24KB. Long-running
    // commands are the ones that produce large output, so when a bucket is
    // configured, capture output via S3 above the configured timeout threshold.
    //
    // Bridge control messages are exempt on both counts, and it matters far
    // more than it looks. They inherit the *agent run* timeout (hours), so the
    // threshold test below would be true for every one of them, sending each
    // through the S3 path — which costs roughly four SendCommands (chunked
    // stdin upload, decode, exec) instead of one. At the bridge's poll cadence
    // that is ~40 SendCommands/second for as long as a run lives, which
    // exhausts the account's Run Command rate quota and makes every SSM call in
    // the deployment fail with "Rate exceeded" — including the lease
    // acquisition for the next run. Keep control traffic on the cheap single
    // SendCommand path, and bound its timeout so a wedged poll cannot sit on a
    // multi-hour deadline.
    const rawTimeoutMs = params.timeoutMs ?? 60_000;
    const timeoutMs = isBridgeControlMessage
      ? Math.min(rawTimeoutMs, BRIDGE_CONTROL_TIMEOUT_MS)
      : rawTimeoutMs;
    const useLargeOutput =
      !isBridgeControlMessage
      && config.outputS3Bucket !== null
      && timeoutMs > config.largeOutputTimeoutThresholdMs;

    // One counter per lease: every bridge on a lease polls the same host.
    const backoffKey = params.lease.providerLeaseId ?? instanceId;
    if (isBridgeControlMessage) {
      const delayMs = bridgeIdleBackoff.delayMs(backoffKey);
      if (delayMs > 0) await sleep(delayMs);
    }

    const result = await runSsmCommand({
      region,
      awsProfile,
      assumeRoleArn,
      instanceId,
      command: fullCommand,
      stdin: params.stdin,
      largeOutput: useLargeOutput,
      outputS3Bucket: useLargeOutput ? config.outputS3Bucket ?? undefined : undefined,
      stdinS3Bucket: config.outputS3Bucket ?? undefined,
      // Bridge control messages are bounded by design; everything else may print more than
      // SSM returns inline (Paperclip reads runner state files as base64 on stdout).
      overflowS3Bucket: isBridgeControlMessage ? undefined : config.outputS3Bucket ?? undefined,
      timeoutMs,
    });

    const exitCode = result.exitCode ?? (result.timedOut ? null : 1);
    if (isBridgeControlMessage) {
      bridgeIdleBackoff.record(backoffKey, { stdout: result.stdout, exitCode, timedOut: result.timedOut });
    }

    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode,
      signal: null,
      timedOut: result.timedOut,
    };
  },

  // Native file sync. Defining both hooks makes the worker advertise
  // `environmentSyncIn`/`environmentSyncOut`; Paperclip then stages its runner
  // provider pack, workspaces and assets through them (it refuses to stage a
  // provider pack on a remote without them). See file-sync.ts.
  async onEnvironmentSyncIn(params: PluginEnvironmentSyncInParams): Promise<PluginEnvironmentSyncResult> {
    const { exec, remoteDir, timeoutMs } = resolveSyncTarget(params);
    return await performSyncIn({ exec, operations: params.operations, remoteDir, timeoutMs });
  },

  async onEnvironmentSyncOut(params: PluginEnvironmentSyncOutParams): Promise<PluginEnvironmentSyncResult> {
    const { exec, remoteDir, timeoutMs } = resolveSyncTarget(params);
    return await performSyncOut({ exec, operations: params.operations, remoteDir, timeoutMs });
  },
});

export default plugin;
