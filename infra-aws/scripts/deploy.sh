#!/usr/bin/env bash
# Deploy Cap to the AWS account in your current credentials: the first deploy
# and every update after it. Each step checks what is already there, so the
# script is safe to re-run. See infra-aws/DEPLOY.md.
#
# Usage: ./infra-aws/scripts/deploy.sh [options]
#   --admin-email EMAIL  create a Cognito user for EMAIL (prints its password once)
#   --with-media-tasks   rebuild the media-tasks image (built automatically the first time)
#   --skip-images        deploy infrastructure only, keep the current images
#   --force              roll services even if a transcription is in flight
#   --plan               show what would happen, change nothing
#
# Sign-in through a company OIDC identity provider (company SSO), set
# once and remembered for later deploys:
#   --federation-issuer URL         the IdP's issuer
#   --federation-client-id ID       the client registered at the IdP
#   --federation-secret-name NAME   Secrets Manager secret holding its client secret
#   --federation-name NAME          name shown and used for the provider (default SSO)
#   --federation-scopes "a b"       scopes to request (default openid)
#   --federation-email-domain D     only accept emails at this domain
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INFRA="$REPO_ROOT/infra-aws"
STACK=CapStack
REGION="$(sed -n 's/^[[:space:]]*region: "\([^"]*\)".*/\1/p' "$INFRA/lib/config.ts")"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"

ADMIN_EMAIL=""
WITH_MEDIA_TASKS=false
SKIP_IMAGES=false
FORCE=false
PLAN=false
FED_KEYS="federationIssuer federationClientId federationClientSecretName federationName federationScopes federationEmailDomain"
set_fed() { printf -v "FED_$1" '%s' "$2"; }
while [ $# -gt 0 ]; do
	case "$1" in
	--admin-email) ADMIN_EMAIL="${2:?--admin-email needs a value}"; shift ;;
	--with-media-tasks) WITH_MEDIA_TASKS=true ;;
	--skip-images) SKIP_IMAGES=true ;;
	--force) FORCE=true ;;
	--plan) PLAN=true ;;
	--federation-issuer) set_fed federationIssuer "${2:?}"; shift ;;
	--federation-client-id) set_fed federationClientId "${2:?}"; shift ;;
	--federation-secret-name) set_fed federationClientSecretName "${2:?}"; shift ;;
	--federation-name) set_fed federationName "${2:?}"; shift ;;
	--federation-scopes) set_fed federationScopes "${2:?}"; shift ;;
	--federation-email-domain) set_fed federationEmailDomain "${2:?}"; shift ;;
	-h | --help) sed -n '2,21p' "$0"; exit 0 ;;
	*) echo "unknown option: $1" >&2; exit 2 ;;
	esac
	shift
done

log() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
plan_or() { if $PLAN; then note "[plan] would: $*"; return 1; fi; }

# --- preflight -------------------------------------------------------------
log "Checking tools and credentials"
for tool in aws docker bun node npx openssl python3 jq curl; do
	command -v "$tool" >/dev/null || die "$tool is not installed"
done
docker info >/dev/null 2>&1 || die "Docker is not running"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || die "Node 24 or newer is required"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" || die "no AWS credentials"
note "account $ACCOUNT, region $REGION"

STATE="${CAP_DEPLOY_STATE_DIR:-$HOME/.cap-deploy/$ACCOUNT}"
mkdir -p "$STATE" && chmod 700 "$STATE"
note "deploy state in $STATE (keep it: it holds the CloudFront signing key)"

# Federation settings given now are saved; later deploys reuse them, so
# leaving the flags off never removes the identity provider.
FED_FILE="$STATE/federation.env"
if [ -f "$FED_FILE" ]; then
	while IFS='=' read -r key value; do
		case " $FED_KEYS " in
		*" $key "*)
			var="FED_$key"
			[ -n "${!var:-}" ] || printf -v "$var" '%s' "$value"
			;;
		esac
	done <"$FED_FILE"
fi
FED_CONTEXT=()
: >"$FED_FILE.tmp"
for key in $FED_KEYS; do
	var="FED_$key"
	value="${!var:-}"
	[ -n "$value" ] || continue
	FED_CONTEXT+=(-c "$key=$value")
	printf '%s=%s\n' "$key" "$value" >>"$FED_FILE.tmp"
done
if [ -s "$FED_FILE.tmp" ]; then
	mv "$FED_FILE.tmp" "$FED_FILE" && chmod 600 "$FED_FILE"
	note "sign-in through ${FED_federationName:-SSO} at ${FED_federationIssuer:-?}"
else
	rm -f "$FED_FILE.tmp"
fi

# VPC Block Public Access drops CloudFront VPC origin traffic, so the load
# balancer's subnets are excluded from it, but only in accounts that turn it
# on: elsewhere an exclusion does nothing, and organization policy may forbid
# creating one. Checked on every deploy, so turning BPA on or off is followed.
BPA_CONTEXT=()
BPA_MODE="$(aws ec2 describe-vpc-block-public-access-options \
	--query VpcBlockPublicAccessOptions.InternetGatewayBlockMode --output text 2>/dev/null || echo unknown)"
case "$BPA_MODE" in
off) ;;
block-ingress | block-bidirectional)
	# Exclusions the stack already owns stay with the stack (dropping the flag
	# would delete them and cut the site off). Otherwise, if someone has already
	# excluded every load balancer subnet outside the stack, a second exclusion
	# for the same subnet fails the deploy, so those are left to their owner.
	STACK_BPA="$(aws cloudformation describe-stack-resources --stack-name "$STACK" \
		--query "length(StackResources[?ResourceType=='AWS::EC2::VPCBlockPublicAccessExclusion'])" \
		--output text 2>/dev/null || echo 0)"
	ALB_ARN="$(aws cloudformation describe-stack-resources --stack-name "$STACK" \
		--query "StackResources[?ResourceType=='AWS::ElasticLoadBalancingV2::LoadBalancer'].PhysicalResourceId | [0]" \
		--output text 2>/dev/null || true)"
	ALB_SUBNETS=""
	case "$ALB_ARN" in arn:*)
		ALB_SUBNETS="$(aws elbv2 describe-load-balancers --load-balancer-arns "$ALB_ARN" \
			--query "LoadBalancers[0].AvailabilityZones[].SubnetId" --output text 2>/dev/null || true)" ;;
	esac
	EXCLUDED="$(aws ec2 describe-vpc-block-public-access-exclusions --max-results 1000 \
		--query "VpcBlockPublicAccessExclusions[?InternetGatewayExclusionMode=='allow-bidirectional' && (State=='create-complete' || State=='update-complete')].ResourceArn" \
		--output text 2>/dev/null || true)"
	EXCLUDED_ELSEWHERE=false
	if [ "$STACK_BPA" = 0 ] && [ -n "$ALB_SUBNETS" ]; then
		EXCLUDED_ELSEWHERE=true
		for subnet in $ALB_SUBNETS; do
			case " $EXCLUDED " in *"subnet/$subnet"*) ;; *) EXCLUDED_ELSEWHERE=false ;; esac
		done
	fi
	if $EXCLUDED_ELSEWHERE; then
		note "VPC Block Public Access is $BPA_MODE: the load balancer's subnets are already excluded outside the stack; leaving them"
	else
		BPA_CONTEXT=(-c bpaExclusions=true)
		note "VPC Block Public Access is $BPA_MODE: excluding the load balancer's subnets"
	fi
	if [ "$BPA_MODE" = block-bidirectional ]; then
		note "warning: bidirectional mode also blocks the NAT gateway's way out (Bedrock, Transcribe); see DEPLOY.md"
	fi
	;;
*) note "could not read VPC Block Public Access ($BPA_MODE); creating no exclusions" ;;
esac

for model in us.anthropic.claude-sonnet-5-5 us.anthropic.claude-opus-5-5; do
	if aws bedrock-runtime converse --model-id "$model" \
		--messages '[{"role":"user","content":[{"text":"ok"}]}]' \
		--inference-config '{"maxTokens":16}' >/dev/null 2>&1; then
		note "Bedrock $model: available"
	else
		note "WARNING: Bedrock $model is not available in this account; enable model access, or summaries and Q&A will fail"
	fi
done

# The meeting knowledge index embeds text and images with Nova 2 Multimodal
# Embeddings and stores them in S3 Vectors.
EMBEDDING_MODEL=amazon.nova-2-multimodal-embeddings-v1:0
if aws bedrock-runtime invoke-model --model-id "$EMBEDDING_MODEL" \
	--cli-binary-format raw-in-base64-out \
	--body '{"taskType":"SINGLE_EMBEDDING","singleEmbeddingParams":{"embeddingPurpose":"GENERIC_INDEX","embeddingDimension":256,"text":{"truncationMode":"END","value":"ok"}}}' \
	/dev/null >/dev/null 2>&1; then
	note "Bedrock $EMBEDDING_MODEL: available"
else
	note "WARNING: Bedrock $EMBEDDING_MODEL is not available; enable model access, or knowledge search and indexing will fail"
fi
if ! aws s3vectors help >/dev/null 2>&1; then
	note "WARNING: this AWS CLI has no s3vectors commands; update AWS CLI v2 (the stack itself does not need it)"
elif ! aws s3vectors list-vector-buckets --max-results 1 >/dev/null 2>&1; then
	note "WARNING: S3 Vectors is not reachable with these credentials in $REGION; knowledge search will fail"
fi

# --- CloudFront signing key --------------------------------------------------
KEY="$STATE/cloudfront_private_key.pem"
PUB="$STATE/cloudfront_public_key.pem"
if [ ! -f "$KEY" ]; then
	log "Generating the CloudFront signing key"
	if plan_or "generate $KEY"; then
		(umask 077 && openssl genrsa -out "$KEY" 2048 2>/dev/null)
		openssl rsa -pubout -in "$KEY" -out "$PUB" 2>/dev/null
	fi
fi
[ -f "$PUB" ] || $PLAN || openssl rsa -pubout -in "$KEY" -out "$PUB" 2>/dev/null

cdk() {
	(cd "$INFRA" && CDK_DEFAULT_ACCOUNT="$ACCOUNT" CAP_CLOUDFRONT_PUBLIC_KEY="$(cat "$PUB")" \
		bunx cdk "$@" --output cdk.out.deploy)
}
stack_status() {
	aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo MISSING
}
output() {
	aws cloudformation describe-stacks --stack-name "$STACK" \
		--query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
resource() {
	aws cloudformation describe-stack-resources --stack-name "$STACK" \
		--query "StackResources[?ResourceType=='$1'].PhysicalResourceId" --output text
}
deploy_stack() {
	cdk deploy "$STACK" --require-approval never --outputs-file outputs.json ${FED_CONTEXT[@]+"${FED_CONTEXT[@]}"} ${BPA_CONTEXT[@]+"${BPA_CONTEXT[@]}"} "$@"
	# cdk deploy can exit 0 without deploying (eg. a concurrent cdk.out reader),
	# so trust the stack status, not the exit code.
	case "$(stack_status "$STACK")" in
	*_COMPLETE) ;;
	*) die "stack is $(stack_status "$STACK") after deploy" ;;
	esac
}

log "Installing dependencies"
if plan_or "bun install --frozen-lockfile"; then
	if ! (cd "$REPO_ROOT" && bun install --frozen-lockfile >"$STATE/install.log" 2>&1); then
		tail -20 "$STATE/install.log" >&2
		die "bun install failed (full log: $STATE/install.log)"
	fi
fi

if [ "$(stack_status CDKToolkit)" = MISSING ]; then
	log "Bootstrapping CDK in $ACCOUNT/$REGION"
	if plan_or "cdk bootstrap"; then cdk bootstrap "aws://$ACCOUNT/$REGION"; fi
fi

# --- first deploy: empty services, so the stack can finish without images ----
FIRST_DEPLOY=false
if [ "$(stack_status "$STACK")" = MISSING ]; then
	FIRST_DEPLOY=true
	log "First deploy (services start with 0 tasks; images do not exist yet)"
	if plan_or "cdk deploy -c skipTasks=true"; then deploy_stack -c skipTasks=true; fi
	$PLAN && { note "[plan] the remaining steps need the stack; run without --plan"; exit 0; }
fi

APP_URL="$(output AppUrl)"
CLUSTER="$(resource AWS::ECS::Cluster)"
SERVICES="$(resource AWS::ECS::Service)"
note "app: $APP_URL"

# --- updates must not cut off work running inside cap-web --------------------
if ! $FIRST_DEPLOY && ! $FORCE; then
	media_task_family="$(aws ecs describe-task-definition --task-definition "$(resource AWS::ECS::TaskDefinition | tr '\t' '\n' | grep -i whisper | head -1)" \
		--query 'taskDefinition.family' --output text 2>/dev/null || true)"
	running=""
	[ -n "$media_task_family" ] && running="$(aws ecs list-tasks --cluster "$CLUSTER" --family "$media_task_family" --query 'taskArns' --output text)"
	transcribing="$(aws transcribe list-transcription-jobs --status IN_PROGRESS --job-name-contains cap- --query 'TranscriptionJobSummaries[].TranscriptionJobName' --output text)"
	if [ -n "$running$transcribing" ]; then
		die "a transcription or keyframe task is running; rolling cap-web now would strand it. Wait, or pass --force"
	fi
fi

# --- CloudFront VPC origin security group -----------------------------------
VPC="$(resource AWS::EC2::VPC)"
SG="$(aws ec2 describe-security-groups --filters Name=group-name,Values=CloudFront-VPCOrigins-Service-SG "Name=vpc-id,Values=$VPC" \
	--query 'SecurityGroups[0].GroupId' --output text)"
if [ -z "$SG" ] || [ "$SG" = None ]; then
	die "CloudFront has not created its VPC origin security group in $VPC yet; re-run in a few minutes"
fi
note "CloudFront VPC origin security group: $SG"

# --- secrets CDK cannot fill --------------------------------------------------
log "Checking secrets"
put_secret() {
	local arn="$1" value="$2" name="$3" current
	current="$(aws secretsmanager get-secret-value --secret-id "$arn" --query SecretString --output text 2>/dev/null || true)"
	if [ "$current" = "$value" ]; then note "$name: up to date"; return; fi
	if plan_or "write $name"; then
		aws secretsmanager put-secret-value --secret-id "$arn" --secret-string "$value" >/dev/null
		note "$name: written"
	fi
}
if [ -f "$KEY" ]; then
	put_secret "$(output CloudFrontPrivateKeySecretArn)" "$(cat "$KEY")" "CloudFront private key"
else
	note "[plan] would: write the CloudFront private key generated above"
fi

DATABASE_URL="$(aws secretsmanager get-secret-value --secret-id "$(output DatabaseCredentialsSecretArn)" --query SecretString --output text |
	python3 -c 'import json, sys, urllib.parse as u
c = json.load(sys.stdin)
user = u.quote(c["username"], safe="")
password = u.quote(c["password"], safe="")
print("mysql://%s:%s@%s:%s/cap?ssl=Amazon%%20RDS" % (user, password, c["host"], c.get("port", 3306)))')"
put_secret "$(output DatabaseUrlSecretArn)" "$DATABASE_URL" "DATABASE_URL"
unset DATABASE_URL

# --- images -------------------------------------------------------------------
BUILT_IMAGES=false
if ! $SKIP_IMAGES; then
	repo_name() { output "$1" | cut -d/ -f2; }
	WEB_REPO="$(repo_name WebRepositoryUri)"
	MEDIA_REPO="$(repo_name MediaServerRepositoryUri)"
	MEDIA_TASKS_REPO="$(repo_name WhisperRepositoryUri)"
	if ! aws ecr describe-images --repository-name "$MEDIA_TASKS_REPO" --image-ids imageTag=latest >/dev/null 2>&1; then
		WITH_MEDIA_TASKS=true
	fi
	IMAGES="web, media-server"
	$WITH_MEDIA_TASKS && IMAGES="$IMAGES, media-tasks (slow the first time)"
	log "Building and pushing images: $IMAGES"
	if plan_or "build $IMAGES for $APP_URL"; then
		BUILD_LOG="$STATE/build-images.log"
		note "log: $BUILD_LOG"
		# Redirected, not piped: a pipe would hide the script's exit status.
		MEDIA_TASKS_ARG=""
		$WITH_MEDIA_TASKS && MEDIA_TASKS_ARG="$MEDIA_TASKS_REPO"
		if ! "$INFRA/scripts/build-images.sh" "$ACCOUNT" "$WEB_REPO" "$MEDIA_REPO" "$APP_URL" \
			"$MEDIA_TASKS_ARG" >"$BUILD_LOG" 2>&1; then
			tail -30 "$BUILD_LOG" >&2
			die "image build failed (full log: $BUILD_LOG)"
		fi
		BUILT_IMAGES=true
	fi
fi

# --- full deploy ----------------------------------------------------------------
log "Deploying the stack"
if plan_or "cdk deploy -c cfVpcOriginSgId=$SG"; then
	deploy_stack -c cfVpcOriginSgId="$SG"
fi

if $PLAN && ! $SKIP_IMAGES && ! $FIRST_DEPLOY; then
	note "[plan] would: roll services onto the new images"
fi
# Service Connect gives a deployment only the endpoints that exist when the
# deployment is created, so the deployments made with the services cannot all
# reach each other. Rolling both now, with both endpoints in place, makes
# cap-web -> media-server and the webhooks back resolve.
roll_services() {
	log "$1"
	for service in $SERVICES; do
		aws ecs update-service --cluster "$CLUSTER" --service "$service" --force-new-deployment >/dev/null
	done
}
if $FIRST_DEPLOY; then
	roll_services "Rolling services so Service Connect sees both endpoints"
elif $BUILT_IMAGES; then
	roll_services "Rolling services onto the new images"
fi
if ! $PLAN; then
	log "Waiting for services to become stable"
	# shellcheck disable=SC2086
	aws ecs wait services-stable --cluster "$CLUSTER" --services $SERVICES ||
		aws ecs wait services-stable --cluster "$CLUSTER" --services $SERVICES ||
		die "services did not stabilise; check the cap-web logs in CloudWatch"
fi

# --- first user -------------------------------------------------------------------
if [ -n "$ADMIN_EMAIL" ]; then
	POOL="$(output CognitoIssuer | sed 's#.*/##')"
	if aws cognito-idp admin-get-user --user-pool-id "$POOL" --username "$ADMIN_EMAIL" >/dev/null 2>&1; then
		note "Cognito user $ADMIN_EMAIL already exists"
	elif plan_or "create Cognito user $ADMIN_EMAIL"; then
		PASSWORD="$(python3 -c 'import secrets, string
pool = string.ascii_letters + string.digits
while True:
    p = "".join(secrets.choice(pool) for _ in range(20))
    if any(c.islower() for c in p) and any(c.isupper() for c in p) and any(c.isdigit() for c in p):
        print(p); break')"
		# email_verified=true is required: sign-in goes through the generic OIDC
		# provider, which refuses unverified emails.
		aws cognito-idp admin-create-user --user-pool-id "$POOL" --username "$ADMIN_EMAIL" \
			--user-attributes Name=email,Value="$ADMIN_EMAIL" Name=email_verified,Value=true \
			--message-action SUPPRESS >/dev/null
		aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$ADMIN_EMAIL" \
			--password "$PASSWORD" --permanent
		note "created $ADMIN_EMAIL with password: $PASSWORD   (shown once; change it after signing in)"
	fi
fi

if ! $PLAN; then
	status="$(curl -s -o /dev/null -w '%{http_code}' "$APP_URL/login")"
	[ "$status" = 200 ] || die "$APP_URL/login answered $status"
fi
log "Done: $APP_URL"
$PLAN && note "(plan only; nothing was changed)"
exit 0
