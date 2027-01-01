# Changelog

## Unreleased

## 0.4.1 (2026-12-31)

- The driver's own messages now reach Paperclip's server log. They went through
  `console.info`, but a plugin worker's stdout is Paperclip's JSON-RPC channel,
  so lines such as `[ssm-start] starting i-… : stopped -> pending` never
  appeared. They now go through `ctx.logger` (logged as `[plugin] …`), and to
  stderr before `setup` runs. The per-command `[ssm-largeOutput] activated`
  line is now debug level, since it fired on every large command.

## 0.4.0 (2026-12-30)

- Upgrading: grant the Paperclip host `ec2:DescribeInstances` (on `"*"`, the
  only resource EC2 allows for it) and `ec2:StartInstances` on the instance;
  the reference bastion's `PaperclipHostPolicy` now does. Without them, a run
  against a stopped instance fails with an error naming the missing
  permission. New dependency: `@aws-sdk/client-ec2`.
- A stopped instance no longer fails the run. When no instance with the tag is
  online in SSM, acquire, resume and probe look in EC2 for one with the tag
  that is stopped, stopping or booting (SSM doesn't list a stopped instance).
  If there is exactly one, they start it and wait up to 4 minutes for SSM to
  report it online. The manifest declares `defaultAcquireTimeoutMs: 300000`, since
  Paperclip's default 30 s plugin RPC deadline is too short for a boot. On by
  default; `startStoppedInstance: false` restores the old error.
- Reference bastion: `bastion.sh status` fails at once on a stopped instance
  instead of waiting 10 minutes for it to come online, and `deploy` no longer
  waits on one: a stopped bastion stays stopped through a stack update.

## 0.3.2 (2026-12-30)

- Reference bastion: a systemd timer stops orphaned callback bridges. Paperclip
  starts a `paperclip-bridge-server.mjs` process for each run and, at the end
  of the run, deletes its directory without stopping it, so a long-lived host
  gained one idle node process per run (18 after a day of runs). Every 10
  minutes `paperclip-reap-bridges` stops each bridge whose script file is gone;
  a live bridge's script still exists. New instances only; on an existing one,
  install it through `connect`. Updating an existing stack changes the
  instance's user data, which stops and starts the instance (the disk is kept)
  but does not rerun the bootstrap.

## 0.3.1 (2026-12-30)

- Output past SSM's 24 KB inline cap is no longer cut off for short commands.
  With `outputS3Bucket` set, every command except the callback bridge's control
  messages also has SSM write its output to `ssm-output/overflow/`, and the
  plugin reads that copy when a stream reaches the cap (missing copy: an error,
  never truncated output). Paperclip reads runner state files as base64 on
  stdout under a 10 s timeout, below `largeOutputTimeoutThresholdMs`; a 185 KB
  session state came back as its first 24,000 characters and failed remote runs
  with `runner_harness_state_mismatch: provider_state_unreadable`. No new
  permissions: it uses the existing `ssm-output/*` grants.

## 0.3.0 (2026-12-29)

- Upgrading: native file sync needs `outputS3Bucket`, plus two more grants:
  the instance role `s3:PutObject` on `<bucket>/ssm-sync/*`, and the Paperclip
  host `s3:GetObject` and `s3:DeleteObject` on the same prefix (see README,
  "File sync"). The host's existing `ssm-input/*` grants cover the upload side.
  With the bucket set but these grants missing, file sync fails; only leases
  without a bucket fall back to Paperclip's base64 transfer.
- Native file sync: the plugin implements `onEnvironmentSyncIn` and
  `onEnvironmentSyncOut`. Paperclip stages its runner provider pack on a remote
  host only through these hooks, so every remote agent run failed with
  `runner_remote_provider_artifact_incompatible: this remote transport cannot
  stage a provider pack`. Each mapping moves as one tar archive through the
  output bucket around a single `SendCommand`; the scripts and their security
  checks (workspace confinement through `realpath` and `/proc/self/fd`, modes
  applied before rename, member checks on returned archives) are ported from
  Paperclip's Kubernetes provider. Leases without `outputS3Bucket` set
  `nativeFileSyncUnsupported`, which keeps Paperclip on its base64 fallback.
- `infra/ai-bastion`: the instance role may write `ssm-sync/*`, the host policy
  may read and delete it, and `ssm-sync/` objects expire after a day. IAM and
  lifecycle only: updating a stack does not restart the instance.

## 0.2.0 (2026-12-29)

- Upgrading: if you set `outputS3Bucket`, grant the Paperclip host
  `s3:PutObject` and `s3:DeleteObject` on `<bucket>/ssm-input/*`, and the
  instance role `s3:GetObject` on the same prefix (see README, "Large stdin").
  Without them, commands with large stdin fail instead of falling back.

- Stdin over 64 KB goes through the output bucket (`ssm-input/`) when
  `outputS3Bucket` is set: the plugin uploads it and one command fetches it
  with `aws s3 cp`, instead of one `SendCommand` per 32 KB chunk. Paperclip's
  runner and workspace uploads (up to 96 MB per command) took tens of minutes
  that way and failed with `RPC call "environmentExecute" timed out after
  330000ms`. Hosts without the AWS CLI fall back to the chunked upload.
- `infra/ai-bastion`: always installs AWS CLI v2; the instance role may read
  `ssm-input/*` and the host policy may write and delete it; `ssm-input/`
  objects expire after a day. Updating an existing stack changes the instance's
  user data, which stops and starts the instance (the disk is kept).

## 0.1.0 (2026-12-29)

- Initial release: AWS SSM environment driver as a Paperclip plugin
  (`kind: "sandbox_provider"`, driverKey `aws-ssm`), ported from the
  `feature/aws-ssm-environment-driver` core fork.
- Tag-based instance resolution, SendCommand execution with env/cwd/stdin
  support, base64-chunked stdin upload, S3 large-output capture, reusable
  leases, end-to-end connection probe.
- Changes vs the core driver: S3 output bucket moves from a host env var into
  driver config (`outputS3Bucket`); the large-output heuristic is now a plain
  timeout threshold (`largeOutputTimeoutThresholdMs`) instead of sniffing for
  Claude CLI invocations; `awsProfile` is recorded in lease metadata (fixes a
  latent core bug where execute-time profile lookup always missed); lease
  resume is supported.
- `infra/ai-bastion`: minimal CloudFormation bastion (SSM-only Ubuntu host,
  output bucket, scoped Paperclip host policy) plus `bastion.sh` to deploy and
  operate it, and an agent-assisted setup prompt in the README.
- Command results are polled quickly at first (100, 150, 250, 400, 600 ms, then
  every 1 s; 3 s for large-output commands) instead of after a fixed 2-3 s wait.
  Every command used to cost at least 2 s even when it finished in
  milliseconds, so Paperclip's sandbox callback bridge, which needs several
  commands per callback, timed out and remote agent runs failed with "Sandbox
  callback bridge process request ... timed out after 10000ms" and "Sandbox
  bridge control command timed out after 15000ms". A command now returns in
  about one SSM round trip (~0.5-0.8 s).
- `assumeRoleArn` (optional): every AWS call first assumes this role, with
  `awsProfile` or the default chain as the source credentials. One Paperclip
  host can then drive bastions in other accounts. Credentials are cached per
  region, profile and role, so STS is not called per command.
- `infra/ai-bastion`: optional `ExtraManagedPolicyArns`,
  `BootstrapExtensionUrl` and `OperatorPrincipalArn` parameters. They add
  policies to the instance role, run a site-specific script after the base
  bootstrap, and create a cross-account operator role. All default to empty,
  so existing stacks are unchanged. `bastion.sh config` prints `assumeRoleArn`
  when the stack has an operator role.
