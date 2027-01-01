import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { setLogger } from "../log.js";
import {
  SSMClient,
  DescribeInstanceInformationCommand,
  SendCommandCommand,
  GetCommandInvocationCommand,
} from "@aws-sdk/client-ssm";
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { EC2Client, DescribeInstancesCommand, StartInstancesCommand, type InstanceStateName } from "@aws-sdk/client-ec2";
import {
  SSM_TERMINAL_INSTANCE_HINT,
  SsmDriverError,
  isTerminalSsmInstanceError,
  resolveSsmInstanceByTag,
  runSsmCommand,
  ssmPollDelayMs,
  SSM_POLL_DELAYS_MS,
  S3_STDIN_THRESHOLD_BYTES,
  S3_STDIN_NO_CLI_EXIT,
  buildStagedStdinCommand,
  SSM_INLINE_OVERFLOW_AT,
} from "../ssm-client.js";

const ssmMock = mockClient(SSMClient);
const s3Mock = mockClient(S3Client);
const ec2Mock = mockClient(EC2Client);

describe("ssm-client helpers", () => {
  beforeEach(() => {
    ssmMock.reset();
  });
  afterEach(() => {
    ssmMock.reset();
  });

  describe("resolveSsmInstanceByTag", () => {
    const baseInput = {
      region: "us-east-1",
      awsProfile: null,
      tagKey: "Paperclip",
      tagValue: "runner-prod",
    } as const;

    it("returns the single matching online instance", async () => {
      ssmMock.on(DescribeInstanceInformationCommand).resolves({
        InstanceInformationList: [
          {
            InstanceId: "i-deadbeef",
            PingStatus: "Online",
            PlatformType: "Linux",
            ComputerName: "ip-10-0-0-1",
          },
        ],
      });

      const resolved = await resolveSsmInstanceByTag(baseInput);
      expect(resolved.instanceId).toBe("i-deadbeef");
      expect(resolved.platformType).toBe("Linux");
      expect(resolved.pingStatus).toBe("Online");
    });

    it("rejects when no instances match", async () => {
      ssmMock.on(DescribeInstanceInformationCommand).resolves({
        InstanceInformationList: [],
      });

      await expect(resolveSsmInstanceByTag(baseInput)).rejects.toBeInstanceOf(SsmDriverError);
      await expect(resolveSsmInstanceByTag(baseInput)).rejects.toMatchObject({
        message: expect.stringContaining("No online SSM-managed instance"),
      });
    });

    it("rejects when multiple instances match", async () => {
      ssmMock.on(DescribeInstanceInformationCommand).resolves({
        InstanceInformationList: [
          { InstanceId: "i-aaa", PingStatus: "Online" },
          { InstanceId: "i-bbb", PingStatus: "Online" },
        ],
      });

      await expect(resolveSsmInstanceByTag(baseInput)).rejects.toMatchObject({
        message: expect.stringContaining("Multiple SSM-managed instances"),
      });
    });

    it("rejects when tagKey or tagValue is empty", async () => {
      await expect(
        resolveSsmInstanceByTag({ ...baseInput, tagKey: "" }),
      ).rejects.toBeInstanceOf(SsmDriverError);
      await expect(
        resolveSsmInstanceByTag({ ...baseInput, tagValue: "   " }),
      ).rejects.toBeInstanceOf(SsmDriverError);
    });

    it("ignores offline instances", async () => {
      ssmMock.on(DescribeInstanceInformationCommand).resolves({
        InstanceInformationList: [
          { InstanceId: "i-offline", PingStatus: "ConnectionLost" },
          { InstanceId: "i-online", PingStatus: "Online" },
        ],
      });

      const resolved = await resolveSsmInstanceByTag(baseInput);
      expect(resolved.instanceId).toBe("i-online");
    });

    it("wraps SDK errors with context", async () => {
      ssmMock.on(DescribeInstanceInformationCommand).rejects(new Error("AccessDenied"));
      await expect(resolveSsmInstanceByTag(baseInput)).rejects.toMatchObject({
        message: expect.stringContaining("Failed to query AWS SSM"),
      });
    });

    describe("startStopped", () => {
      const start = { timeoutMs: 2_000, pollMs: 1 };
      const byId = (id: string) => ({ Filters: [{ Key: "InstanceIds", Values: [id] }] });
      const awsError = (name: string, message: string) => Object.assign(new Error(message), { name });
      // SSM lists no stopped instance at all; EC2 is where the plugin finds it.
      const ssmListsNothingForTheTag = () =>
        ssmMock.on(DescribeInstanceInformationCommand, { Filters: [{ Key: "tag:Paperclip", Values: ["runner-prod"] }] }).resolves({
          InstanceInformationList: [],
        });
      const ec2Has = (...instances: Array<[string, string]>) =>
        ec2Mock.on(DescribeInstancesCommand).resolves({
          Reservations: [{ Instances: instances.map(([InstanceId, Name]) => ({ InstanceId, State: { Name: Name as InstanceStateName } })) }],
        });

      beforeEach(() => ec2Mock.reset());

      it("finds the stopped instance by tag in EC2, starts it, and waits until SSM reports it online", async () => {
        ssmListsNothingForTheTag();
        ssmMock
          .on(DescribeInstanceInformationCommand, byId("i-stopped"))
          .resolvesOnce({ InstanceInformationList: [] })
          .resolvesOnce({ InstanceInformationList: [{ InstanceId: "i-stopped", PingStatus: "ConnectionLost" }] })
          .resolves({ InstanceInformationList: [{ InstanceId: "i-stopped", PingStatus: "Online", PlatformType: "Linux" }] });
        ec2Has(["i-stopped", "stopped"]);
        ec2Mock.on(StartInstancesCommand).resolves({
          StartingInstances: [{ InstanceId: "i-stopped", PreviousState: { Name: "stopped" }, CurrentState: { Name: "pending" } }],
        });

        const logged: string[] = [];
        const record = (message: string) => { logged.push(message); };
        setLogger({ info: record, warn: record, error: record, debug: () => {} });
        let resolved;
        try {
          resolved = await resolveSsmInstanceByTag({ ...baseInput, startStopped: start });
        } finally {
          setLogger(null);
        }

        expect(resolved).toMatchObject({ instanceId: "i-stopped", pingStatus: "Online", platformType: "Linux" });
        // Through the host's logger: a worker's stdout is Paperclip's RPC channel, not its log.
        expect(logged).toEqual([
          "[ssm-start] starting i-stopped (tag Paperclip=runner-prod): stopped -> pending",
          "[ssm-start] i-stopped is online in SSM",
        ]);
        expect(ec2Mock.commandCalls(DescribeInstancesCommand)[0].args[0].input).toEqual({
          Filters: [
            { Name: "tag:Paperclip", Values: ["runner-prod"] },
            { Name: "instance-state-name", Values: ["pending", "stopping", "stopped"] },
          ],
        });
        expect(ec2Mock.commandCalls(StartInstancesCommand).map((call) => call.args[0].input)).toEqual([
          { InstanceIds: ["i-stopped"] },
        ]);
      });

      it("never asks EC2 when startStopped is not set", async () => {
        ssmListsNothingForTheTag();
        ec2Has(["i-stopped", "stopped"]);

        await expect(resolveSsmInstanceByTag(baseInput)).rejects.toThrow("No online SSM-managed instance");
        expect(ec2Mock.calls()).toHaveLength(0);
      });

      it("uses an online instance without asking EC2", async () => {
        ssmMock.on(DescribeInstanceInformationCommand).resolves({
          InstanceInformationList: [{ InstanceId: "i-online", PingStatus: "Online" }],
        });

        const resolved = await resolveSsmInstanceByTag({ ...baseInput, startStopped: start });
        expect(resolved.instanceId).toBe("i-online");
        expect(ec2Mock.calls()).toHaveLength(0);
      });

      it("keeps the plain error when EC2 has no offline instance with the tag either", async () => {
        ssmListsNothingForTheTag();
        ec2Mock.on(DescribeInstancesCommand).resolves({ Reservations: [] });

        await expect(resolveSsmInstanceByTag({ ...baseInput, startStopped: start })).rejects.toThrow(
          "No online SSM-managed instance matches tag Paperclip=runner-prod in us-east-1.",
        );
        expect(ec2Mock.commandCalls(StartInstancesCommand)).toHaveLength(0);
      });

      it("starts nothing when several offline instances carry the tag", async () => {
        ssmListsNothingForTheTag();
        ec2Has(["i-aaa", "stopped"], ["i-bbb", "stopping"]);

        await expect(resolveSsmInstanceByTag({ ...baseInput, startStopped: start })).rejects.toThrow(
          /Several EC2 instances with the tag are offline \(i-aaa \(stopped\), i-bbb \(stopping\)\)/,
        );
        expect(ec2Mock.commandCalls(StartInstancesCommand)).toHaveLength(0);
      });

      it("waits out an instance that is still stopping, then starts it", async () => {
        ssmListsNothingForTheTag();
        ssmMock.on(DescribeInstanceInformationCommand, byId("i-stopping")).resolves({
          InstanceInformationList: [{ InstanceId: "i-stopping", PingStatus: "Online" }],
        });
        ec2Has(["i-stopping", "stopping"]);
        ec2Mock
          .on(StartInstancesCommand)
          .rejectsOnce(awsError("IncorrectInstanceState", "The instance 'i-stopping' is not in a state from which it can be started."))
          .resolves({ StartingInstances: [{ InstanceId: "i-stopping", CurrentState: { Name: "pending" } }] });

        const resolved = await resolveSsmInstanceByTag({ ...baseInput, startStopped: start });
        expect(resolved.instanceId).toBe("i-stopping");
        expect(ec2Mock.commandCalls(StartInstancesCommand)).toHaveLength(2);
      });

      it("names ec2:DescribeInstances when the lookup is refused", async () => {
        ssmListsNothingForTheTag();
        ec2Mock.on(DescribeInstancesCommand).rejects(
          awsError("UnauthorizedOperation", "You are not authorized to perform this operation."),
        );

        await expect(resolveSsmInstanceByTag({ ...baseInput, startStopped: start })).rejects.toThrow(
          /looking for a stopped one in EC2 failed: .*Grant the Paperclip host ec2:DescribeInstances, or set startStoppedInstance to false/,
        );
      });

      it("names ec2:StartInstances when starting is refused", async () => {
        ssmListsNothingForTheTag();
        ec2Has(["i-stopped", "stopped"]);
        ec2Mock.on(StartInstancesCommand).rejects(
          awsError("UnauthorizedOperation", "You are not authorized to perform this operation."),
        );

        await expect(resolveSsmInstanceByTag({ ...baseInput, startStopped: start })).rejects.toThrow(
          /i-stopped .* is stopped, and starting it failed: .*Grant the Paperclip host ec2:StartInstances on the instance, or set startStoppedInstance to false/,
        );
      });

      it("reports an instance EC2 no longer knows as terminal", async () => {
        ssmListsNothingForTheTag();
        ec2Has(["i-gone", "stopped"]);
        ec2Mock.on(StartInstancesCommand).rejects(awsError("InvalidInstanceID.NotFound", "The instance ID 'i-gone' does not exist"));

        await expect(resolveSsmInstanceByTag({ ...baseInput, startStopped: start })).rejects.toThrow(SSM_TERMINAL_INSTANCE_HINT);
      });

      it("gives up with a retryable message when SSM never reports the instance online", async () => {
        ssmMock.on(DescribeInstanceInformationCommand).resolves({ InstanceInformationList: [] });
        ec2Has(["i-slow", "pending"]);
        ec2Mock.on(StartInstancesCommand).resolves({ StartingInstances: [{ InstanceId: "i-slow", CurrentState: { Name: "pending" } }] });

        await expect(
          resolveSsmInstanceByTag({ ...baseInput, startStopped: { timeoutMs: 30, pollMs: 5 } }),
        ).rejects.toThrow(/Started i-slow .* hasn't reported it online within 0s\. .*the next attempt picks it up/);
      });
    });
  });

  describe("runSsmCommand", () => {
    it("rejects when SendCommand fails", async () => {
      ssmMock.on(SendCommandCommand).rejects(new Error("AccessDenied"));
      await expect(
        runSsmCommand({
          region: "us-east-1",
          awsProfile: null,
          instanceId: "i-abc123",
          command: "whoami",
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining("Failed to start SSM command"),
      });
    });

    it("rejects when SendCommand returns no CommandId", async () => {
      ssmMock.on(SendCommandCommand).resolves({ Command: {} });
      await expect(
        runSsmCommand({
          region: "us-east-1",
          awsProfile: null,
          instanceId: "i-abc123",
          command: "whoami",
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining("SendCommand returned no CommandId"),
      });
    });

    it("returns stdout/stderr when command succeeds", async () => {
      ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-123" } });
      ssmMock.on(GetCommandInvocationCommand).resolves({
        Status: "Success",
        StandardOutputContent: "ubuntu\n",
        StandardErrorContent: "",
        ResponseCode: 0,
      });

      const result = await runSsmCommand({
        region: "us-east-1",
        awsProfile: null,
        instanceId: "i-abc123",
        command: "whoami",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("ubuntu\n");
      expect(result.stderr).toBe("");
      expect(result.timedOut).toBe(false);
    });

    it("returns exit code when command fails", async () => {
      ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-456" } });
      ssmMock.on(GetCommandInvocationCommand).resolves({
        Status: "Failed",
        StandardOutputContent: "",
        StandardErrorContent: "command not found\n",
        ResponseCode: 127,
      });

      const result = await runSsmCommand({
        region: "us-east-1",
        awsProfile: null,
        instanceId: "i-abc123",
        command: "unknown-command",
      });

      expect(result.exitCode).toBe(127);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("command not found\n");
      expect(result.timedOut).toBe(false);
    });

    it("reports timeout when command times out", async () => {
      ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-789" } });
      ssmMock.on(GetCommandInvocationCommand).resolves({
        Status: "TimedOut",
        StandardOutputContent: "",
        StandardErrorContent: "",
      });

      const result = await runSsmCommand({
        region: "us-east-1",
        awsProfile: null,
        instanceId: "i-abc123",
        command: "sleep 100",
        timeoutMs: 1000,
      });

      expect(result.exitCode).toBeNull();
      expect(result.timedOut).toBe(true);
    });
  });

  describe("result polling", () => {
    it("polls quickly at first, then backs off to the cap", () => {
      const delays = Array.from({ length: 9 }, (_, i) => ssmPollDelayMs(i, 1000));
      expect(delays).toEqual([100, 150, 250, 400, 600, 1000, 1000, 1000, 1000]);
      expect(ssmPollDelayMs(SSM_POLL_DELAYS_MS.length + 5, 3000)).toBe(3000);
      expect(ssmPollDelayMs(5, 500)).toBe(500);
    });

    it("returns a quick command's result after the first short poll, not seconds later", async () => {
      ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-fast" } });
      ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", StandardOutputContent: "", ResponseCode: 0 });
      const started = Date.now();
      const result = await runSsmCommand({ region: "us-east-1", awsProfile: null, instanceId: "i-abc123", command: "true" });
      expect(result.exitCode).toBe(0);
      // The bridge needs several commands per callback inside a 10s budget.
      expect(Date.now() - started).toBeLessThan(600);
      expect(ssmMock.commandCalls(GetCommandInvocationCommand)).toHaveLength(1);
    });

    it("keeps polling a command that is still running", async () => {
      ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-slow" } });
      ssmMock
        .on(GetCommandInvocationCommand)
        .resolvesOnce({ Status: "Pending" })
        .resolvesOnce({ Status: "InProgress" })
        .resolves({ Status: "Success", StandardOutputContent: "done\n", ResponseCode: 0 });
      const result = await runSsmCommand({ region: "us-east-1", awsProfile: null, instanceId: "i-abc123", command: "sleep 1" });
      expect(result.stdout).toBe("done\n");
      expect(ssmMock.commandCalls(GetCommandInvocationCommand)).toHaveLength(3);
    });
  });

  describe("large stdin staged through S3", () => {
    const base = { region: "us-west-2", awsProfile: null, instanceId: "i-abc123", command: "base64 -d > /tmp/out" } as const;
    const big = "x".repeat(S3_STDIN_THRESHOLD_BYTES + 1);

    beforeEach(() => {
      s3Mock.reset();
      s3Mock.on(PutObjectCommand).resolves({});
      s3Mock.on(DeleteObjectCommand).resolves({});
      ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-1" } });
    });

    it("stages large stdin in S3 and runs one command, not one per 32KB", async () => {
      ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", StandardOutputContent: "ok", ResponseCode: 0 });
      const result = await runSsmCommand({ ...base, stdin: big, stdinS3Bucket: "out-bucket" });
      expect(result).toMatchObject({ exitCode: 0, stdout: "ok" });

      const put = s3Mock.commandCalls(PutObjectCommand)[0].args[0].input;
      expect(put.Bucket).toBe("out-bucket");
      expect(put.Key).toMatch(/^ssm-input\//);
      expect(Buffer.from(put.Body as Buffer).toString("utf8")).toBe(big);

      const sends = ssmMock.commandCalls(SendCommandCommand);
      expect(sends).toHaveLength(1);
      const script = sends[0].args[0].input.Parameters!.commands![0];
      expect(script).toContain(`aws s3 cp --only-show-errors --region 'us-west-2' 's3://out-bucket/${put.Key}'`);
      expect(script).toContain("(base64 -d > /tmp/out) <");

      expect(s3Mock.commandCalls(DeleteObjectCommand)[0].args[0].input).toEqual({ Bucket: "out-bucket", Key: put.Key });
    });

    it("falls back to chunked upload on a host without the AWS CLI", async () => {
      ssmMock
        .on(GetCommandInvocationCommand)
        .resolvesOnce({ Status: "Failed", ResponseCode: S3_STDIN_NO_CLI_EXIT })
        .resolves({ Status: "Success", StandardOutputContent: "", ResponseCode: 0 });
      const result = await runSsmCommand({ ...base, stdin: big, stdinS3Bucket: "out-bucket" });
      expect(result.exitCode).toBe(0);
      const scripts = ssmMock.commandCalls(SendCommandCommand).map((c) => c.args[0].input.Parameters!.commands![0]);
      expect(scripts.some((c) => c.startsWith("printf '%s'"))).toBe(true);
      expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
    });

    it("deletes the staged object even when the command fails", async () => {
      ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Failed", ResponseCode: 2 });
      const result = await runSsmCommand({ ...base, stdin: big, stdinS3Bucket: "out-bucket" });
      expect(result.exitCode).toBe(2);
      expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
    });

    it("keeps small stdin, such as bridge control traffic, off S3", async () => {
      ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", StandardOutputContent: "", ResponseCode: 0 });
      await runSsmCommand({ ...base, stdin: "small", stdinS3Bucket: "out-bucket" });
      expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    });

    it("quotes the source, region and temp path for the shell", () => {
      const cmd = buildStagedStdinCommand({ command: "cat", bucket: "b", key: "ssm-input/k", region: "us-west-2", tmpFile: "/tmp/it's" });
      expect(cmd).toContain("'/tmp/it'\\''s'");
      expect(cmd.split("\n")[0]).toBe(`command -v aws >/dev/null 2>&1 || exit ${S3_STDIN_NO_CLI_EXIT}`);
    });
  });

  describe("terminal instance errors", () => {
    it("recognizes the errors that mean retrying can never help", () => {
      // A terminated instance is the case that matters: the bridge retried
      // SendCommand against one ~320 times a minute, exhausting the account's
      // SendCommand quota so that every other SSM call — including the lease
      // acquisition meant to replace it — failed with "Rate exceeded".
      for (const err of [
        Object.assign(new Error("boom"), { name: "InvalidInstanceId" }),
        Object.assign(new Error("boom"), { name: "TargetNotConnected" }),
        new Error("InvalidInstanceId: i-0c884f84979ca2b11 not found"),
        new Error("Instances [[i-123]] not in a valid state for account 1234"),
      ]) {
        expect(isTerminalSsmInstanceError(err), String(err)).toBe(true);
      }
    });

    it("does not treat throttling or transient faults as terminal", () => {
      // Throttling is precisely the case that SHOULD be retried (with backoff),
      // so misclassifying it here would turn a recoverable burst into a hard
      // failure.
      for (const err of [
        Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }),
        new Error("Rate exceeded"),
        new Error("socket hang up"),
        Object.assign(new Error("nope"), { name: "AccessDeniedException" }),
      ]) {
        expect(isTerminalSsmInstanceError(err), String(err)).toBe(false);
      }
    });

    it("marks a terminal SendCommand failure so callers can stop retrying", async () => {
      ssmMock.on(SendCommandCommand).rejects(
        Object.assign(new Error("Instance i-dead not found"), { name: "InvalidInstanceId" }),
      );
      await expect(
        runSsmCommand({ region: "us-east-1", awsProfile: null, instanceId: "i-dead", command: "whoami" }),
      ).rejects.toMatchObject({ message: expect.stringContaining(SSM_TERMINAL_INSTANCE_HINT) });
    });

    it("leaves a throttled failure unmarked so it stays retryable", async () => {
      ssmMock.on(SendCommandCommand).rejects(
        Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }),
      );
      await expect(
        runSsmCommand({ region: "us-east-1", awsProfile: null, instanceId: "i-abc123", command: "whoami" }),
      ).rejects.toMatchObject({
        message: expect.not.stringContaining(SSM_TERMINAL_INSTANCE_HINT),
      });
    });
  });

  describe("output past SSM's 24KB inline cap", () => {
    const base = { region: "us-west-2", awsProfile: null, instanceId: "i-abc123", command: "base64 < state.json" } as const;
    const full = "A".repeat(250_000);

    beforeEach(() => {
      s3Mock.reset();
      ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-1" } });
    });

    it("returns the full stream from S3 when the inline copy reached the cap", async () => {
      ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", ResponseCode: 0, StandardOutputContent: full.slice(0, 24_000) });
      s3Mock.on(GetObjectCommand).callsFake(() => ({ Body: { transformToString: async () => full } }));
      const result = await runSsmCommand({ ...base, overflowS3Bucket: "out-bucket", timeoutMs: 10_000 });
      expect(result.stdout).toBe(full);

      const send = ssmMock.commandCalls(SendCommandCommand)[0].args[0].input;
      expect(send.OutputS3BucketName).toBe("out-bucket");
      expect(send.OutputS3KeyPrefix).toMatch(/^ssm-output\/overflow\//);
      const get = s3Mock.commandCalls(GetObjectCommand)[0].args[0].input;
      expect(get.Key).toBe(`${send.OutputS3KeyPrefix}/cmd-1/i-abc123/awsrunShellScript/0.awsrunShellScript/stdout`);
    });

    it("never touches S3 for output under the cap", async () => {
      ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", ResponseCode: 0, StandardOutputContent: "x".repeat(SSM_INLINE_OVERFLOW_AT - 1) });
      const result = await runSsmCommand({ ...base, overflowS3Bucket: "out-bucket" });
      expect(result.stdout).toHaveLength(SSM_INLINE_OVERFLOW_AT - 1);
      expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
    });

    it("refuses to return cut-off output when the S3 copy is missing", async () => {
      ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", ResponseCode: 0, StandardOutputContent: full.slice(0, 24_000) });
      s3Mock.on(GetObjectCommand).rejects(Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" }));
      await expect(runSsmCommand({ ...base, overflowS3Bucket: "out-bucket" })).rejects.toThrow(/reached the 24KB inline limit but its S3 copy is missing/);
    });

    it("sends no S3 output location without a bucket", async () => {
      ssmMock.on(GetCommandInvocationCommand).resolves({ Status: "Success", ResponseCode: 0, StandardOutputContent: "ok" });
      await runSsmCommand(base);
      const send = ssmMock.commandCalls(SendCommandCommand)[0].args[0].input;
      expect(send.OutputS3BucketName).toBeUndefined();
    });
  });

  describe("runSsmCommand with S3 large-output capture", () => {
    const largeOutputInput = {
      region: "us-east-1",
      awsProfile: null,
      instanceId: "i-abc123",
      command: "claude -p 'do things'",
      largeOutput: true,
      outputS3Bucket: "my-output-bucket",
      // Above the poll interval so the single poll pass suffices; the command
      // itself is mocked, so nothing actually waits this long.
      timeoutMs: 20_000,
    } as const;

    const mockInvocation = (inlineStdout: string, inlineStderr = "") => {
      ssmMock.on(SendCommandCommand).resolves({ Command: { CommandId: "cmd-large" } });
      ssmMock.on(GetCommandInvocationCommand).resolves({
        Status: "Success",
        StandardOutputContent: inlineStdout,
        StandardErrorContent: inlineStderr,
        ResponseCode: 0,
      });
    };

    beforeEach(() => {
      s3Mock.reset();
      mockInvocation("");
    });

    it("prefers the S3 copy over SSM's capped inline copy", async () => {
      mockInvocation("truncated");
      s3Mock.on(GetObjectCommand).callsFake((input: { Key?: string }) => ({
        Body: { transformToString: async () => (input.Key?.endsWith("/stdout") ? "full output\n" : "") },
      }));

      const result = await runSsmCommand({ ...largeOutputInput });

      expect(result.stdout).toBe("full output\n");
    }, 30_000);

    it("treats a missing S3 object as empty output, not a failure", async () => {
      // SSM writes the stderr object only when the command wrote to stderr, so
      // NoSuchKey is the ordinary "nothing on this stream" case.
      const missing = new Error("The specified key does not exist.");
      missing.name = "NoSuchKey";
      s3Mock.on(GetObjectCommand).callsFake((input: { Key?: string }) => {
        if (input.Key?.endsWith("/stdout")) {
          return { Body: { transformToString: async () => "hello\n" } };
        }
        throw missing;
      });

      const result = await runSsmCommand({ ...largeOutputInput });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("hello\n");
      expect(result.stderr).toBe("");
    }, 30_000);

    it("falls back to SSM's inline copy when the S3 copy is unreadable", async () => {
      // The bug this guards: an `s3://`-prefixed bucket name made every read
      // fail, the plugin reported an empty stdout with exit 0, and the caller
      // died parsing "" as JSON — nowhere near the real cause. SSM returns the
      // first 24KB inline regardless of S3 capture, so that answer was always
      // available.
      mockInvocation('{"uploaded":true}\n');
      s3Mock.on(GetObjectCommand).rejects(
        new Error("Bucket name shouldn't contain '/', received 's3://my-output-bucket'"),
      );

      const result = await runSsmCommand({ ...largeOutputInput });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('{"uploaded":true}\n');
    }, 30_000);

    it("refuses to silently truncate when inline is capped and S3 is unreadable", async () => {
      mockInvocation("x".repeat(24_000));
      s3Mock.on(GetObjectCommand).rejects(new Error("Access Denied"));

      await expect(runSsmCommand({ ...largeOutputInput })).rejects.toMatchObject({
        message: expect.stringContaining("exceeds the 24KB inline limit"),
      });
    }, 30_000);
  });
});
