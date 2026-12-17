# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Running a subset of tests

```bash
npx vitest run src/__tests__/plugin.test.ts            # one file
npx vitest run -t "bridge idle backoff"                # by test name
```

`ssm-client.test.ts` is slow (~40s): `runSsmCommand` uses real timers to poll `GetCommandInvocation`, so each test waits out at least one ~2s poll, and the S3 large-output tests wait ~9s.

## How a command reaches the instance

The worker never opens an interactive session to run commands. Everything goes through SSM `SendCommand` (`AWS-RunShellScript`) followed by polling `GetCommandInvocation`:

1. `onEnvironmentAcquireLease` / `onEnvironmentResumeLease` (`src/plugin.ts`) resolve the instance by tag (`DescribeInstanceInformation`) and run `mkdir -p && pwd` to verify the workspace. The instance ID, region, profile and `remoteCwd` go into lease metadata. `providerLeaseId` is `ssm://<region>/<instanceId><remoteCwd>`.
2. `onEnvironmentExecute` reads lease metadata, not config, to find the instance. It builds one shell string: `cd <cwd> && export K='v'; ... <script>`. A bare `sh|bash -c <body>` with exactly two args is inlined. Anything else, including `sh -c <body> <$0> <args…>`, is invoked with each arg quoted through `shellQuoteForSsm`.
3. `runSsmCommand` (`src/ssm-client.ts`) picks one of three paths:
   - **inline**: a single SendCommand. Output is capped at 24 KB per stream.
   - **stdin**: `AWS-RunShellScript` has no stdin. The data is base64-chunked (32 KB) into a temp file through repeated SendCommands, then redirected into the command.
   - **large output**: when `outputS3Bucket` is set and the timeout exceeds `largeOutputTimeoutThresholdMs`, the script (and stdin) are uploaded to files, executed with `OutputS3BucketName`, and stdout/stderr are read back from S3. This path falls back to SSM's inline copy and refuses to truncate silently.

Every SendCommand counts against the account's Run Command quota, and that constraint shapes most of the non-obvious code here. Paperclip's sandbox callback bridge polls continuously for the whole run, and it tags those commands with `PAPERCLIP_SANDBOX_EXEC_CHANNEL=bridge`. For that traffic, `plugin.ts`:
- forces the inline path,
- caps the timeout at 60s,
- applies per-lease idle backoff (`src/bridge-idle-backoff.ts`).

The SSM and S3 clients use adaptive retry, and `isTerminalSsmInstanceError` marks errors that mean the instance is gone so callers stop retrying. Before you add SendCommands to a hot path, check how often that path runs.

`startSsmSession` (`session-manager-plugin` subprocess) and `assertSsmCliAvailable` are the only places that shell out. Both use `subprocessEnv()`, which rebuilds `HOME`/`PATH` because the worker's env is stripped.

## Config lives in two places

The JSON Schema in `src/manifest.ts` drives the host UI form and the manifest contract check. The zod schema in `src/config.ts` validates and normalizes config at runtime: it trims values, turns empty strings into `null`, and strips `s3://` from `outputS3Bucket`. Change both together. The zod schema must stay `.passthrough()` for the same reason the manifest needs `additionalProperties: true`.

## SDK compatibility

`@paperclipai/plugin-sdk` and `@paperclipai/shared` are pinned through the lockfile. The `nightly-compat.yml` workflow re-runs verify against the SDK's `latest` and `canary` dist-tags and opens `compat`-labeled issues when either fails (see `docs/COMPATIBILITY.md`). When fixing a red `latest`, bump the pins in the same PR. Host constants that the plugin mirrors instead of importing, such as the bridge channel env var, are duplicated in `plugin.ts` on purpose: the plugin builds against the SDK alone.

`MIGRATION_PLAN.md` explains why the driver is a `sandbox_provider` and lists the host-side code paths it relies on. Its `file:line` references point into a separate Paperclip checkout.

## Reference bastion (`infra/ai-bastion`)

A plain CloudFormation template plus `bastion.sh`, deliberately kept to the AWS CLI alone (no CDK/Terraform/Node). The README's agent-setup prompt treats `infra/ai-bastion/README.md` as its runbook, so keep the two in step. It isn't covered by `npm run verify`; check changes with `uvx cfn-lint infra/ai-bastion/template.yaml` and `shellcheck infra/ai-bastion/bastion.sh`. User data sits inside a YAML block scalar, so heredoc bodies and terminators have to start at the block's base indent.
