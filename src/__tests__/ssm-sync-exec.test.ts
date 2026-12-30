import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { promisify } from "node:util";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, SendCommandCommand, GetCommandInvocationCommand } from "@aws-sdk/client-ssm";
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import {
  buildSyncWrapper,
  createSsmSyncExec,
  SYNC_INPUT_PREFIX,
  SYNC_NO_CLI_EXIT,
  SYNC_OUTPUT_PREFIX,
  SYNC_TRANSPORT_EXIT,
} from "../ssm-sync-exec.js";

const execFileP = promisify(execFile);
const tmpDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/**
 * Runs the wrapper SSM would run, against a fake `aws` whose `s3 cp` maps
 * s3://<bucket>/<key> onto files under $FAKE_S3, so the wrapper's real shell
 * (staging, positional args, stdin/stdout redirection, exit codes) is exercised.
 * `objects` are staged in bucket "b" first.
 */
async function runWrapper(
  wrapper: string,
  opts: { objects?: Record<string, string>; withAws?: boolean; failCp?: boolean } = {},
) {
  const fakeS3 = await makeTmp("fake-s3-");
  const bin = await makeTmp("fake-bin-");
  for (const [key, body] of Object.entries(opts.objects ?? {})) {
    await fs.mkdir(path.dirname(path.join(fakeS3, "b", key)), { recursive: true });
    await fs.writeFile(path.join(fakeS3, "b", key), body);
  }
  if (opts.withAws !== false) {
    await fs.writeFile(
      path.join(bin, "aws"),
      [
        "#!/bin/sh",
        opts.failCp ? "exit 1" : "",
        'while [ "$1" != "cp" ]; do shift; done; shift',
        'while case "$1" in --*) true;; *) false;; esac; do [ "$1" = "--region" ] && shift; shift; done',
        'map() { case "$1" in s3://*) echo "$FAKE_S3/${1#s3://}";; *) echo "$1";; esac; }',
        'src=$(map "$1"); dst=$(map "$2"); mkdir -p "$(dirname "$dst")"; cp "$src" "$dst"',
      ].join("\n"),
      { mode: 0o755 },
    );
  }
  const env = { PATH: `${bin}:/usr/bin:/bin`, FAKE_S3: fakeS3 };
  const result = await execFileP("/bin/sh", ["-c", wrapper], { env }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
  );
  const readObject = (key: string) => fs.readFile(path.join(fakeS3, "b", key), "utf8");
  return { ...result, readObject };
}

describe("buildSyncWrapper (run against a fake aws CLI)", () => {
  const base = { bucket: "b", region: "us-west-2", scriptKey: "ssm-input/sync/t.sh" };

  it("runs the staged script with positional args and stdin, and uploads its stdout", async () => {
    const wrapper = buildSyncWrapper({
      ...base,
      stdinKey: "ssm-input/sync/t.in",
      stdoutKey: "ssm-sync/t.out",
      positional: ["/work dir", "it's"],
    });
    const r = await runWrapper(wrapper, {
      objects: { [base.scriptKey]: 'printf "%s|%s|" "$1" "$2"; cat', "ssm-input/sync/t.in": "payload-bytes" },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(await r.readObject("ssm-sync/t.out")).toBe("/work dir|it's|payload-bytes");
  });

  it("passes the script's exit status through and uploads nothing on failure", async () => {
    const wrapper = buildSyncWrapper({ ...base, stdoutKey: "ssm-sync/t.out", positional: [] });
    const r = await runWrapper(wrapper, { objects: { [base.scriptKey]: "echo partial; echo boom >&2; exit 42" } });
    expect(r.code).toBe(42);
    expect(r.stderr).toContain("boom");
    await expect(r.readObject("ssm-sync/t.out")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("exits with the no-CLI code when the host has no aws", async () => {
    const r = await runWrapper(buildSyncWrapper({ ...base, positional: [] }), { withAws: false });
    expect(r.code).toBe(SYNC_NO_CLI_EXIT);
    expect(r.stderr).toContain("needs the AWS CLI");
  });

  it("exits with the transport code when the script cannot be fetched", async () => {
    const r = await runWrapper(buildSyncWrapper({ ...base, positional: [] }), { failCp: true });
    expect(r.code).toBe(SYNC_TRANSPORT_EXIT);
    expect(r.stderr).toContain("could not fetch the sync script through s3://b");
  });

  it("single-quotes every interpolated value", () => {
    const wrapper = buildSyncWrapper({ ...base, positional: ["$(touch /tmp/pwned)", "a'b"] });
    expect(wrapper).toContain("'$(touch /tmp/pwned)'");
    expect(wrapper).toContain("'a'\\''b'");
  });
});

describe("createSsmSyncExec", () => {
  const ssmMock = mockClient(SSMClient);
  const s3Mock = mockClient(S3Client);
  const auth = { region: "us-west-2", awsProfile: null, instanceId: "i-abc123", bucket: "out-bucket" };

  beforeEach(() => {
    ssmMock.reset();
    s3Mock.reset();
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(DeleteObjectCommand).resolves({});
    ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-1" } });
  });

  it("stages script and stdin, runs ONE SendCommand, and cleans up both objects", async () => {
    ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", ResponseCode: 0 });
    const dir = await makeTmp("stdin-");
    const stdinFile = path.join(dir, "in.tar");
    await fs.writeFile(stdinFile, Buffer.alloc(5 * 1024 * 1024, 1));
    const exec = createSsmSyncExec(auth);
    const result = await exec(["/bin/sh", "-c", "head -c 5 | tar -x", "pc", "/w"], { stdinFile });
    expect(result).toEqual({ exitCode: 0, stderr: "" });

    const puts = s3Mock.commandCalls(PutObjectCommand).map((c) => c.args[0].input);
    expect(puts.map((p) => p.Key)).toEqual([
      expect.stringMatching(new RegExp(`^${SYNC_INPUT_PREFIX}.+\\.sh$`)),
      expect.stringMatching(new RegExp(`^${SYNC_INPUT_PREFIX}.+\\.in$`)),
    ]);
    expect(Buffer.from(puts[0].Body as Buffer).toString("utf8")).toBe("head -c 5 | tar -x");
    expect(puts[1].ContentLength).toBe(5 * 1024 * 1024);

    const sends = ssmMock.commandCalls(SendCommandCommand);
    expect(sends).toHaveLength(1);
    const wrapper = sends[0].args[0].input.Parameters!.commands![0];
    expect(wrapper).toContain(`'s3://out-bucket/${puts[0].Key}'`);
    // $0 ("pc") is dropped; the rest become $1…
    expect(wrapper).toContain(`/bin/sh "$__d/script" '/w' < "$__d/in" > /dev/null`);

    const deleted = s3Mock.commandCalls(DeleteObjectCommand).map((c) => c.args[0].input.Key);
    expect(deleted.sort()).toEqual([puts[0].Key, puts[1].Key].sort());
  });

  it("streams stdout back from S3 into the caller's writable and deletes it", async () => {
    ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", ResponseCode: 0 });
    s3Mock.on(GetObjectCommand).callsFake(() => ({ Body: Readable.from([Buffer.from("tar-bytes")]) }));
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on("data", (c: Buffer) => chunks.push(c));
    const exec = createSsmSyncExec(auth);
    const result = await exec(["/bin/sh", "-c", "tar -c -f - ."], { stdout: sink });
    expect(result.exitCode).toBe(0);
    expect(Buffer.concat(chunks).toString()).toBe("tar-bytes");
    expect(sink.writableEnded).toBe(true);

    const get = s3Mock.commandCalls(GetObjectCommand)[0].args[0].input;
    expect(get.Key).toMatch(new RegExp(`^${SYNC_OUTPUT_PREFIX}.+\\.out$`));
    expect(s3Mock.commandCalls(DeleteObjectCommand).map((c) => c.args[0].input.Key)).toContain(get.Key);
  });

  it("returns a failing exit with stderr and never reads stdout from S3", async () => {
    ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Failed", ResponseCode: 42, StandardErrorContent: "ESCAPE" });
    const sink = new PassThrough();
    sink.resume();
    const exec = createSsmSyncExec(auth);
    const result = await exec(["/bin/sh", "-c", "exit 42"], { stdout: sink });
    expect(result).toEqual({ exitCode: 42, stderr: "ESCAPE" });
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
    expect(sink.writableEnded).toBe(true);
  });

  it("fails with the stage error, not a silent success, when S3 refuses the upload", async () => {
    s3Mock.on(PutObjectCommand).rejects(new Error("AccessDenied"));
    const exec = createSsmSyncExec(auth);
    await expect(exec(["/bin/sh", "-c", "true"], {})).rejects.toThrow(/Failed to stage sync data in s3:\/\/out-bucket\/ssm-input\/sync\/.*AccessDenied/);
    expect(ssmMock.commandCalls(SendCommandCommand)).toHaveLength(0);
  });

  it("rejects a command that is not sh -c", async () => {
    const exec = createSsmSyncExec(auth);
    await expect(exec(["tar", "-c"], {})).rejects.toThrow(/expects/);
  });
});
