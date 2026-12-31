# Minimal AI bastion

One CloudFormation template and one helper script that give
`paperclip-plugin-aws-ssm-environment` a host to run agents on. Deploying it
needs only the AWS CLI. You don't need CDK, Terraform, or Node.

## What it creates

| Resource | Notes |
| --- | --- |
| EC2 instance | Ubuntu 24.04, `t3.large`, 50 GB encrypted gp3, IMDSv2. Tagged `PaperclipAgent=ai-bastion` |
| Security group | Egress only. No inbound ports and no SSH key. All access goes through SSM |
| Instance role | `AmazonSSMManagedInstanceCore`, write access to `ssm-output/` in the bucket, and Bedrock invoke (unless `ClaudeAuth=none`) |
| S3 bucket | Large command output. Objects expire after 14 days |
| `PaperclipHostPolicy` | Managed policy to attach to the Paperclip host's IAM user or role. Scoped to this instance and bucket, plus `ec2:DescribeInstances` and `ec2:StartInstances` so a run can find and start a stopped bastion |

First boot installs git, ripgrep, build tools, Node 24, and the agent CLIs in
`NpmPackages` (default: Claude Code). Agent workspaces live in `/opt/paperclip`.

It also installs a systemd timer, `paperclip-reap-bridges.timer`. Paperclip
starts a callback bridge process for each run and, at the end of the run,
deletes the bridge's directory without stopping it. Every 10 minutes the timer
stops each bridge whose script file is gone, logging to the journal
(`journalctl -t paperclip-reap-bridges`). An instance created before this
timer existed doesn't have it: install it through `connect`.

Rough cost in us-east-1: about $65/month while running (instance, volume, and
public IPv4 address), and about $4/month while stopped.

## Prerequisites (on your machine)

- [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) with
  credentials that can create CloudFormation stacks, EC2, IAM roles and policies, and S3 buckets
- `jq`
- The [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html).
  `connect` needs it here, and the Paperclip host needs it as well

## Usage

```bash
export AWS_PROFILE=my-profile AWS_REGION=us-east-1   # whichever account and region you want

./bastion.sh deploy      # create the stack, wait for bootstrap, print Paperclip settings
./bastion.sh config      # print the Paperclip settings again
./bastion.sh connect     # interactive shell (as ssm-user; `sudo -i` for root)
./bastion.sh connect 'claude --version'
./bastion.sh stop        # stop paying for compute; the workspace is kept (the next run starts it)
./bastion.sh start
./bastion.sh destroy     # delete everything, including the workspace
```

`deploy` with no arguments uses the default VPC and its first default subnet.
To change anything, pass template parameters as `Key=Value`:

```bash
./bastion.sh deploy SubnetId=subnet-0abc AssignPublicIp=false   # private subnet behind NAT
./bastion.sh deploy InstanceType=t3.xlarge VolumeSizeGb=100
./bastion.sh deploy NpmPackages="@anthropic-ai/claude-code @openai/codex @google/gemini-cli"
./bastion.sh deploy ClaudeAuth=none
STACK_NAME=ai-bastion-2 ./bastion.sh deploy TagValue=ai-bastion-2   # a second bastion
```

### Extending it without forking

Three optional parameters let a site add what it needs while still deploying
this template unchanged:

| Parameter | Effect |
| --- | --- |
| `ExtraManagedPolicyArns` | Comma-separated managed policy ARNs added to the instance role. Agents run as root and get all of it. |
| `BootstrapExtensionUrl` | An `s3://` or `https://` script run as root after the base bootstrap, with `WORKSPACE_PATH` and `AWS_REGION` set. For `s3://` the AWS CLI is installed first, and the instance role must be able to read the object (for example through `ExtraManagedPolicyArns`). |
| `OperatorPrincipalArn` | Creates a role that principal may assume, carrying the Paperclip host policy. Use it when Paperclip runs in another account: the plugin's `assumeRoleArn` is the `OperatorRoleArn` output. |

```bash
STACK_NAME=ai-bastion-team ./bastion.sh deploy TagValue=ai-bastion-team \
  ExtraManagedPolicyArns=arn:aws:iam::aws:policy/ReadOnlyAccess \
  BootstrapExtensionUrl=s3://my-assets/bastion/bootstrap.sh \
  OperatorPrincipalArn=arn:aws:iam::111122223333:role/paperclip-task-role
```

Re-running `deploy` updates the stack in place and keeps parameters you don't
pass. The AMI is resolved once, on first deploy, so updates don't replace the
instance. User data runs only on first boot, so changes to `NpmPackages` or
`ClaudeAuth` take effect on a new instance (`destroy` + `deploy`). To change
them on a running instance, use `connect`.

## Claude authentication

- **`ClaudeAuth=bedrock` (default).** The instance role may invoke Bedrock, and
  `/etc/claude-code/managed-settings.json` points Claude Code at Bedrock. The
  box holds no API key. Anthropic models must be enabled for your account in
  the Bedrock console for this region.
- **`ClaudeAuth=none`.** Bring your own auth. For example, set
  `ANTHROPIC_API_KEY` in the Paperclip agent's environment, or run
  `sudo -i claude` once over `connect` and log in.

## Things worth knowing

- **Commands run as root.** SSM `AWS-RunShellScript` runs as root. A small
  `/usr/local/bin/claude` wrapper sets `IS_SANDBOX=1`, because otherwise
  Claude Code refuses `--dangerously-skip-permissions` as root, and it defaults
  `HOME` to `/root`. This host exists to run agents, so give its role only the
  AWS permissions you're comfortable handing to an agent.
- **State lives on the root volume.** `stop` keeps it. `destroy` deletes it.
- **Not ready yet?** `./bastion.sh status` waits for the SSM agent and cloud-init
  and shows any bootstrap error. The full log is `/var/log/cloud-init-output.log`.
- **No default VPC?** Pass `SubnetId=`, `VpcId=` and `AssignPublicIp=` explicitly.
  The subnet must have outbound internet access.

You can also deploy without the script, from the CloudFormation console or
`aws cloudformation deploy --template-file template.yaml --capabilities CAPABILITY_IAM ...`.
You then have to supply `VpcId`, `SubnetId`, and `ImageId` yourself. The
Ubuntu AMI ID is published at the SSM parameter
`/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id`.
