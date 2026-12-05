## Deploy

### In your cloud account

To check private services (databases, internal APIs, metrics) in AWS, Azure,
Google Cloud or Oracle Cloud, put the agent on a small VM in the same
network. Each template creates the VM in the network you choose, opens no
inbound port and installs the agent with the install script. Your cloud's
pricing applies.

| Cloud | Deploy | What it creates |
|---|---|---|
| AWS | `aws cloudformation deploy --stack-name observer-agent --template-file observer-agent.yaml --capabilities CAPABILITY_IAM --parameter-overrides AgentKey=obs_live_... VpcId=vpc-... SubnetId=subnet-...` with [`aws/observer-agent.yaml`](aws/observer-agent.yaml) | EC2 t4g.nano in your subnet, key in Secrets Manager |
| Azure | [![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fuseobserver%2Fagent%2Fmain%2Fdeploy%2Fazure%2Fazuredeploy.json) | Linux VM (Standard_B1s) in your subnet or a new network |
| Google Cloud | [![Open in Cloud Shell](https://gstatic.com/cloudssh/images/open-btn.svg)](https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https%3A%2F%2Fgithub.com%2Fuseobserver%2Fagent&cloudshell_tutorial=deploy%2Fgcp%2Ftutorial.md&show=terminal) | e2-micro VM in your network, key in Secret Manager |
| Oracle Cloud | [Deploy to Oracle Cloud](https://cloud.oracle.com/resourcemanager/stacks/create?zipUrl=https%3A%2F%2Fraw.githubusercontent.com%2Fuseobserver%2Fagent%2Fmain%2Fdeploy%2Foci%2Fobserver-agent-oci-stack.zip) | VM in your subnet or a new network (Always Free shapes) |

The subnet needs outbound internet access: a public subnet with a public IP,
or a private subnet behind a NAT gateway.

On any other cloud that takes cloud-init user data (Vultr, Linode, Scaleway,
UpCloud, Exoscale, DigitalOcean Droplets and most others), paste this as the
user data when you create a Linux VM in the network of the services to check.
It installs the agent on the first boot. The console's Add agent, Cloud
platforms, gives you a copy with your key filled in. The key stays in the VM's
user data, which programs on the VM can read.

```yaml
#cloud-config
runcmd:
  - |
    { curl -fsSL --retry 5 https://github.com/useobserver/agent/releases/latest/download/install.sh -o /tmp/observer-install.sh ||
      curl -fsSL --retry 5 https://use.observer/install.sh -o /tmp/observer-install.sh; } &&
      AGENT_KEY="obs_live_..." sh /tmp/observer-install.sh
    rm -f /tmp/observer-install.sh
```

### On an app platform

Run the agent on your own platform account. Every option runs the same
image (`ghcr.io/useobserver/agent:1`) as a small always-on service with no
public port. Your platform's pricing applies. Create the agent in Observer
first (Agents, Add agent) and paste its key when the platform asks for
`AGENT_KEY`.

| Platform | Deploy | Offline queue |
|---|---|---|
| Render | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/useobserver/agent) | persistent disk |
| DigitalOcean | [![Deploy to DigitalOcean](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/useobserver/agent/tree/main) | lost on redeploy (App Platform has no volumes) |
| Railway | template coming soon | volume |
| Fly.io | in an empty directory: `fly launch --from https://github.com/useobserver/agent --copy-config --no-deploy`, then `fly secrets set AGENT_KEY=...` and `fly deploy` | volume |
| Coolify, Dokploy, Portainer | [`docker-compose.yml`](../docker-compose.yml) as a Docker Compose service or stack | volume |
| Linux, macOS | `curl -fsSL https://use.observer/install.sh \| AGENT_KEY=obs_live_... sh` | on disk |

The templates: [`render.yaml`](../render.yaml), [`fly.toml`](../fly.toml)
and [`.do/deploy.template.yaml`](../.do/deploy.template.yaml) at the
repository root (where the platforms look), the Railway template spec in
[`railway/`](railway/) and the Dokploy template in [`dokploy/`](dokploy/).
The same table is in the repository README.
