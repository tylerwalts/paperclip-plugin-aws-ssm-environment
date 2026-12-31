#!/usr/bin/env bash
# Deploy and operate the minimal AI bastion defined in template.yaml.
#
#   ./bastion.sh deploy [Key=Value ...]   create or update the stack, wait for bootstrap
#   ./bastion.sh status                   wait until the instance finished bootstrapping
#   ./bastion.sh config                   print the Paperclip environment settings
#   ./bastion.sh connect [command]        interactive shell, or run one command
#   ./bastion.sh stop | start             stop the instance to save cost, or start it again
#   ./bastion.sh destroy                  delete the stack and its output bucket
#
# Honours AWS_PROFILE and AWS_REGION. STACK_NAME defaults to ai-bastion.
# Key=Value arguments to deploy override template parameters, e.g.
#   ./bastion.sh deploy InstanceType=t3.xlarge ClaudeAuth=none
#   ./bastion.sh deploy SubnetId=subnet-0abc AssignPublicIp=false
set -euo pipefail

STACK_NAME="${STACK_NAME:-ai-bastion}"
TEMPLATE="$(cd "$(dirname "$0")" && pwd)/template.yaml"
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region 2>/dev/null || true)}}"
[ -n "$REGION" ] || { echo "Set AWS_REGION (or a default region in your AWS profile)." >&2; exit 1; }

aws_() { aws --region "$REGION" "$@"; }
die() { echo "error: $*" >&2; exit 1; }

output() {
  aws_ cloudformation describe-stacks --stack-name "$STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

stack_status() {
  aws_ cloudformation describe-stacks --stack-name "$STACK_NAME" \
    --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo NONE
}

# Runs a shell command on the instance over SSM and prints its stdout.
run_remote() {
  local instance_id="$1" command="$2" timeout="${3:-600}" command_id status
  command_id="$(aws_ ssm send-command --instance-ids "$instance_id" \
    --document-name AWS-RunShellScript \
    --parameters "$(jq -cn --arg c "$command" --arg t "$timeout" '{commands: [$c], executionTimeout: [$t]}')" \
    --query Command.CommandId --output text)"
  while :; do
    sleep 5
    status="$(aws_ ssm get-command-invocation --command-id "$command_id" --instance-id "$instance_id" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Pending|InProgress|Delayed) ;;
      *) break ;;
    esac
  done
  aws_ ssm get-command-invocation --command-id "$command_id" --instance-id "$instance_id" \
    --query StandardOutputContent --output text
  [ "$status" = Success ] || {
    aws_ ssm get-command-invocation --command-id "$command_id" --instance-id "$instance_id" \
      --query StandardErrorContent --output text >&2
    die "remote command finished with status $status"
  }
}

cmd_deploy() {
  local overrides=("$@") status
  status="$(stack_status)"
  case "$status" in
    ROLLBACK_COMPLETE) die "stack $STACK_NAME failed to create; run '$0 destroy' and deploy again" ;;
    NONE)
      # First deploy: fill in network and AMI defaults unless the caller passed them.
      local args=" ${overrides[*]-} " vpc subnet public
      if [[ "$args" != *" SubnetId="* ]]; then
        vpc="$(aws_ ec2 describe-vpcs --filters Name=is-default,Values=true \
          --query 'Vpcs[0].VpcId' --output text)"
        [ "$vpc" != None ] || die "no default VPC in $REGION; pass SubnetId=... VpcId=... AssignPublicIp=..."
        subnet="$(aws_ ec2 describe-subnets --filters Name=vpc-id,Values="$vpc" Name=default-for-az,Values=true \
          --query 'Subnets[0].SubnetId' --output text)"
        overrides+=("SubnetId=$subnet")
      else
        subnet="$(printf '%s\n' "${overrides[@]}" | sed -n 's/^SubnetId=//p')"
      fi
      if [[ "$args" != *" VpcId="* ]]; then
        overrides+=("VpcId=$(aws_ ec2 describe-subnets --subnet-ids "$subnet" --query 'Subnets[0].VpcId' --output text)")
      fi
      if [[ "$args" != *" AssignPublicIp="* ]]; then
        public="$(aws_ ec2 describe-subnets --subnet-ids "$subnet" --query 'Subnets[0].MapPublicIpOnLaunch' --output text)"
        overrides+=("AssignPublicIp=$(echo "$public" | tr '[:upper:]' '[:lower:]')")
      fi
      if [[ "$args" != *" ImageId="* ]]; then
        overrides+=("ImageId=$(aws_ ssm get-parameter \
          --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
          --query Parameter.Value --output text)")
      fi
      ;;
  esac

  echo "Deploying stack $STACK_NAME in $REGION..."
  aws_ cloudformation deploy --stack-name "$STACK_NAME" --template-file "$TEMPLATE" \
    --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset \
    ${overrides[@]+--parameter-overrides "${overrides[@]}"}

  # A stopped bastion stays stopped through an update; the next run starts it.
  if [ "$(instance_state)" = stopped ]; then
    echo "$(output InstanceId) is stopped, so not waiting for it. '$0 start' or the next Paperclip run starts it."
  else
    cmd_status
  fi
  cmd_config
}

instance_state() {
  aws_ ec2 describe-instances --instance-ids "$(output InstanceId)" \
    --query 'Reservations[0].Instances[0].State.Name' --output text
}

cmd_status() {
  local instance_id ping="" state
  instance_id="$(output InstanceId)"
  # Fail fast: a stopped instance never comes online by waiting.
  state="$(instance_state)"
  case "$state" in
    stopped|stopping) die "$instance_id is $state. Run '$0 start', or let the next Paperclip run start it." ;;
  esac
  echo "Waiting for $instance_id to come online in SSM..."
  for _ in $(seq 60); do
    ping="$(aws_ ssm describe-instance-information --filters Key=InstanceIds,Values="$instance_id" \
      --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || true)"
    [ "$ping" = Online ] && break
    sleep 10
  done
  [ "$ping" = Online ] || die "instance never came online in SSM; check that the subnet has outbound internet access"

  echo "Waiting for bootstrap to finish (a few minutes on first boot)..."
  # shellcheck disable=SC2016 # expands on the instance, not here
  run_remote "$instance_id" \
    'cloud-init status --wait --long; echo; for c in node claude codex gemini; do command -v $c >/dev/null && echo "$c: $($c --version 2>&1 | head -1)"; done; ! cloud-init status | grep -q error' \
    1800
}

cmd_config() {
  local region tag_key tag_value workspace bucket policy operator
  region="$(output Region)"; tag_key="$(output TagKey)"; tag_value="$(output TagValue)"
  workspace="$(output RemoteWorkspacePath)"; bucket="$(output OutputS3Bucket)"; policy="$(output PaperclipHostPolicyArn)"
  operator="$(output OperatorRoleArn)"
  cat <<EOF

Paperclip environment settings (Company -> Environments -> New -> AWS SSM):
  region               $region
  tagKey               $tag_key
  tagValue             $tag_value
  remoteWorkspacePath  $workspace
  outputS3Bucket       $bucket   (advanced)
EOF
  if [ -n "$operator" ] && [ "$operator" != None ]; then
    cat <<EOF
  assumeRoleArn        $operator

The Paperclip host assumes that role, so its credentials need sts:AssumeRole
on it and nothing attached in this account.
EOF
    return
  fi
  cat <<EOF

Grant the Paperclip host's AWS credentials access by attaching:
  $policy
e.g.
  aws iam attach-user-policy --user-name <paperclip-user> --policy-arn $policy
  aws iam attach-role-policy --role-name <paperclip-role> --policy-arn $policy
EOF
}

cmd_connect() {
  local instance_id
  instance_id="$(output InstanceId)"
  if [ $# -gt 0 ]; then
    run_remote "$instance_id" "$*"
  else
    aws_ ssm start-session --target "$instance_id"
  fi
}

cmd_power() {
  local instance_id
  instance_id="$(output InstanceId)"
  aws_ ec2 "$1-instances" --instance-ids "$instance_id" >/dev/null
  aws_ ec2 wait "instance-$2" --instance-ids "$instance_id"
  echo "$instance_id is $2."
}

cmd_destroy() {
  local bucket
  bucket="$(output OutputS3Bucket 2>/dev/null || true)"
  if [ -n "$bucket" ] && [ "$bucket" != None ]; then
    echo "Emptying s3://$bucket..."
    aws_ s3 rm "s3://$bucket" --recursive --quiet || true
  fi
  echo "Deleting stack $STACK_NAME (the instance and its workspace are deleted with it)..."
  aws_ cloudformation delete-stack --stack-name "$STACK_NAME"
  aws_ cloudformation wait stack-delete-complete --stack-name "$STACK_NAME"
  echo "Deleted."
}

command -v aws >/dev/null || die "the AWS CLI v2 is required"
command -v jq >/dev/null || die "jq is required"

case "${1:-}" in
  deploy)  shift; cmd_deploy "$@" ;;
  status)  cmd_status ;;
  config)  cmd_config ;;
  connect) shift; cmd_connect "$@" ;;
  stop)    cmd_power stop stopped ;;
  start)   cmd_power start running; cmd_status ;;
  destroy) cmd_destroy ;;
  *) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
