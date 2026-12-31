# paperclip-plugin-aws-ssm-environment

[![CI](https://github.com/tylerwalts/paperclip-plugin-aws-ssm-environment/actions/workflows/ci.yml/badge.svg)](https://github.com/tylerwalts/paperclip-plugin-aws-ssm-environment/actions/workflows/ci.yml)
[![Nightly SDK compat](https://github.com/tylerwalts/paperclip-plugin-aws-ssm-environment/actions/workflows/nightly-compat.yml/badge.svg)](https://github.com/tylerwalts/paperclip-plugin-aws-ssm-environment/actions/workflows/nightly-compat.yml)

Paperclip sandbox provider that runs agents on a persistent EC2 or SSM hybrid
instance through AWS Systems Manager. No inbound SSH. No open ports. No SSH
keys.

The plugin resolves the target instance by EC2 tag. It runs each agent command
through SSM `SendCommand` (`AWS-RunShellScript`). Paperclip does not create,
stop, or terminate the instance. You own its lifecycle. If the instance is
stopped when a run starts, the plugin starts it (see
[Stopped instances](#stopped-instances)).

## Why use this

- **Network access.** Agents run inside your VPC. They reach private
  databases, internal APIs, and VPC-only services. A laptop or third-party
  sandbox cannot.
- **Access control and audit.** IAM controls access. The security group can be
  egress-only. CloudTrail records every agent command as an SSM `SendCommand`.
- **Persistent host.** Toolchains, caches, and workspaces persist between
  runs. The target can be an existing EC2 instance or an on-prem host
  registered through SSM hybrid activation.
- **Resource-intensive tools.** Size the instance for the workload. Agents can
  run builds, test suites, containers, or GPU jobs that exceed a laptop or a
  hosted sandbox.
- **Shared host with developers.** A human developer can work on the same
  instance through SSM Session Manager. The developer and the agents share
  files, toolchains, and running services. Use this for pairing, review, or
  handoff between agent and human.
- **Standard plugin.** No Paperclip fork is required. Nightly CI tests against
  the SDK's `latest` and `canary` releases.

## Compatibility

| Component | Supported | Notes |
| --- | --- | --- |
| Paperclip, self-hosted | Yes | Install from a local path |
| Paperclip, cloud-managed | No | Policy blocks external plugin installs |
| Target: EC2 | Yes | |
| Target: SSM hybrid activation | Yes | On-prem or other-cloud hosts |
| Target: Windows | No | Commands run through `AWS-RunShellScript` (bash) |
| Adapters | Yes | `claude_local`, `codex_local`, `gemini_local`, `opencode_local`, `pi_local`, `cursor`, `acpx_local` |

## Quick start

The plugin needs a target host. [`infra/ai-bastion`](infra/ai-bastion)
provides a reference host. It is one CloudFormation template that creates:

- An SSM-only Ubuntu instance
- An S3 bucket for command output
- An IAM policy for the Paperclip host

Deployment requires only the AWS CLI. If you already have a target instance,
go to [Setup](#setup).

### Option A: Agent-assisted setup

Paste this prompt into Claude Code or any agent that can run shell commands
(Codex, Gemini CLI). Run it from a directory where the agent can clone the
repo.

````text
Set up the paperclip-plugin-aws-ssm-environment plugin for me, including the
AI bastion host it runs agents on.

1. Clone https://github.com/tylerwalts/paperclip-plugin-aws-ssm-environment
   (or use the current directory if it is already that repo). Read README.md
   and infra/ai-bastion/README.md. Those are the runbook. Follow them rather
   than improvising.
2. Check prerequisites: AWS CLI v2, jq, session-manager-plugin, Node.js and
   the paperclipai CLI. Tell me what's missing and how to install it. Don't
   install system packages without asking.
3. Ask me which AWS profile and region to use. Confirm the credentials work
   with `aws sts get-caller-identity`. If they're expired (for example SSO),
   ask me to log in myself. Don't try to handle credentials for me.
4. Show me what `infra/ai-bastion/bastion.sh deploy` will create, including
   the rough monthly cost and any parameter overrides you suggest (subnet,
   instance type, ClaudeAuth, NpmPackages). Wait for my go-ahead, then run it.
   It takes several minutes.
5. Ask which IAM user or role the Paperclip host's AWS credentials belong to,
   and attach the PaperclipHostPolicyArn from the deploy output to it. Get my
   confirmation before changing IAM.
6. Build and install the plugin (`npm install && npm run build && paperclipai
   plugin install "$PWD"`) if Paperclip runs on this machine. Otherwise, tell
   me the commands to run on the Paperclip host.
7. Finish with the exact values for Company -> Environments -> New -> AWS SSM
   (from `bastion.sh config`), and remind me to click "Test connection".

If any step fails, stop, show me the error, and propose a fix. Don't work
around it silently.
````

### Option B: Manual setup

1. Deploy the reference host:

   ```bash
   git clone https://github.com/tylerwalts/paperclip-plugin-aws-ssm-environment
   cd paperclip-plugin-aws-ssm-environment
   export AWS_PROFILE=my-profile AWS_REGION=us-east-1
   ./infra/ai-bastion/bastion.sh deploy
   ```

   `deploy` waits for instance bootstrap to complete. It then prints:
   - The values for the Paperclip environment form.
   - `PaperclipHostPolicyArn`, the policy to attach to the Paperclip host's
     credentials.

2. Attach `PaperclipHostPolicyArn` to the IAM user or role that the Paperclip
   host uses.
3. Go to [Setup](#setup), step 2. Skip step 1. Skip the IAM policy in step 2;
   the stack's policy replaces it.

To print the form values again, run `./infra/ai-bastion/bastion.sh config`.

## Setup

### 1. Prepare the target instance

Skip this step if you deployed `infra/ai-bastion`.

Requirements:

- [ ] The SSM agent is running. The instance shows **Online** in Systems
      Manager Fleet Manager.
- [ ] The instance profile includes the `AmazonSSMManagedInstanceCore` managed
      policy.
- [ ] The instance has a tag that matches only this instance. Example:
      `PaperclipAgent=ai-bastion`.
- [ ] The agent CLIs for your adapters (for example `claude`) are installed
      for the target user.
- [ ] The workspace path (for example `/home/ubuntu/paperclip`) exists, or the
      target user can create it.
- [ ] Recommended: the instance role has `s3:PutObject` on the output bucket's `ssm-output/*` and `ssm-sync/*`, and `s3:GetObject` on `ssm-input/*` (required for remote agent runs; see "File sync").
      See [Large command output](#large-command-output).

### 2. Prepare the Paperclip host

Requirements:

- [ ] AWS credentials for the user that runs the Paperclip daemon. Use the
      default credential chain or a named profile in `~/.aws/credentials`.
      See [Credential errors](#troubleshooting) before you use environment
      variables.
- [ ] The [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)
      (`session-manager-plugin`) is on the daemon's `PATH`.

Attach this IAM policy to the Paperclip host's credentials:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "ssm:DescribeInstanceInformation",
        "ssm:SendCommand",
        "ssm:GetCommandInvocation",
        "ssm:StartSession",
        "ssm:TerminateSession"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "ec2:DescribeInstances",
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "ec2:StartInstances",
      "Resource": "arn:aws:ec2:YOUR-REGION:YOUR-ACCOUNT:instance/YOUR-INSTANCE-ID"
    },
    {
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::YOUR-OUTPUT-BUCKET/ssm-output/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::YOUR-OUTPUT-BUCKET/ssm-input/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::YOUR-OUTPUT-BUCKET/ssm-sync/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::YOUR-OUTPUT-BUCKET"
    }
  ]
}
```

- Replace `YOUR-OUTPUT-BUCKET` with the `outputS3Bucket` value.
- The two `ec2:` statements are only for [stopped instances](#stopped-instances).
  Leave them out, and set `startStoppedInstance` to `false`, if Paperclip must
  never start the instance.
- If you do not set `outputS3Bucket`, remove the three S3 statements.
- `s3:ListBucket` makes a missing object return 404 instead of 403. Without
  it, the plugin cannot tell a missing object from a permissions error.

### 3. Install the plugin

Run on the Paperclip host. If you already cloned the repo in Option B, skip
the first two lines.

```bash
git clone https://github.com/tylerwalts/paperclip-plugin-aws-ssm-environment
cd paperclip-plugin-aws-ssm-environment
npm install && npm run build
paperclipai plugin install "$PWD"
```

### 4. Create the environment

1. Go to **Company → Environments → New**.
2. Select the **AWS SSM (Session Manager)** provider.
3. Complete the form:

   | Field | Required | Description |
   | --- | --- | --- |
   | `region` | Yes | Region where the instance is registered. Example: `us-east-1`. |
   | `tagKey` / `tagValue` | Yes | Tag that matches exactly one Online instance. |
   | `remoteWorkspacePath` | Yes | Directory on the instance for agent workspaces. |
   | `awsProfile` | No | Named profile on the Paperclip host. Empty: default credential chain. |
   | `assumeRoleArn` | No | IAM role to assume for every AWS call, usually in another account. `awsProfile` (or the default chain) supplies the source credentials. See [Cross-account hosts](#cross-account-hosts). |
   | `outputS3Bucket` | No | Bucket for large-output capture. Advanced. |
   | `largeOutputTimeoutThresholdMs` | No | Commands with a longer timeout use S3 capture. Default: `300000`. Advanced. |
   | `reuseLease` | No | Reuse leases across runs. Default: `true`. Advanced. |

4. Click **Test connection**. The probe:
   - Verifies that `session-manager-plugin` is installed.
   - Resolves the instance by tag.
   - Creates and verifies the workspace path on the instance.

## Cross-account hosts

A Paperclip host in one account can drive a bastion in another. Set
`assumeRoleArn` to a role in the bastion's account that trusts the Paperclip
host's credentials and carries the host policy from [Setup](#setup).

The reference bastion creates that role when you deploy it with
`OperatorPrincipalArn` set to the Paperclip host's role ARN.
`bastion.sh config` then prints the `assumeRoleArn` value. The Paperclip host
needs only `sts:AssumeRole` on it.

## Stopped instances

When a lease is acquired or resumed (or **Test connection** runs) and no
instance with the tag is online in SSM, the plugin looks in EC2 for an instance
with the tag that is stopped, stopping or still booting. SSM doesn't list a
stopped instance at all. If there is exactly one, the plugin starts it and
waits for SSM to report it online. That usually takes under two
minutes, and the run then proceeds as usual. So you can stop an idle instance
to save cost without breaking the next run.

- It needs `ec2:DescribeInstances` (EC2 allows it only on `"*"`) and
  `ec2:StartInstances` on the instance. Without them the run fails with an
  error that names the missing permission. The plugin never stops or terminates an
  instance.
- An instance that is still stopping is started once it has stopped.
- With several offline instances on the tag, none is started.
- The plugin declares a 5-minute acquire timeout (`defaultAcquireTimeoutMs`)
  so the wait fits. If Paperclip gives up first, its retry finds the instance
  already starting.
- Set `startStoppedInstance` to `false` to fail instead, as before.

## Large command output

SSM `GetCommandInvocation` returns a maximum of **24 KB** per stream (stdout
and stderr). Output beyond 24 KB is lost unless S3 capture is configured.

S3 capture operates as follows:

- Long commands: with `outputS3Bucket` set and a command timeout greater than
  `largeOutputTimeoutThresholdMs`, the instance writes full output to
  `s3://<bucket>/ssm-output/…` and the plugin always reads it from there.
- Every other command (except the callback bridge's small control messages)
  also has SSM write its output to `ssm-output/overflow/…`. The plugin reads
  that copy only when a stream reaches the 24 KB cap, so short commands that
  print a lot (Paperclip reads runner state files as base64) come back whole.
  If that copy is missing, the command fails rather than returning cut-off
  output.

Required permissions:

| Principal | Actions | Resource |
| --- | --- | --- |
| Instance role | `s3:PutObject` | `<bucket>/ssm-output/*` |
| Paperclip host | `s3:GetObject` | `<bucket>/ssm-output/*` |
| Paperclip host | `s3:ListBucket` | `<bucket>` |

## Large stdin

SSM Run Command has no stdin, so the plugin writes stdin to a file on the
host first. Without a bucket, that takes one `SendCommand` per 32 KB chunk.
Paperclip hands an environment up to 96 MB of file data as one command's stdin
(its runner and workspace uploads), which at that rate takes tens of minutes and
fails Paperclip's 330 s limit per command:
`RPC call "environmentExecute" timed out after 330000ms`.

When `outputS3Bucket` is set, stdin over 64 KB goes through S3 instead:

- The plugin uploads it to `s3://<bucket>/ssm-input/<id>`.
- One command on the host fetches it with `aws s3 cp` and feeds it to the real
  command, so no credentials appear in SSM's command history.
- The plugin deletes the object afterwards. The template's bucket also expires
  `ssm-input/` after a day, for anything a crashed host left behind.
- A host without the AWS CLI falls back to the chunked upload. The template
  installs the CLI.

Required permissions:

| Principal | Actions | Resource |
| --- | --- | --- |
| Instance role | `s3:GetObject` | `<bucket>/ssm-input/*` |
| Paperclip host | `s3:PutObject`, `s3:DeleteObject` | `<bucket>/ssm-input/*` |

## File sync

Paperclip moves files to and from a remote host through two plugin hooks,
`environmentSyncIn` and `environmentSyncOut`: its runner provider pack (which
it stages before every remote agent run, and only through these hooks), the
agent's workspace and assets on the way in, and results on the way out.

With `outputS3Bucket` set, each mapping moves as one tar archive:

- In: the plugin tars the files on the Paperclip host, uploads the archive and
  the script that unpacks it under `ssm-input/sync/`, and runs one command that
  fetches both with `aws s3 cp` and extracts into the workspace.
- Out: one command tars the files on the instance and uploads the archive to
  `ssm-sync/`; the plugin downloads it, checks every member, extracts it, and
  deletes the object. `ssm-sync/` objects expire after a day.
- Every path on the instance must stay inside the workspace (`remoteCwd`). The
  plugin checks this on the Paperclip host and again on the instance, through
  `realpath` and a pinned `/proc/self/fd` handle, so a symlink cannot redirect a
  write. Files with a mode (secrets) get it before they appear at their path.

Without `outputS3Bucket`, leases are marked `nativeFileSyncUnsupported` and
Paperclip uses its slower base64 fallback, which cannot stage a provider pack:
remote agent runs need the bucket.

Required permissions, on top of "Large stdin":

| Principal | Actions | Resource |
| --- | --- | --- |
| Instance role | `s3:PutObject` | `<bucket>/ssm-sync/*` |
| Paperclip host | `s3:GetObject`, `s3:DeleteObject` | `<bucket>/ssm-sync/*` |

## Troubleshooting

| Symptom | Cause | Action |
| --- | --- | --- |
| `session-manager-plugin is not installed or not on PATH` | The plugin is missing on the Paperclip host. | Install it on the Paperclip host, not the target. Confirm it is on the daemon's `PATH`. |
| `No online SSM-managed instance matches tag …` | Wrong tag or region, or the instance is offline. | Check the tag and region. Confirm the instance shows **Online** in Fleet Manager. |
| `Multiple SSM-managed instances match tag …` | The tag matches more than one instance. | Change `tagValue` so it matches one instance. |
| Output stops at 24 KB | S3 capture is not configured. | Set `outputS3Bucket`. See [Large command output](#large-command-output). |
| Credential errors from the worker | The worker cannot see the daemon's credentials. | See below. |

**Credential errors.** Plugin workers run with a stripped environment:

- Credentials resolve from the daemon user's home directory (`~/.aws`).
- `AWS_*` environment variables set on the server process are not visible to
  the worker.
- Use a named `awsProfile`.

Platform notes:

- **EC2:** No action required. The default chain reaches the instance profile
  through IMDS.
- **ECS/Fargate:** The task role is reachable only through
  `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`. The worker does not see this
  variable. To fix:
  1. In the container entrypoint, write an AWS profile with a
     `credential_process` that fetches `http://169.254.170.2<relative URI>`.
     Write the URI value into the profile at boot. Use absolute paths; the
     worker has no `PATH`.
  2. Set `awsProfile` to that profile name.

## SDK compatibility

The Paperclip plugin SDK changes often. A nightly workflow runs the full
verify gate against the `latest` and `canary` dist-tags of
`@paperclipai/plugin-sdk`. On failure, it opens an issue with the `compat`
label.

A failed nightly run does not break installed copies. An installed plugin
continues to work with the SDK version it was built against. See
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Development

```bash
npm install
npm run dev        # esbuild watch → dist/
npm test           # vitest (SDK environment harness + AWS client mocks)
npm run verify     # typecheck + test + build + manifest contract check
```

The driver declares `kind: "sandbox_provider"`. This is intentional: it is the
only plugin driver kind with UI discovery and run-execution wiring in the host.
[MIGRATION_PLAN.md](MIGRATION_PLAN.md) documents the design and the original
core-feature migration.

## Contributing

Issues and pull requests are welcome.

## License

[MIT](LICENSE)
