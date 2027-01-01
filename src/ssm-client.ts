import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import {
  SSMClient,
  DescribeInstanceInformationCommand,
  SendCommandCommand,
  GetCommandInvocationCommand,
  StartSessionCommand,
  TerminateSessionCommand,
  type InstanceInformation,
} from "@aws-sdk/client-ssm";
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { EC2Client, DescribeInstancesCommand, StartInstancesCommand } from "@aws-sdk/client-ec2";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import type { AwsCredentialIdentityProvider } from "@aws-sdk/types";
import { log } from "./log.js";

const execFileP = promisify(execFile);

/** Raised for operator-actionable SSM failures (bad config, unreachable instance, …). */
export class SsmDriverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsmDriverError";
  }
}

// Plugin workers run under a stripped environment (no HOME, no AWS_*). The AWS
// SDK's ini credential provider and the session-manager-plugin/aws CLIs all
// resolve config through HOME, so every subprocess and credential lookup must
// receive an explicit fallback to the daemon user's home directory.
function subprocessEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: process.env.HOME ?? os.homedir(),
  };
}

export interface SsmResolveTagInput {
  region: string;
  awsProfile: string | null;
  assumeRoleArn?: string | null;
  tagKey: string;
  tagValue: string;
  /**
   * When no matching instance is online but exactly one EC2 instance with the
   * tag is registered and offline (stopped, or still booting), start it and
   * wait for SSM to report it online. Null leaves an offline instance an error.
   */
  startStopped?: { timeoutMs: number; pollMs?: number } | null;
}

export interface SsmResolvedInstance {
  instanceId: string;
  pingStatus: string;
  computerName: string | null;
  platformType: string | null;
}

export interface SsmSessionHandle {
  sessionId: string;
  process: ChildProcess;
  region: string;
  instanceId: string;
  terminate(): Promise<void>;
}

/**
 * Shared retry policy for every SSM call this driver makes.
 *
 * `adaptive` adds a client-side rate limiter on top of the usual exponential
 * backoff: once SSM starts answering `ThrottlingException`, the SDK slows
 * itself down instead of re-firing immediately. Without it a caller that
 * retries in a tight loop converts one throttle into a sustained storm — a
 * failing bridge on this driver produced ~320 SendCommand attempts a minute
 * against a terminated instance, which exhausted the account's SendCommand
 * quota and made every *other* SSM call in the deployment fail with "Rate
 * exceeded", including the lease acquisition trying to replace it.
 *
 * The attempt count is raised from the default 3 for the same reason: SSM's
 * SendCommand quota refills over seconds, so a few spaced retries ride out a
 * transient burst that a 3-attempt default would surface as a hard failure.
 */
const SSM_RETRY_CONFIG = {
  retryMode: "adaptive",
  maxAttempts: 6,
} as const;

/** How the driver authenticates: a named profile, optionally used to assume a role. */
export interface SsmAuthInput {
  region: string;
  awsProfile: string | null;
  /**
   * Role to assume before every AWS call, with `awsProfile` (or the default
   * chain) as the source credentials. This is how one Paperclip host reaches
   * instances in other accounts.
   */
  assumeRoleArn?: string | null;
}

// Clients are built per command, so the providers are cached: an assumed
// role's provider then reuses its session until shortly before it expires
// instead of calling STS for every SendCommand.
const credentialProviders = new Map<string, AwsCredentialIdentityProvider>();

/** Test hook: forget cached credential providers. */
export function resetCredentialProviderCache(): void {
  credentialProviders.clear();
}

export function credentialsFor(input: SsmAuthInput): AwsCredentialIdentityProvider | undefined {
  const profile = input.awsProfile?.trim() || null;
  const roleArn = input.assumeRoleArn?.trim() || null;
  if (!profile && !roleArn) return undefined;
  const key = `${input.region}|${profile ?? ""}|${roleArn ?? ""}`;
  let provider = credentialProviders.get(key);
  if (!provider) {
    const source = profile ? fromIni({ profile }) : undefined;
    provider = roleArn
      ? fromTemporaryCredentials({
          params: { RoleArn: roleArn, RoleSessionName: "paperclip-ssm-environment", DurationSeconds: 3600 },
          ...(source ? { masterCredentials: source } : {}),
          clientConfig: { region: input.region },
        })
      : source!;
    credentialProviders.set(key, provider);
  }
  return provider;
}

function buildSsmClient(input: SsmAuthInput): SSMClient {
  const credentials = credentialsFor(input);
  return new SSMClient({ region: input.region, ...(credentials ? { credentials } : {}), ...SSM_RETRY_CONFIG });
}

function buildEc2Client(input: SsmAuthInput): EC2Client {
  const credentials = credentialsFor(input);
  return new EC2Client({ region: input.region, ...(credentials ? { credentials } : {}), ...SSM_RETRY_CONFIG });
}

/**
 * Whether the error means this instance will never serve a command again, as
 * opposed to a transient condition worth retrying.
 *
 * A caller that cannot tell the difference keeps retrying against a terminated
 * or deregistered instance forever. Surfacing it distinctly lets the driver —
 * and anything reading the message — stop instead of spinning.
 */
export function isTerminalSsmInstanceError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name ?? "";
  if (TERMINAL_SSM_ERROR_NAMES.has(name)) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /InvalidInstanceId|instance.{0,40}not in a valid state|not connected/i.test(message);
}

const TERMINAL_SSM_ERROR_NAMES = new Set([
  "InvalidInstanceId",
  "InvalidInstanceInformationFilterValue",
  "TargetNotConnected",
]);

/** Marker appended to terminal failures so callers can stop retrying on sight. */
export const SSM_TERMINAL_INSTANCE_HINT =
  "The instance is gone or no longer reachable by SSM; this will not succeed on retry.";

async function describeInstanceInformation(
  input: SsmAuthInput,
  filter: { Key: string; Values: string[] },
  what: string,
): Promise<Array<InstanceInformation & { InstanceId: string }>> {
  const client = buildSsmClient(input);
  try {
    const response = await client.send(
      new DescribeInstanceInformationCommand({ Filters: [filter], MaxResults: 50 }),
    );
    return (response.InstanceInformationList ?? []).filter(
      (entry): entry is InstanceInformation & { InstanceId: string } =>
        typeof entry.InstanceId === "string" && entry.InstanceId.length > 0,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SsmDriverError(`Failed to query AWS SSM for ${what}: ${message}`);
  } finally {
    client.destroy();
  }
}

function toResolved(match: InstanceInformation & { InstanceId: string }): SsmResolvedInstance {
  return {
    instanceId: match.InstanceId,
    pingStatus: match.PingStatus ?? "Online",
    computerName: match.ComputerName ?? null,
    platformType: match.PlatformType ?? null,
  };
}

export async function resolveSsmInstanceByTag(
  input: SsmResolveTagInput,
): Promise<SsmResolvedInstance> {
  const tagKey = input.tagKey.trim();
  const tagValue = input.tagValue.trim();
  if (!tagKey || !tagValue) {
    throw new SsmDriverError("SSM tag key and tag value are both required.");
  }

  const listed = await describeInstanceInformation(
    input,
    { Key: `tag:${tagKey}`, Values: [tagValue] },
    `tag ${tagKey}=${tagValue}`,
  );
  const matches = listed.filter((entry) => entry.PingStatus === "Online");

  if (matches.length > 1) {
    const ids = matches.map((entry) => entry.InstanceId).join(", ");
    throw new SsmDriverError(
      `Multiple SSM-managed instances match tag ${tagKey}=${tagValue} in ${input.region}: ${ids}. Narrow the tag value to a single host.`,
    );
  }
  if (matches.length === 1) return toResolved(matches[0]);

  const noneOnline = `No online SSM-managed instance matches tag ${tagKey}=${tagValue} in ${input.region}.`;
  if (!input.startStopped) throw new SsmDriverError(noneOnline);
  // SSM doesn't list a stopped EC2 instance at all, so EC2 is asked for
  // instances with the tag that are stopped, stopping or still booting.
  const offline = await findOfflineInstances(input, tagKey, tagValue);
  if (offline.length === 0) throw new SsmDriverError(noneOnline);
  if (offline.length > 1) {
    const ids = offline.map((entry) => `${entry.instanceId} (${entry.state})`).join(", ");
    throw new SsmDriverError(
      `${noneOnline} Several EC2 instances with the tag are offline (${ids}), so none is started. Narrow the tag value to a single host.`,
    );
  }
  return startAndAwaitOnline(input, offline[0], input.startStopped);
}

/** EC2 states a run can wait out: pending boots on its own, the others are started. */
const STARTABLE_STATES = ["pending", "stopping", "stopped"];

async function findOfflineInstances(
  input: SsmResolveTagInput,
  tagKey: string,
  tagValue: string,
): Promise<Array<{ instanceId: string; state: string }>> {
  const ec2 = buildEc2Client(input);
  try {
    const response = await ec2.send(
      new DescribeInstancesCommand({
        Filters: [
          { Name: `tag:${tagKey}`, Values: [tagValue] },
          { Name: "instance-state-name", Values: STARTABLE_STATES },
        ],
      }),
    );
    return (response.Reservations ?? [])
      .flatMap((reservation) => reservation.Instances ?? [])
      .filter((instance) => typeof instance.InstanceId === "string")
      .map((instance) => ({ instanceId: instance.InstanceId!, state: instance.State?.Name ?? "unknown" }));
  } catch (error) {
    throw permissionAwareError(error, `No online SSM-managed instance matches tag ${tagKey}=${tagValue}, and looking for a stopped one in EC2 failed`, "ec2:DescribeInstances");
  } finally {
    ec2.destroy();
  }
}

function permissionAwareError(error: unknown, context: string, action: string): SsmDriverError {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "UnauthorizedOperation" || name === "AccessDenied" || name === "AccessDeniedException" || /not authorized/i.test(message)) {
    return new SsmDriverError(
      `${context}: ${message}. Grant the Paperclip host ${action}${action === "ec2:DescribeInstances" ? "" : " on the instance"}, or set startStoppedInstance to false.`,
    );
  }
  return new SsmDriverError(`${context}: ${message}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts an offline instance and waits until SSM reports it online.
 *
 * Safe to repeat: Paperclip retries an acquire or resume that outlives its RPC
 * deadline, and StartInstances on a pending or running instance changes
 * nothing. An instance still stopping can't be started yet, so that is retried
 * until the deadline.
 */
async function startAndAwaitOnline(
  input: SsmResolveTagInput,
  entry: { instanceId: string; state: string },
  options: { timeoutMs: number; pollMs?: number },
): Promise<SsmResolvedInstance> {
  const instanceId = entry.instanceId;
  const pollMs = options.pollMs ?? 5_000;
  const deadline = Date.now() + options.timeoutMs;
  const ec2 = buildEc2Client(input);
  try {
    for (;;) {
      try {
        const response = await ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
        const change = response.StartingInstances?.[0];
        log.info(
          `[ssm-start] starting ${instanceId} (tag ${input.tagKey}=${input.tagValue}): ${change?.PreviousState?.Name ?? entry.state} -> ${change?.CurrentState?.Name ?? "?"}`,
        );
        break;
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        const message = error instanceof Error ? error.message : String(error);
        if (name === "IncorrectInstanceState" && Date.now() + pollMs < deadline) {
          // Still stopping, most likely; it can be started once it has stopped.
          await sleep(pollMs);
          continue;
        }
        if (name.startsWith("InvalidInstanceID")) {
          throw new SsmDriverError(`${instanceId} no longer exists in EC2. ${SSM_TERMINAL_INSTANCE_HINT}`);
        }
        throw permissionAwareError(
          error,
          `${instanceId} (tag ${input.tagKey}=${input.tagValue}) is ${entry.state}, and starting it failed`,
          "ec2:StartInstances",
        );
      }
    }
  } finally {
    ec2.destroy();
  }

  while (Date.now() < deadline) {
    await sleep(pollMs);
    const [current] = await describeInstanceInformation(
      input,
      { Key: "InstanceIds", Values: [instanceId] },
      `instance ${instanceId}`,
    );
    if (current?.PingStatus === "Online") {
      log.info(`[ssm-start] ${instanceId} is online in SSM`);
      return toResolved(current);
    }
  }
  throw new SsmDriverError(
    `Started ${instanceId} (tag ${input.tagKey}=${input.tagValue}), but SSM hasn't reported it online within ${Math.round(options.timeoutMs / 1000)}s. A boot usually takes under two minutes; the next attempt picks it up.`,
  );
}

export interface SsmStartSessionInput {
  region: string;
  awsProfile: string | null;
  assumeRoleArn?: string | null;
  instanceId: string;
  command?: string[];
}

export async function startSsmSession(input: SsmStartSessionInput): Promise<SsmSessionHandle> {
  const client = buildSsmClient(input);
  let sessionResponse;
  try {
    sessionResponse = await client.send(
      new StartSessionCommand({
        Target: input.instanceId,
        DocumentName: "AWS-StartInteractiveCommand",
        Parameters: {
          command: [input.command?.join(" ") ?? "bash -l"],
        },
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SsmDriverError(
      `Failed to start SSM session on ${input.instanceId} in ${input.region}: ${message}`,
    );
  } finally {
    client.destroy();
  }

  if (!sessionResponse.SessionId) {
    throw new SsmDriverError(
      `SSM StartSession returned no SessionId for ${input.instanceId} in ${input.region}.`,
    );
  }

  const endpoint = `https://ssm.${input.region}.amazonaws.com`;
  const requestParams = JSON.stringify({ Target: input.instanceId });

  // With an assumed role, the plugin subprocess gets that role's credentials
  // through the environment: a profile name would point it at the source
  // account, where the session does not exist.
  const assumed = input.assumeRoleArn?.trim() ? await credentialsFor(input)?.() : undefined;
  const child = spawn(
    "session-manager-plugin",
    [
      JSON.stringify(sessionResponse),
      input.region,
      "StartSession",
      assumed ? "" : input.awsProfile ?? "",
      requestParams,
      endpoint,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: assumed
        ? {
            ...subprocessEnv(),
            AWS_ACCESS_KEY_ID: assumed.accessKeyId,
            AWS_SECRET_ACCESS_KEY: assumed.secretAccessKey,
            ...(assumed.sessionToken ? { AWS_SESSION_TOKEN: assumed.sessionToken } : {}),
          }
        : subprocessEnv(),
    },
  );

  const sessionId = sessionResponse.SessionId;

  return {
    sessionId,
    process: child,
    region: input.region,
    instanceId: input.instanceId,
    async terminate() {
      child.kill("SIGTERM");
      const terminateClient = buildSsmClient(input);
      try {
        await terminateClient.send(
          new TerminateSessionCommand({ SessionId: sessionId }),
        );
      } catch {
        // Best-effort cleanup — the session will expire on its own
      } finally {
        terminateClient.destroy();
      }
    },
  };
}

export interface SsmRunCommandInput {
  region: string;
  awsProfile: string | null;
  assumeRoleArn?: string | null;
  instanceId: string;
  command: string;
  stdin?: string;
  timeoutMs?: number;
  /** When true, capture stdout/stderr via S3 to avoid the 24KB GetCommandInvocation limit. */
  largeOutput?: boolean;
  /** S3 bucket for large output capture. Required when largeOutput is true. */
  outputS3Bucket?: string;
  /**
   * S3 bucket to carry large stdin through (`ssm-input/`), normally the same bucket as
   * `outputS3Bucket`. Without it, stdin goes up as one SendCommand per 32KB chunk.
   */
  stdinS3Bucket?: string;
  /**
   * S3 bucket SSM also writes the command's output to (`ssm-output/overflow/`), read only
   * when a stream reaches GetCommandInvocation's 24KB inline cap. Without it, output past
   * the cap comes back silently truncated.
   */
  overflowS3Bucket?: string;
}

export interface SsmRunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * Delays before each GetCommandInvocation poll: quick at first, then backing off.
 *
 * Most commands Paperclip sends finish on the host in milliseconds (its sandbox callback
 * bridge's queue polls and file reads and writes), so the result is ready as soon as SSM
 * has delivered the command and the agent has reported back, typically well under a second.
 * A fixed 2-3s wait made every one of those cost at least 2s; the bridge needs several per
 * callback and gives up on one after 10s, so remote agent runs failed with "Sandbox callback
 * bridge process request ... timed out" and "Sandbox bridge control command timed out".
 * Backing off to `max` keeps a long-running command at about one poll per `max`.
 */
export const SSM_POLL_DELAYS_MS = [100, 150, 250, 400, 600, 1000] as const;

/**
 * The delay before poll number `attempt` (0-based): the schedule above, then `maxMs` once it
 * runs out. Never more than `maxMs`.
 */
export function ssmPollDelayMs(attempt: number, maxMs: number): number {
  return attempt < SSM_POLL_DELAYS_MS.length ? Math.min(SSM_POLL_DELAYS_MS[attempt], maxMs) : maxMs;
}

export async function runSsmCommand(input: SsmRunCommandInput): Promise<SsmRunCommandResult> {
  const timeoutMs = input.timeoutMs ?? 30_000;
  const timeoutSec = Math.max(30, Math.floor(timeoutMs / 1000));

  // For commands that may produce >24KB output, use S3 output capture.
  // This must be checked BEFORE the stdin path since the largeOutput handler
  // also handles stdin (writes it to a file).
  if (input.largeOutput) {
    log.debug(`[ssm-largeOutput] activated for instance=${input.instanceId} bucket=${input.outputS3Bucket} hasStdin=${!!(input.stdin?.length)}`);
    return await runSsmCommandLargeOutput(input, timeoutMs, timeoutSec);
  }

  // AWS-RunShellScript doesn't support stdin. When stdin is provided, we
  // upload it to a temp file in chunks first, then redirect it into the command.
  if (input.stdin != null && input.stdin.length > 0) {
    return await runSsmCommandWithStdin(input as SsmRunCommandInput & { stdin: string }, timeoutMs, timeoutSec);
  }

  const client = buildSsmClient(input);
  const command = input.command;
  const overflowPrefix = input.overflowS3Bucket
    ? `ssm-output/overflow/${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    : null;

  let commandId: string;
  try {
    const sendResponse = await client.send(
      new SendCommandCommand({
        InstanceIds: [input.instanceId],
        DocumentName: "AWS-RunShellScript",
        Parameters: {
          commands: [command],
          executionTimeout: [String(timeoutSec)],
        },
        TimeoutSeconds: timeoutSec + 10,
        ...(overflowPrefix ? { OutputS3BucketName: input.overflowS3Bucket, OutputS3KeyPrefix: overflowPrefix } : {}),
      }),
    );
    commandId = sendResponse.Command?.CommandId ?? "";
    if (!commandId) {
      throw new Error("SendCommand returned no CommandId.");
    }
  } catch (error) {
    client.destroy();
    const message = error instanceof Error ? error.message : String(error);
    const terminal = isTerminalSsmInstanceError(error);
    throw new SsmDriverError(
      `Failed to start SSM command session on ${input.instanceId} in ${input.region}: ${message}`
        + (terminal ? ` ${SSM_TERMINAL_INSTANCE_HINT}` : ""),
    );
  }

  const deadline = Date.now() + timeoutMs + 15_000;
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  let timedOut = false;

  try {
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      await new Promise((r) => setTimeout(r, ssmPollDelayMs(attempt, 1000)));
      let invocation;
      try {
        invocation = await client.send(
          new GetCommandInvocationCommand({
            CommandId: commandId,
            InstanceId: input.instanceId,
          }),
        );
      } catch (error) {
        const code = (error as { name?: string }).name;
        if (code === "InvocationDoesNotExist") continue;
        throw error;
      }

      const status = invocation.Status;
      if (status === "InProgress" || status === "Pending" || status === "Delayed") {
        continue;
      }

      stdout = invocation.StandardOutputContent ?? "";
      stderr = invocation.StandardErrorContent ?? "";

      if (status === "Success") {
        exitCode = 0;
      } else if (status === "TimedOut") {
        timedOut = true;
      } else if (status === "Failed") {
        exitCode = typeof invocation.ResponseCode === "number" ? invocation.ResponseCode : 1;
      } else {
        exitCode = 1;
      }

      break;
    }

    if (exitCode === null && !timedOut) {
      timedOut = true;
    }
  } finally {
    client.destroy();
  }

  if (overflowPrefix && input.overflowS3Bucket
    && (stdout.length >= SSM_INLINE_OVERFLOW_AT || stderr.length >= SSM_INLINE_OVERFLOW_AT)) {
    const s3Client = buildS3Client(input);
    const keyFor = (stream: string) =>
      `${overflowPrefix}/${commandId}/${input.instanceId}/awsrunShellScript/0.awsrunShellScript/${stream}`;
    try {
      if (stdout.length >= SSM_INLINE_OVERFLOW_AT) {
        stdout = await readOverflowStream(s3Client, input.overflowS3Bucket, keyFor("stdout"), stdout, "stdout");
      }
      if (stderr.length >= SSM_INLINE_OVERFLOW_AT) {
        stderr = await readOverflowStream(s3Client, input.overflowS3Bucket, keyFor("stderr"), stderr, "stderr");
      }
    } finally {
      s3Client.destroy();
    }
  }

  return { stdout, stderr, exitCode, timedOut };
}

async function runSsmCommandLargeOutput(
  input: SsmRunCommandInput,
  timeoutMs: number,
  timeoutSec: number,
): Promise<SsmRunCommandResult> {
  const bucket = input.outputS3Bucket;
  if (!bucket) {
    throw new Error("largeOutput requires outputS3Bucket to be set.");
  }

  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const s3Prefix = `ssm-output/${tag}`;
  const client = buildSsmClient(input);

  // Write the command to a script file first (avoids quoting/multiline issues)
  const scriptFile = `/tmp/.paperclip-script-${tag}`;
  const stdinFile = input.stdin ? `/tmp/.paperclip-stdin-${tag}` : null;
  const writeResult = await runSsmCommandWithStdin(
    { ...input, command: `cat > '${scriptFile}' && chmod +x '${scriptFile}'`, stdin: input.command },
    timeoutMs,
    30,
  );
  if (writeResult.exitCode !== 0 || writeResult.timedOut) {
    return writeResult;
  }

  // If stdin is provided, upload it to a file too
  if (stdinFile && input.stdin) {
    const stdinWriteResult = await runSsmCommandWithStdin(
      { ...input, command: `cat > '${stdinFile}'`, stdin: input.stdin },
      timeoutMs,
      30,
    );
    if (stdinWriteResult.exitCode !== 0 || stdinWriteResult.timedOut) {
      return stdinWriteResult;
    }
  }

  // Execute script via SendCommand with S3 output
  const execCommand = stdinFile
    ? `bash '${scriptFile}' < '${stdinFile}'; __rc=$?; rm -f '${scriptFile}' '${stdinFile}'; exit $__rc`
    : `bash '${scriptFile}'; __rc=$?; rm -f '${scriptFile}'; exit $__rc`;
  let commandId: string;
  try {
    const sendResponse = await client.send(
      new SendCommandCommand({
        InstanceIds: [input.instanceId],
        DocumentName: "AWS-RunShellScript",
        Parameters: {
          commands: [execCommand],
          executionTimeout: [String(timeoutSec)],
        },
        TimeoutSeconds: timeoutSec + 10,
        OutputS3BucketName: bucket,
        OutputS3KeyPrefix: s3Prefix,
      }),
    );
    commandId = sendResponse.Command?.CommandId ?? "";
    if (!commandId) throw new Error("SendCommand returned no CommandId.");
  } catch (error) {
    client.destroy();
    const message = error instanceof Error ? error.message : String(error);
    throw new SsmDriverError(`Failed to start SSM command on ${input.instanceId}: ${message}`);
  }

  // Poll for completion
  const deadline = Date.now() + timeoutMs + 15_000;
  let status = "";
  let responseCode: number | undefined;
  let timedOut = false;
  // SSM returns the first 24KB of each stream inline even when S3 capture is
  // configured. Keep it: it is the fallback when the S3 copy is unreadable.
  let inlineStdout = "";
  let inlineStderr = "";

  try {
    // Above the large-output threshold by construction, so these run for a while: back off
    // to the old 3s once the quick first polls have missed.
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      await new Promise((r) => setTimeout(r, ssmPollDelayMs(attempt, 3000)));
      let invocation;
      try {
        invocation = await client.send(
          new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: input.instanceId }),
        );
      } catch (error) {
        if ((error as { name?: string }).name === "InvocationDoesNotExist") continue;
        throw error;
      }
      status = invocation.Status ?? "";
      responseCode = invocation.ResponseCode;
      inlineStdout = invocation.StandardOutputContent ?? "";
      inlineStderr = invocation.StandardErrorContent ?? "";
      if (status === "InProgress" || status === "Pending" || status === "Delayed") continue;
      break;
    }
    if (!status || status === "InProgress" || status === "Pending" || status === "Delayed") {
      timedOut = true;
    }
  } finally {
    client.destroy();
  }

  if (timedOut) {
    return { stdout: "", stderr: "", exitCode: null, timedOut: true };
  }

  const exitCode = status === "Success" ? 0
    : status === "TimedOut" ? null
    : (typeof responseCode === "number" ? responseCode : 1);

  // Read stdout/stderr from S3, falling back to what SSM returned inline.
  const s3Client = buildS3Client(input);
  const keyFor = (stream: string) =>
    `${s3Prefix}/${commandId}/${input.instanceId}/awsrunShellScript/0.awsrunShellScript/${stream}`;
  let stdout: string;
  let stderr: string;
  try {
    stdout = await readCommandStream({
      client: s3Client, bucket, key: keyFor("stdout"), inline: inlineStdout, stream: "stdout",
    });
    stderr = await readCommandStream({
      client: s3Client, bucket, key: keyFor("stderr"), inline: inlineStderr, stream: "stderr",
    });
  } finally {
    s3Client.destroy();
  }

  if (status === "TimedOut") {
    return { stdout, stderr, exitCode: null, timedOut: true };
  }

  return { stdout, stderr, exitCode, timedOut: false };
}

export function buildS3Client(input: SsmAuthInput): S3Client {
  // Same retry posture as the SSM client: large-output reads happen once per
  // command, so a throttle here should back off rather than fail the command.
  const credentials = credentialsFor(input);
  return new S3Client({ region: input.region, ...(credentials ? { credentials } : {}), ...SSM_RETRY_CONFIG });
}

/** Ceiling on what GetCommandInvocation returns per stream. */
const SSM_INLINE_OUTPUT_LIMIT = 24_000;

/**
 * Inline output this long may have been cut at the cap, so the S3 copy is read instead.
 * A little under the cap: reading the S3 copy of a complete stream is harmless, missing a
 * truncated one is not. Paperclip reads runner state files this way (`base64 < file`
 * under a 10s timeout) and a 185KB session state came back cut at 24,000 characters,
 * failing the run with `runner_harness_state_mismatch: provider_state_unreadable`.
 */
export const SSM_INLINE_OVERFLOW_AT = 23_500;

const S3_MISSING_OBJECT_ERROR_NAMES = new Set(["NoSuchKey", "NotFound"]);

/**
 * Read one command stream, preferring the uncapped S3 copy.
 *
 * A stream that produced no bytes gets no S3 object at all — SSM writes each
 * key only when that stream had output — so a missing object is the ordinary
 * "empty" case. Note the reader also sees a plain 403 there when it lacks
 * s3:ListBucket on the bucket, because S3 hides existence from principals that
 * cannot list; missing and forbidden are genuinely indistinguishable then.
 *
 * So an unreadable S3 copy must not be reported as "the command printed
 * nothing": that is what turned a bucket name with an `s3://` prefix into a
 * command that looked like a clean success with no output, and killed the
 * caller far away with `JSON.parse("")`. Fall back to the inline copy SSM
 * returns regardless of S3 capture, which covers every output under 24KB —
 * including all of the small control-plane commands. Only when the inline copy
 * is itself at the cap is there no correct answer available, and that is worth
 * failing over rather than silently truncating.
 */
async function readCommandStream(input: {
  client: S3Client;
  bucket: string;
  key: string;
  inline: string;
  stream: "stdout" | "stderr";
}): Promise<string> {
  try {
    const response = await input.client.send(
      new GetObjectCommand({ Bucket: input.bucket, Key: input.key }),
    );
    return await response.Body?.transformToString("utf8") ?? "";
  } catch (error) {
    const name = (error as { name?: string }).name ?? "";
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (S3_MISSING_OBJECT_ERROR_NAMES.has(name) || status === 404) return "";

    const msg = error instanceof Error ? error.message : String(error);
    if (input.inline.length >= SSM_INLINE_OUTPUT_LIMIT) {
      throw new SsmDriverError(
        `SSM command ${input.stream} exceeds the 24KB inline limit and its S3 copy could not be read `
          + `(bucket=${input.bucket} key=${input.key}): ${msg}. Check the environment's outputS3Bucket `
          + "setting — it must be a bucket name, not an s3:// URL — and that both the instance role and "
          + "the Paperclip host can access that bucket.",
      );
    }
    log.warn(
      `[ssm-largeOutput] S3 ${input.stream} unreadable, using SSM's inline copy instead: `
        + `bucket=${input.bucket} key=${input.key} error=${msg}`,
    );
    return input.inline;
  }
}

/**
 * The S3 copy of a stream whose inline copy reached the overflow mark. Unlike
 * {@link readCommandStream}, a missing object is not "no output": the stream had at least
 * that much, so the copy is missing. Inline text under the hard cap is complete and used
 * as is; at the cap it is not, and returning it would hand the caller cut-off output.
 */
async function readOverflowStream(
  client: S3Client,
  bucket: string,
  key: string,
  inline: string,
  stream: "stdout" | "stderr",
): Promise<string> {
  const full = await readCommandStream({ client, bucket, key, inline, stream });
  if (full.length > 0) return full;
  if (inline.length < SSM_INLINE_OUTPUT_LIMIT) return inline;
  throw new SsmDriverError(
    `SSM command ${stream} reached the 24KB inline limit but its S3 copy is missing `
      + `(bucket=${bucket} key=${key}). Check that the instance role can write ssm-output/* in that bucket.`,
  );
}

// Max chars per SendCommand printf chunk. Keep well under 100KB API limit.
const SSM_STDIN_CHUNK_SIZE = 32_000;

/**
 * Stdin larger than this goes through S3 when a bucket is configured. Paperclip hands an
 * environment up to 96MB of file data as one command's stdin (its runner and workspace
 * uploads). At one SendCommand per 32KB chunk that is thousands of commands and tens of
 * minutes, far past Paperclip's 330s limit per command, so remote runs failed with
 * `RPC call "environmentExecute" timed out after 330000ms`. Small stdin (the callback
 * bridge's control traffic) stays on the chunked path: one or two commands, no S3 round trip.
 */
export const S3_STDIN_THRESHOLD_BYTES = 64 * 1024;

/** Exit code the staged-stdin command uses when the host has no AWS CLI. */
export const S3_STDIN_NO_CLI_EXIT = 96;

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The shell command that fetches staged stdin from S3 and feeds it to `command`. */
export function buildStagedStdinCommand(input: {
  command: string;
  bucket: string;
  key: string;
  region: string;
  tmpFile: string;
}): string {
  const src = shellSingleQuote(`s3://${input.bucket}/${input.key}`);
  const tmp = shellSingleQuote(input.tmpFile);
  return [
    `command -v aws >/dev/null 2>&1 || exit ${S3_STDIN_NO_CLI_EXIT}`,
    `if ! aws s3 cp --only-show-errors --region ${shellSingleQuote(input.region)} ${src} ${tmp}; then`
      + ` echo "paperclip-aws-ssm: could not fetch staged stdin from ${input.bucket}" >&2; rm -f ${tmp}; exit 1; fi`,
    `(${input.command}) < ${tmp}; __exit=$?; rm -f ${tmp}; exit $__exit`,
  ].join("\n");
}

async function runSsmCommandWithS3Stdin(
  input: SsmRunCommandInput & { stdin: string; stdinS3Bucket: string },
  timeoutMs: number,
): Promise<SsmRunCommandResult | null> {
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const key = `ssm-input/${tag}`;
  const s3 = buildS3Client(input);
  try {
    try {
      await s3.send(new PutObjectCommand({ Bucket: input.stdinS3Bucket, Key: key, Body: Buffer.from(input.stdin, "utf8") }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SsmDriverError(`Failed to stage stdin in s3://${input.stdinS3Bucket}/${key}: ${message}`);
    }
    const result = await runSsmCommand({
      region: input.region,
      awsProfile: input.awsProfile,
      assumeRoleArn: input.assumeRoleArn,
      instanceId: input.instanceId,
      command: buildStagedStdinCommand({
        command: input.command,
        bucket: input.stdinS3Bucket,
        key,
        region: input.region,
        tmpFile: `/tmp/.paperclip-stdin-${tag}`,
      }),
      timeoutMs,
      overflowS3Bucket: input.overflowS3Bucket,
    });
    // No AWS CLI on this host: tell the caller to fall back to chunked upload.
    if (result.exitCode === S3_STDIN_NO_CLI_EXIT) return null;
    return result;
  } finally {
    // Best effort; the bucket's ssm-input/ lifecycle rule removes anything left behind.
    await s3.send(new DeleteObjectCommand({ Bucket: input.stdinS3Bucket, Key: key })).catch(() => undefined);
    s3.destroy();
  }
}

async function runSsmCommandWithStdin(
  input: SsmRunCommandInput & { stdin: string },
  timeoutMs: number,
  _timeoutSec: number,
): Promise<SsmRunCommandResult> {
  if (input.stdinS3Bucket && Buffer.byteLength(input.stdin, "utf8") > S3_STDIN_THRESHOLD_BYTES) {
    const staged = await runSsmCommandWithS3Stdin(
      input as SsmRunCommandInput & { stdin: string; stdinS3Bucket: string },
      timeoutMs,
    );
    if (staged) return staged;
  }
  const tmpFile = `/tmp/.paperclip-stdin-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const stdinData = input.stdin;

  // Upload stdin text in chunks to a temp file using base64 encoding to avoid
  // shell quoting issues with arbitrary content (scripts with quotes, etc).
  const b64Data = Buffer.from(stdinData, "utf8").toString("base64");
  for (let offset = 0; offset < b64Data.length; offset += SSM_STDIN_CHUNK_SIZE) {
    const chunk = b64Data.slice(offset, offset + SSM_STDIN_CHUNK_SIZE);
    const op = offset === 0 ? ">" : ">>";
    const appendCmd = `printf '%s' '${chunk}' ${op} '${tmpFile}.b64'`;
    const chunkResult = await runSsmCommand({
      region: input.region,
      awsProfile: input.awsProfile,
      assumeRoleArn: input.assumeRoleArn,
      instanceId: input.instanceId,
      command: appendCmd,
      timeoutMs,
    });
    if (chunkResult.exitCode !== 0 || chunkResult.timedOut) {
      await runSsmCommand({
        region: input.region,
        awsProfile: input.awsProfile,
        assumeRoleArn: input.assumeRoleArn,
        instanceId: input.instanceId,
        command: `rm -f '${tmpFile}' '${tmpFile}.b64'`,
        timeoutMs: 30_000,
      });
      return chunkResult;
    }
  }
  // Decode the base64 file to get the original content
  const decodeResult = await runSsmCommand({
    region: input.region,
    awsProfile: input.awsProfile,
    assumeRoleArn: input.assumeRoleArn,
    instanceId: input.instanceId,
    command: `base64 -d < '${tmpFile}.b64' > '${tmpFile}' && rm -f '${tmpFile}.b64'`,
    timeoutMs,
  });
  if (decodeResult.exitCode !== 0 || decodeResult.timedOut) {
    await runSsmCommand({
      region: input.region,
      awsProfile: input.awsProfile,
      assumeRoleArn: input.assumeRoleArn,
      instanceId: input.instanceId,
      command: `rm -f '${tmpFile}' '${tmpFile}.b64'`,
      timeoutMs: 30_000,
    });
    return decodeResult;
  }

  // Run the actual command with stdin redirected from the temp file.
  // Wrap in a subshell so the redirect feeds stdin to the entire script,
  // not just the last simple command in the pipeline.
  const result = await runSsmCommand({
    region: input.region,
    awsProfile: input.awsProfile,
    assumeRoleArn: input.assumeRoleArn,
    instanceId: input.instanceId,
    command: `(${input.command}) < '${tmpFile}'; __exit=$?; rm -f '${tmpFile}'; exit $__exit`,
    timeoutMs,
    overflowS3Bucket: input.overflowS3Bucket,
  });

  return result;
}

let cliCheckCache: { ok: true } | { ok: false; reason: string } | null = null;

/** Test-only hook: reset the cached CLI availability check. */
export function resetSsmCliCheckCache(): void {
  cliCheckCache = null;
}

export async function assertSsmCliAvailable(): Promise<void> {
  if (cliCheckCache?.ok === true) return;

  const errors: string[] = [];
  try {
    await execFileP("session-manager-plugin", ["--version"], {
      timeout: 5_000,
      env: subprocessEnv(),
    });
  } catch (error) {
    errors.push(
      `session-manager-plugin is not installed or not on PATH (${error instanceof Error ? error.message : String(error)}).`,
    );
  }

  if (errors.length > 0) {
    const reason = `${errors.join(" ")} See the plugin README for install instructions.`;
    cliCheckCache = { ok: false, reason };
    throw new SsmDriverError(reason);
  }
  cliCheckCache = { ok: true };
}
