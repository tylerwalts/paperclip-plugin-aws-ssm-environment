import { createReadStream, promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { SyncExec } from "./file-sync.js";
import { buildS3Client, runSsmCommand, SsmDriverError, type SsmAuthInput } from "./ssm-client.js";

/** Where the host stages a sync script and its stdin (shares the bucket's 1-day lifecycle rule). */
export const SYNC_INPUT_PREFIX = "ssm-input/sync/";
/** Where the remote host writes a sync command's stdout for the Paperclip host to collect. */
export const SYNC_OUTPUT_PREFIX = "ssm-sync/";

/** Exit code the wrapper uses when the remote host has no AWS CLI. */
export const SYNC_NO_CLI_EXIT = 96;
/** Exit code the wrapper uses when it could not move a payload through S3. */
export const SYNC_TRANSPORT_EXIT = 97;

/**
 * Most of a sync is SSM's own floor (send, deliver, report back) plus `aws s3 cp`
 * start-up on the host, so a few seconds per exec. The ceiling only bounds a wedged one.
 */
const DEFAULT_SYNC_TIMEOUT_MS = 300_000;

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The shell that SSM runs on the remote host around one sync command: fetch the staged
 * script (and stdin), run it with `positional` as `$1…`, and, when `stdoutKey` is set,
 * upload its stdout. The command's own exit status is returned unchanged; transport
 * failures use {@link SYNC_NO_CLI_EXIT} and {@link SYNC_TRANSPORT_EXIT} with a message
 * on stderr. Every interpolated value is single-quoted.
 */
export function buildSyncWrapper(input: {
  bucket: string;
  region: string;
  scriptKey: string;
  stdinKey?: string;
  stdoutKey?: string;
  positional: string[];
}): string {
  const region = shQuote(input.region);
  const s3 = (key: string) => shQuote(`s3://${input.bucket}/${key}`);
  const fail = (what: string) =>
    `{ echo ${shQuote(`paperclip-aws-ssm: could not ${what} through s3://${input.bucket}`)} >&2; exit ${SYNC_TRANSPORT_EXIT}; }`;
  const lines = [
    `command -v aws >/dev/null 2>&1 || { echo 'paperclip-aws-ssm: native file sync needs the AWS CLI on the host' >&2; exit ${SYNC_NO_CLI_EXIT}; }`,
    `__d=$(mktemp -d /tmp/.paperclip-sync-XXXXXX) || exit ${SYNC_TRANSPORT_EXIT}`,
    `trap 'rm -rf "$__d"' EXIT`,
    `aws s3 cp --only-show-errors --region ${region} ${s3(input.scriptKey)} "$__d/script" || ${fail("fetch the sync script")}`,
  ];
  if (input.stdinKey) {
    lines.push(`aws s3 cp --only-show-errors --region ${region} ${s3(input.stdinKey)} "$__d/in" || ${fail("fetch the sync payload")}`);
  }
  const args = input.positional.map(shQuote).join(" ");
  const stdin = input.stdinKey ? `"$__d/in"` : "/dev/null";
  const stdout = input.stdoutKey ? `"$__d/out"` : "/dev/null";
  lines.push(`/bin/sh "$__d/script"${args ? ` ${args}` : ""} < ${stdin} > ${stdout}`, `__rc=$?`);
  if (input.stdoutKey) {
    lines.push(
      `if [ "$__rc" -eq 0 ]; then aws s3 cp --only-show-errors --region ${region} "$__d/out" ${s3(input.stdoutKey)} || ${fail("return the sync output")}; fi`,
    );
  }
  lines.push(`exit "$__rc"`);
  return lines.join("\n");
}

/**
 * A {@link SyncExec} over SSM: the script and stdin go up to S3, one SendCommand runs
 * them, and stdout comes back from S3. Bytes never ride the SendCommand itself, so a
 * transfer of any size costs the same single command.
 */
export function createSsmSyncExec(input: SsmAuthInput & {
  instanceId: string;
  bucket: string;
  defaultTimeoutMs?: number;
}): SyncExec {
  return async (command, io) => {
    if (command.length < 3 || command[0] !== "/bin/sh" || command[1] !== "-c") {
      throw new Error("AWS SSM sync exec expects [\"/bin/sh\", \"-c\", script, ...]");
    }
    // `sh -c script $0 $1 …` vs `sh scriptfile $1 …`: drop the $0 slot.
    const positional = command.slice(4);
    const tag = `${Date.now()}-${randomUUID()}`;
    const scriptKey = `${SYNC_INPUT_PREFIX}${tag}.sh`;
    const stdinKey = io.stdinFile ? `${SYNC_INPUT_PREFIX}${tag}.in` : undefined;
    const stdoutKey = io.stdout ? `${SYNC_OUTPUT_PREFIX}${tag}.out` : undefined;
    const timeoutMs = io.timeoutMs ?? input.defaultTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
    const s3 = buildS3Client(input);
    try {
      await put(s3, input.bucket, scriptKey, Buffer.from(command[2]!, "utf8"));
      if (stdinKey && io.stdinFile) {
        const { size } = await fs.stat(io.stdinFile);
        await put(s3, input.bucket, stdinKey, createReadStream(io.stdinFile), size);
      }
      const result = await runSsmCommand({
        region: input.region,
        awsProfile: input.awsProfile,
        assumeRoleArn: input.assumeRoleArn,
        instanceId: input.instanceId,
        command: buildSyncWrapper({
          bucket: input.bucket,
          region: input.region,
          scriptKey,
          stdinKey,
          stdoutKey,
          positional,
        }),
        timeoutMs,
      });
      const stderr = capStderr(result.stderr, io.maxStderrBytes);
      if (result.timedOut) {
        io.stdout?.destroy();
        return { exitCode: 124, stderr: `${stderr}\nAWS SSM sync command timed out after ${timeoutMs}ms`.trim() };
      }
      const exitCode = result.exitCode ?? 1;
      if (io.stdout) {
        if (exitCode !== 0) {
          io.stdout.end();
        } else {
          const response = await s3.send(new GetObjectCommand({ Bucket: input.bucket, Key: stdoutKey! }));
          if (!response.Body) throw new SsmDriverError(`Sync output s3://${input.bucket}/${stdoutKey} had no body`);
          await pipeline(response.Body as Readable, io.stdout);
        }
      }
      return { exitCode, stderr };
    } finally {
      // Best effort; the bucket's lifecycle rules catch anything left behind.
      for (const key of [scriptKey, stdinKey, stdoutKey]) {
        if (key) await s3.send(new DeleteObjectCommand({ Bucket: input.bucket, Key: key })).catch(() => undefined);
      }
      s3.destroy();
    }
  };
}

async function put(s3: S3Client, bucket: string, key: string, body: Buffer | Readable, length?: number): Promise<void> {
  try {
    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ...(length === undefined ? {} : { ContentLength: length }),
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SsmDriverError(`Failed to stage sync data in s3://${bucket}/${key}: ${message}`);
  }
}

function capStderr(stderr: string, maxBytes: number | undefined): string {
  if (maxBytes === undefined || Buffer.byteLength(stderr, "utf8") <= maxBytes) return stderr;
  return Buffer.from(stderr, "utf8").subarray(0, maxBytes).toString("utf8");
}
