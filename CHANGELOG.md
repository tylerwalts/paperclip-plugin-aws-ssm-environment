# Changelog

## Unreleased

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

## 0.1.0 (unreleased)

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
