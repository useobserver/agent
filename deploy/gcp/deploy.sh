#!/usr/bin/env bash
# Observer Agent on a small Compute Engine VM in your own Google Cloud network.
#
# It checks the services it can reach from the network you choose and only
# dials out to Observer. Run it in Cloud Shell (the Open in Cloud Shell
# button does that) or anywhere gcloud is signed in:
#
#   bash deploy/gcp/deploy.sh                       asks for the key
#   AGENT_KEY=obs_live_... bash deploy/gcp/deploy.sh --zone europe-west2-a
#   bash deploy/gcp/deploy.sh --delete              removes everything it made
#
# What it makes, all named after --name (default observer-agent):
#   - a Secret Manager secret holding the key (never in the VM's metadata);
#   - a service account that may read only that secret;
#   - an e2-micro Debian 12 VM with that service account. Its startup script
#     reads the key and runs the install script, which installs the agent
#     binary as the observer-agent systemd service;
#   - firewall rules for the VM's network tag: deny all inbound traffic except
#     SSH from Identity-Aware Proxy, so `gcloud compute ssh --tunnel-through-iap`
#     can read the logs.
#
# Flags:
#   --project <id>        default: gcloud's configured project
#   --zone <zone>         default: gcloud's configured zone, else us-central1-a
#   --network <name>      VPC network of the services to check (default: default)
#   --subnet <name>       subnet in that network (default: the region's subnet)
#   --no-address          no external IP (the subnet needs Cloud NAT for outbound)
#   --machine-type <t>    default: e2-micro
#   --name <name>         default: observer-agent
#   --cloud-url <url>     default: https://use.observer
#   --delete              delete the VM, firewall rules, secret and service account
#   -h, --help            this help

set -euo pipefail

project=""
zone=""
network="default"
subnet=""
no_address=0
machine_type="e2-micro"
name="observer-agent"
cloud_url="https://use.observer"
delete=0

die() { printf 'error: %s\n' "$1" >&2; exit 1; }
say() { printf '\n==> %s\n' "$1"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --project) project="${2:?--project needs a value}"; shift 2 ;;
    --zone) zone="${2:?--zone needs a value}"; shift 2 ;;
    --network) network="${2:?--network needs a value}"; shift 2 ;;
    --subnet) subnet="${2:?--subnet needs a value}"; shift 2 ;;
    --no-address) no_address=1; shift ;;
    --machine-type) machine_type="${2:?--machine-type needs a value}"; shift 2 ;;
    --name) name="${2:?--name needs a value}"; shift 2 ;;
    --cloud-url) cloud_url="${2:?--cloud-url needs a value}"; shift 2 ;;
    --delete) delete=1; shift ;;
    -h | --help) sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown flag: $1 (see --help)" ;;
  esac
done

command -v gcloud >/dev/null || die "gcloud is not installed (Cloud Shell has it)"
[ -n "$project" ] || project="$(gcloud config get-value project 2>/dev/null || true)"
[ -n "$project" ] || die "no project: pass --project or run: gcloud config set project <id>"
[ -n "$zone" ] || zone="$(gcloud config get-value compute/zone 2>/dev/null || true)"
[ -n "$zone" ] || zone="us-central1-a"
case "$name" in
  [a-z]*) ;;
  *) die "--name must start with a lowercase letter" ;;
esac
case "$name" in
  *[!a-z0-9-]*) die "--name may only use lowercase letters, digits and hyphens" ;;
esac
[ ${#name} -ge 6 ] && [ ${#name} -le 28 ] || die "--name must be 6 to 28 characters"
case "$cloud_url" in
  https://* | http://*) ;;
  *) die "--cloud-url must start with https://" ;;
esac
case "$cloud_url" in
  *[!A-Za-z0-9._~:/?#@!\&+,\;=%-]*) die "--cloud-url contains characters that are not allowed" ;;
esac

secret="${name}-key"
sa_email="${name}@${project}.iam.gserviceaccount.com"
tag="$name"
fw_iap="${name}-allow-iap-ssh"
fw_deny="${name}-deny-ingress"
g() { gcloud --project "$project" --quiet "$@"; }

if [ "$delete" = 1 ]; then
  say "Deleting $name from $project"
  g compute instances delete "$name" --zone "$zone" 2>/dev/null || echo "no VM $name in $zone"
  g compute firewall-rules delete "$fw_iap" "$fw_deny" 2>/dev/null || echo "no firewall rules"
  g secrets delete "$secret" 2>/dev/null || echo "no secret $secret"
  g iam service-accounts delete "$sa_email" 2>/dev/null || echo "no service account $sa_email"
  echo "Done. Delete the agent in Observer too if you no longer need it."
  exit 0
fi

key="${AGENT_KEY:-}"
if [ -z "$key" ]; then
  [ -t 0 ] || die "set AGENT_KEY (no terminal to ask on)"
  printf 'Agent key (from Observer: Agents, Add agent): '
  read -rs key
  printf '\n'
fi
[[ "$key" =~ ^obs_live_[A-Za-z0-9_-]{43}$ ]] || die "the agent key starts with obs_live_ (Observer: Agents, Add agent)"

say "Project $project, zone $zone, network $network"
g services enable compute.googleapis.com secretmanager.googleapis.com iam.googleapis.com

say "Storing the key in Secret Manager ($secret)"
if g secrets describe "$secret" >/dev/null 2>&1; then
  printf '%s' "$key" | g secrets versions add "$secret" --data-file=- >/dev/null
else
  printf '%s' "$key" | g secrets create "$secret" --replication-policy=automatic --data-file=- --labels=app=observer-agent >/dev/null
fi

say "Service account $sa_email"
if ! g iam service-accounts describe "$sa_email" >/dev/null 2>&1; then
  g iam service-accounts create "$name" --display-name "Observer Agent" >/dev/null
fi
# A new service account takes a few seconds to become visible to IAM.
for i in 1 2 3 4 5 6; do
  if g secrets add-iam-policy-binding "$secret" \
    --member "serviceAccount:$sa_email" --role roles/secretmanager.secretAccessor >/dev/null 2>&1; then
    break
  fi
  [ "$i" = 6 ] && die "could not let $sa_email read the secret"
  sleep 5
done

say "Firewall: no inbound traffic except SSH through Identity-Aware Proxy"
if ! g compute firewall-rules describe "$fw_iap" >/dev/null 2>&1; then
  g compute firewall-rules create "$fw_iap" --network "$network" --direction INGRESS \
    --action ALLOW --rules tcp:22 --source-ranges 35.235.240.0/20 --target-tags "$tag" --priority 900 >/dev/null
fi
if ! g compute firewall-rules describe "$fw_deny" >/dev/null 2>&1; then
  g compute firewall-rules create "$fw_deny" --network "$network" --direction INGRESS \
    --action DENY --rules all --source-ranges 0.0.0.0/0 --target-tags "$tag" --priority 910 >/dev/null
fi

# The startup script runs at every boot; it installs once. It reads the key
# with the VM's service account, so the key is never in the metadata.
startup="$(mktemp)"
trap 'rm -f "$startup"' EXIT
cat >"$startup" <<'EOF'
#!/bin/sh
set -eu
[ -x /usr/local/bin/observer-agent ] && exit 0
md() { curl -fsS --retry 5 -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/$1"; }
project="$(md project/project-id)"
secret="$(md instance/attributes/observer-secret)"
cloud_url="$(md instance/attributes/observer-cloud-url)"
token="$(md instance/service-accounts/default/token | sed -n 's/.*"access_token" *: *"\([^"]*\)".*/\1/p')"
key="$(curl -fsS --retry 5 -H "Authorization: Bearer $token" \
  "https://secretmanager.googleapis.com/v1/projects/$project/secrets/$secret/versions/latest:access" |
  sed -n 's/.*"data" *: *"\([^"]*\)".*/\1/p' | base64 -d)"
curl -fsSL --retry 5 https://github.com/useobserver/agent/releases/latest/download/install.sh -o /tmp/observer-install.sh ||
  curl -fsSL --retry 5 https://use.observer/install.sh -o /tmp/observer-install.sh
AGENT_KEY="$key" sh /tmp/observer-install.sh --cloud-url "$cloud_url"
rm -f /tmp/observer-install.sh
EOF

nic="network=$network"
[ -n "$subnet" ] && nic="$nic,subnet=$subnet"
[ "$no_address" = 1 ] && nic="$nic,no-address"

say "Creating the VM $name ($machine_type)"
if g compute instances describe "$name" --zone "$zone" >/dev/null 2>&1; then
  echo "VM $name already exists in $zone; leaving it as is."
else
  g compute instances create "$name" \
    --zone "$zone" \
    --machine-type "$machine_type" \
    --image-family debian-12 --image-project debian-cloud \
    --boot-disk-size 10GB --boot-disk-type pd-balanced \
    --network-interface "$nic" \
    --service-account "$sa_email" --scopes cloud-platform \
    --tags "$tag" \
    --labels app=observer-agent \
    --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
    --metadata "observer-secret=$secret,observer-cloud-url=$cloud_url,enable-oslogin=TRUE" \
    --metadata-from-file "startup-script=$startup" >/dev/null
fi

cat <<EOF

Done. The agent installs itself in a minute or two and then shows as online
in Observer (Agents).

Logs:    gcloud compute ssh $name --project $project --zone $zone --tunnel-through-iap --command 'sudo journalctl -u observer-agent -f'
Remove:  bash $0 --delete --project $project --zone $zone --name $name
EOF
